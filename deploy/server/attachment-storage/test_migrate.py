import io
from unittest import TestCase
from unittest.mock import Mock

from migrate_attachments import copy_attachment


class Migration(TestCase):
    def setUp(self):
        self.old = Mock()
        self.nas = Mock()
        self.data = b"private encrypted attachment"
        self.source = {"Key": "owner/hash", "ETag": '"version"', "Size": len(self.data)}
        self.old.get_object.side_effect = lambda **kw: {"Body": io.BytesIO(self.data)}
        self.dest = {}
        def put(body, bucket, key, **kw):
            self.dest[key] = body.read()
        self.nas.upload_fileobj.side_effect = put
        self.nas.list_objects_v2.side_effect = lambda **kw: {"Contents": [
            {"Key": k} for k in sorted(self.dest) if k.startswith(kw["Prefix"])
        ][:1]}
        self.nas.get_object.side_effect = lambda **kw: {"Body": io.BytesIO(self.dest[kw["Key"]])}

    def test_copy_verify_and_resume(self):
        self.dest["lume/attachments/owner/hash2"] = b"another attachment"
        self.assertTrue(copy_attachment(self.old, self.nas, self.source))
        self.assertFalse(copy_attachment(self.old, self.nas, self.source))
        self.assertEqual(self.dest["lume/attachments/owner/hash"], self.data)
        self.nas.upload_fileobj.assert_called_once()
        self.old.get_object.assert_called_with(Bucket="attachments", Key="owner/hash", IfMatch='"version"')
        self.nas.head_object.assert_not_called()
        self.old.delete_object.assert_not_called()

    def test_conflict_preserves_both_objects(self):
        self.dest["lume/attachments/owner/hash"] = b"other"
        with self.assertRaisesRegex(ValueError, "verification"):
            copy_attachment(self.old, self.nas, self.source)
        self.nas.upload_fileobj.assert_not_called()
        self.nas.delete_object.assert_not_called()

    def test_verify_only_does_not_write_missing_object(self):
        with self.assertRaisesRegex(ValueError, "missing"):
            copy_attachment(self.old, self.nas, self.source, verify_only=True)
        self.nas.upload_fileobj.assert_not_called()

    def test_invalid_legacy_key_stops_migration(self):
        self.source["Key"] = "../clipboard"
        with self.assertRaises(ValueError):
            copy_attachment(self.old, self.nas, self.source)
        self.nas.upload_fileobj.assert_not_called()
