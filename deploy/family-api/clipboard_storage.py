"""Private NAS objects for the account clipboard and their durable deletion queue."""

import logging
import threading
import time
from functools import cached_property
from urllib.parse import quote

import boto3
import psycopg
from boto3.s3.transfer import TransferConfig
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

STORAGE_ERRORS = (BotoCoreError, ClientError)
MAX_FILE_SIZE = 100 * 1024 * 1024
SINGLE_PUT_LIMIT = 8 * 1024 * 1024
PART_SIZE = 5 * 1024 * 1024
MULTIPART = TransferConfig(
    multipart_threshold=SINGLE_PUT_LIMIT + 1, multipart_chunksize=PART_SIZE, use_threads=False
)


class ClipboardStorage:
    def __init__(self, config):
        self.bucket = config.get("S3_BUCKET", "files")
        self.endpoint = config.get("S3_ENDPOINT_URL", "https://file.objchen.cn")
        self.region = config.get("S3_REGION", "garage")

    @cached_property
    def client(self):
        return boto3.client(
            "s3",
            endpoint_url=self.endpoint,
            region_name=self.region,
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
                connect_timeout=5,
                read_timeout=120,
                retries={"total_max_attempts": 2, "mode": "standard"},
                user_agent_extra="Lume-Clipboard/1.0",
            ),
        )

    def upload(self, key, name, mime, size, stream):
        metadata = {
            "ContentType": mime,
            "ContentDisposition": "attachment; filename*=UTF-8''" + quote(name, safe=""),
            "CacheControl": "private, no-store",
        }
        if size > SINGLE_PUT_LIMIT:
            self.client.upload_fileobj(
                stream, self.bucket, key, ExtraArgs=metadata, Config=MULTIPART
            )
        else:
            self.client.put_object(
                Bucket=self.bucket, Key=key, ContentLength=size, Body=stream, **metadata
            )

    def discard_incomplete_parts(self, key):
        pages = self.client.get_paginator("list_multipart_uploads")
        for page in pages.paginate(Bucket=self.bucket, Prefix=key):
            for upload in page.get("Uploads", []):
                if upload["Key"] == key:
                    self.client.abort_multipart_upload(
                        Bucket=self.bucket, Key=key, UploadId=upload["UploadId"]
                    )

    def download_url(self, key, seconds):
        return self.client.generate_presigned_url(
            "get_object",
            Params={"Bucket": self.bucket, "Key": key},
            ExpiresIn=seconds,
        )

    def collect(self, dsn):
        """Drain one batch. Durable rows survive process restarts and storage errors."""
        with psycopg.connect(dsn) as db:
            db.execute("""
                DELETE FROM lume_clipboard WHERE owner_sub IN (
                    SELECT owner_sub FROM lume_clipboard
                    WHERE object_key IS NOT NULL AND expires_at <= now()
                    ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED)
            """)
            db.commit()
            keys = db.execute("""
                SELECT o.object_key, o.byte_size FROM lume_clipboard_objects o
                WHERE o.collect_after <= now() AND NOT EXISTS (
                    SELECT 1 FROM lume_clipboard s WHERE s.object_key = o.object_key)
                ORDER BY o.collect_after LIMIT 64 FOR UPDATE OF o SKIP LOCKED
            """).fetchall()
            for key, size in keys:
                try:
                    if size > SINGLE_PUT_LIMIT:
                        self.discard_incomplete_parts(key)
                    self.client.delete_object(Bucket=self.bucket, Key=key)
                except STORAGE_ERRORS:
                    db.execute(
                        """
                        UPDATE lume_clipboard_objects SET collect_after=now()+interval '5 minutes'
                        WHERE object_key=%s
                    """,
                        (key,),
                    )
                    logging.warning("NAS clipboard object deletion will be retried")
                else:
                    db.execute(
                        "DELETE FROM lume_clipboard_objects WHERE object_key=%s", (key,)
                    )
            return len(keys)

    def start_collector(self, dsn):
        def run():
            while True:
                try:
                    if self.collect(dsn) == 64:
                        continue
                except (psycopg.Error, *STORAGE_ERRORS):
                    logging.warning("Clipboard cleanup temporarily unavailable")
                time.sleep(60)

        threading.Thread(target=run, name="clipboard-file-cleanup", daemon=True).start()
