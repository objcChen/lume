"""Copy the frozen Notesnook attachment bucket to Garage and verify every byte."""
import argparse
from contextlib import closing
from hashlib import sha256
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config

DEST_BUCKET = "files"
PREFIX = "lume/attachments/"
CHUNK = 5 * 1024 * 1024
TRANSFER = TransferConfig(multipart_threshold=CHUNK, multipart_chunksize=CHUNK, use_threads=False)


class HashingReader:
    def __init__(self, stream):
        self.stream = stream
        self.digest = sha256()
        self.size = 0

    def read(self, size=-1):
        part = self.stream.read(size)
        self.digest.update(part)
        self.size += len(part)
        return part


def consume(reader):
    while reader.read(CHUNK):
        pass


def copy_attachment(old, nas, item, verify_only=False):
    key = item["Key"]
    segments = key.split("/")
    if len(segments) != 2 or any(part in ("", ".", "..") for part in segments):
        raise ValueError(f"Unexpected key in the legacy attachments bucket: {key!r}")
    target = PREFIX + key
    result = nas.list_objects_v2(Bucket=DEST_BUCKET, Prefix=target, MaxKeys=1)
    exists = any(o["Key"] == target for o in result.get("Contents", []))
    if not exists and verify_only:
        raise ValueError(f"Destination missing for {key!r}")
    response = old.get_object(Bucket="attachments", Key=key, IfMatch=item["ETag"])
    with closing(response["Body"]) as stream:
        source = HashingReader(stream)
        if exists:
            consume(source)
        else:
            nas.upload_fileobj(source, DEST_BUCKET, target, Config=TRANSFER,
                               ExtraArgs={"ContentType": "application/octet-stream"})
    with closing(nas.get_object(Bucket=DEST_BUCKET, Key=target)["Body"]) as stream:
        dest = HashingReader(stream)
        consume(dest)
    if source.size != item["Size"] or dest.size != source.size or dest.digest.digest() != source.digest.digest():
        raise ValueError(f"SHA-256 or size verification failed for {key!r}; existing bytes were retained")
    return not exists


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    config = Config(signature_version="s3v4", s3={"addressing_style": "path"},
                    request_checksum_calculation="when_required", response_checksum_validation="when_required")
    user, password = os.environ["LEGACY_S3_USER"], os.environ["LEGACY_S3_PASSWORD"]
    if not user or not password:
        parser.error("Legacy Silo credentials must be set in the existing private .env")
    old = boto3.client("s3", endpoint_url="http://notesnook-s3:9000", region_name="us-east-1",
                       aws_access_key_id=user, aws_secret_access_key=password, config=config)
    nas = boto3.client("s3", endpoint_url=os.environ["S3_ENDPOINT_URL"],
                       region_name=os.environ["S3_REGION"], config=config)
    total = uploaded = 0
    for page in old.get_paginator("list_objects_v2").paginate(Bucket="attachments"):
        for item in page.get("Contents", []):
            uploaded += copy_attachment(old, nas, item, args.verify_only)
            total += 1
    # Also verify the target credentials when the source bucket is empty.
    nas.list_objects_v2(Bucket=DEST_BUCKET, Prefix=PREFIX, MaxKeys=1)
    if not args.verify_only:
        marker = Path("/state/nas-attachments-v1")
        with NamedTemporaryFile(mode="w", dir=marker.parent, delete=False) as f:
            f.write(DEST_BUCKET + "/" + PREFIX + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(f.name, marker)
    print(f"Verified {total} attachments, copied {uploaded}.")


if __name__ == "__main__":
    main()
