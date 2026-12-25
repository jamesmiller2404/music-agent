import unittest
from unittest.mock import Mock, patch
from fastapi import HTTPException
from pydantic import ValidationError
from server import CreateJobReq, create_job


class JobRequestValidationTests(unittest.TestCase):
    def valid_payload(self, job_id="550e8400-e29b-41d4-a716-446655440000"):
        return {
            "job_id": job_id,
            "album_label": "Test Album",
            "tracks": [
                {
                    "title": "Test Track",
                    "urls": ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
                }
            ],
        }

    def test_accepts_uuid_style_job_id(self):
        req = CreateJobReq(**self.valid_payload())
        self.assertEqual(
            req.job_id,
            "550e8400-e29b-41d4-a716-446655440000",
        )

    def test_rejects_oversized_fields(self):
        payload = self.valid_payload()
        payload["tracks"][0]["title"] = "T" * 301

        with self.assertRaises(ValidationError):
            CreateJobReq(**payload)

        payload = self.valid_payload()
        payload["album_label"] = "A" * 201

        with self.assertRaises(ValidationError):
            CreateJobReq(**payload)

        payload = self.valid_payload()
        payload["artwork_url"] = "https://" + ("a" * 4090)

        with self.assertRaises(ValidationError):
            CreateJobReq(**payload)

        # Top-level artist
        payload = self.valid_payload()
        payload["artist"] = "A" * 201

        with self.assertRaises(ValidationError):
            CreateJobReq(**payload)

        # Track artist
        payload = self.valid_payload()
        payload["tracks"][0]["artist"] = "A" * 201

        with self.assertRaises(ValidationError):
            CreateJobReq(**payload)

        # Track album
        payload = self.valid_payload()
        payload["tracks"][0]["album"] = "A" * 201

        with self.assertRaises(ValidationError):
            CreateJobReq(**payload)

    def test_accepts_maximum_field_lengths(self):
        payload = self.valid_payload()
        payload["album_label"] = "A" * 200
        payload["artwork_url"] = "https://" + ("a" * 4088)
        payload["tracks"][0]["title"] = "T" * 300

        req = CreateJobReq(**payload)
        self.assertEqual(len(req.album_label), 200)
        self.assertEqual(len(req.artwork_url), 4096)
        self.assertEqual(len(req.tracks[0].title), 300)

        payload = self.valid_payload()
        payload["artist"] = "A" * 200
        payload["tracks"][0]["artist"] = "A" * 200
        payload["tracks"][0]["album"] = "A" * 200

        req = CreateJobReq(**payload)
        self.assertEqual(len(req.artist), 200)
        self.assertEqual(len(req.tracks[0].artist), 200)
        self.assertEqual(len(req.tracks[0].album), 200)

    def test_rejects_invalid_job_ids_before_queueing(self):
        invalid_ids = [
            "../outside",
            "..\\outside",
            "folder/file",
            "folder\\file",
            ".",
            "..",
            "bad.id",
        ]

        for job_id in invalid_ids:
            with self.subTest(job_id=job_id):
                req = CreateJobReq(**self.valid_payload(job_id))

                fake_indicator = Mock()
                fake_indicator.paused = False
                fake_store = {}
                fake_queue = Mock()

                with (
                    patch("server.indicator", fake_indicator),
                    patch("server.FFMPEG_DIR", "C:/ffmpeg"),
                    patch("server.jobs_store", fake_store),
                    patch("server.job_queue", fake_queue),
                ):
                    with self.assertRaises(HTTPException) as caught:
                        create_job(
                            req,
                            x_user_id="test-user",
                            x_user_email="test@example.com",
                            telemetry={},
                        )

                self.assertEqual(caught.exception.status_code, 400)
                self.assertEqual(fake_store, {})
                fake_queue.put.assert_not_called()

    def test_job_staging_dir_accepts_safe_ids(self):
        from server import STAGING_DIR, _job_staging_dir

        result = _job_staging_dir("550e8400-e29b-41d4-a716-446655440000")
        self.assertEqual(
            result,
            STAGING_DIR / "550e8400-e29b-41d4-a716-446655440000",
        )

    def test_job_staging_dir_rejects_unsafe_ids(self):
        from server import _job_staging_dir

        invalid_ids = [
            "../outside",
            "..\\outside",
            "folder/file",
            "folder\\file",
            ".",
            "..",
            "bad.id",
            "",
            "A" * 65,
        ]

        for job_id in invalid_ids:
            with self.subTest(job_id=job_id):
                with self.assertRaises(ValueError):
                    _job_staging_dir(job_id)



class ManagedTunnelShutdownTests(unittest.TestCase):
    def test_stops_only_the_owned_process_handle(self):
        from server import _stop_managed_tunnel

        owned = Mock()
        owned.poll.return_value = None
        with patch("server.cloudflared_process", owned):
            _stop_managed_tunnel()

        owned.terminate.assert_called_once_with()
        owned.wait.assert_called_once_with(timeout=10)
        owned.kill.assert_not_called()

    def test_does_not_signal_an_already_exited_owned_process(self):
        from server import _stop_managed_tunnel

        owned = Mock()
        owned.poll.return_value = 0
        with patch("server.cloudflared_process", owned):
            _stop_managed_tunnel()

        owned.terminate.assert_not_called()
        owned.kill.assert_not_called()


if __name__ == "__main__":
    unittest.main()
