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


class VideoJobApiTests(unittest.TestCase):
    def valid_payload(self, job_id="video-job-123"):
        return {
            "job_id": job_id,
            "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "video_quality": "1080",
            "audio_enabled": True,
            "audio_quality": "192",
        }

    def test_accepts_video_job_request(self):
        from server import CreateVideoJobReq

        req = CreateVideoJobReq(**self.valid_payload())
        self.assertEqual(req.video_quality, "1080")
        self.assertTrue(req.audio_enabled)
        self.assertEqual(req.audio_quality, "192")

    def test_creates_video_job_in_shared_queue(self):
        from server import CreateVideoJobReq, create_video_job

        fake_indicator = Mock()
        fake_indicator.paused = False
        fake_store = {}
        fake_queue = Mock()
        fake_shutdown = Mock()
        fake_shutdown.is_set.return_value = False
        req = CreateVideoJobReq(**self.valid_payload())

        with (
            patch("server.indicator", fake_indicator),
            patch("server.FFMPEG_DIR", "C:/ffmpeg"),
            patch("server.jobs_store", fake_store),
            patch("server.job_queue", fake_queue),
            patch("server.shutdown_requested", fake_shutdown),
        ):
            result = create_video_job(
                req,
                x_user_id="test-user",
                x_user_email="test@example.com",
                telemetry={},
            )

        self.assertEqual(result["job_id"], "video-job-123")
        self.assertEqual(fake_store["video-job-123"]["job_type"], "video")
        self.assertEqual(fake_store["video-job-123"]["user_id"], "test-user")
        fake_queue.put.assert_called_once_with("video-job-123")

    def test_rejects_unapproved_url_before_queueing(self):
        from server import CreateVideoJobReq, create_video_job

        fake_indicator = Mock()
        fake_indicator.paused = False
        fake_store = {}
        fake_queue = Mock()
        req = CreateVideoJobReq(**{
            **self.valid_payload(),
            "url": "https://evil.example/video",
        })

        with (
            patch("server.indicator", fake_indicator),
            patch("server.FFMPEG_DIR", "C:/ffmpeg"),
            patch("server.jobs_store", fake_store),
            patch("server.job_queue", fake_queue),
        ):
            with self.assertRaises(HTTPException) as caught:
                create_video_job(
                    req,
                    x_user_id="test-user",
                    x_user_email="test@example.com",
                    telemetry={},
                )

        self.assertEqual(caught.exception.status_code, 400)
        self.assertEqual(fake_store, {})
        fake_queue.put.assert_not_called()

    def test_rejects_duplicate_video_job_id(self):
        from server import CreateVideoJobReq, create_video_job

        fake_indicator = Mock()
        fake_indicator.paused = False
        fake_store = {"video-job-123": {"job_id": "video-job-123"}}
        fake_queue = Mock()
        req = CreateVideoJobReq(**self.valid_payload())

        with (
            patch("server.indicator", fake_indicator),
            patch("server.FFMPEG_DIR", "C:/ffmpeg"),
            patch("server.jobs_store", fake_store),
            patch("server.job_queue", fake_queue),
        ):
            with self.assertRaises(HTTPException) as caught:
                create_video_job(
                    req,
                    x_user_id="test-user",
                    x_user_email="test@example.com",
                    telemetry={},
                )

        self.assertEqual(caught.exception.status_code, 409)
        fake_queue.put.assert_not_called()

    def test_video_job_serialization_does_not_use_album_track_fields(self):
        from server import _serialize_job

        serialized = _serialize_job({
            "job_id": "video-job-123",
            "job_type": "video",
            "album_label": "Video download",
            "status": "running",
            "stage": "downloading",
            "percent": 42.5,
            "downloaded_mb": 12.0,
            "video_quality": "1080",
            "audio_enabled": False,
            "audio_quality": "best",
            "created_at": 1.0,
        })

        self.assertEqual(serialized["job_type"], "video")
        self.assertEqual(serialized["overall_percent"], 42.5)
        self.assertFalse(serialized["audio_enabled"])
        self.assertFalse(serialized["file_ready"])
        self.assertNotIn("tracks", serialized)


    def test_allows_silent_video_without_ffmpeg(self):
        from server import CreateVideoJobReq, create_video_job

        fake_indicator = Mock()
        fake_indicator.paused = False
        fake_store = {}
        fake_queue = Mock()
        fake_shutdown = Mock()
        fake_shutdown.is_set.return_value = False
        payload = {
            **self.valid_payload(),
            "audio_enabled": False,
        }
        req = CreateVideoJobReq(**payload)

        with (
            patch("server.indicator", fake_indicator),
            patch("server.FFMPEG_DIR", None),
            patch("server.jobs_store", fake_store),
            patch("server.job_queue", fake_queue),
            patch("server.shutdown_requested", fake_shutdown),
        ):
            result = create_video_job(
                req,
                x_user_id="test-user",
                x_user_email="test@example.com",
                telemetry={},
            )

        self.assertEqual(result["status"], "queued")
        fake_queue.put.assert_called_once_with("video-job-123")

    def test_requires_ffmpeg_when_video_audio_is_enabled(self):
        from server import CreateVideoJobReq, create_video_job

        fake_indicator = Mock()
        fake_indicator.paused = False
        fake_queue = Mock()
        req = CreateVideoJobReq(**self.valid_payload())

        with (
            patch("server.indicator", fake_indicator),
            patch("server.FFMPEG_DIR", None),
            patch("server.job_queue", fake_queue),
        ):
            with self.assertRaises(HTTPException) as caught:
                create_video_job(
                    req,
                    x_user_id="test-user",
                    x_user_email="test@example.com",
                    telemetry={},
                )

        self.assertEqual(caught.exception.status_code, 503)
        fake_queue.put.assert_not_called()

    def test_video_processor_updates_job_and_saves_file(self):
        import tempfile
        from pathlib import Path
        from server import _process_video_job

        with tempfile.TemporaryDirectory() as temp_dir:
            staging = Path(temp_dir)
            job = {
                "job_id": "video-job-123",
                "job_type": "video",
                "user_id": "test-user",
                "user_email": "test@example.com",
                "video_url": "https://youtu.be/abc123",
                "video_quality": "720",
                "audio_enabled": False,
                "audio_quality": "best",
                "status": "queued",
                "telemetry": {},
            }
            fake_store = {"video-job-123": job}
            fake_indicator = Mock()
            output_path = staging / "video-job-123" / "clip.mp4"

            def fake_download(url, output_dir, **kwargs):
                self.assertEqual(url, "https://youtu.be/abc123")
                self.assertEqual(kwargs["video_quality"], "720")
                self.assertFalse(kwargs["audio_enabled"])
                output_dir.mkdir(parents=True, exist_ok=True)
                output_path.write_bytes(b"video")
                return output_path

            with (
                patch("server.STAGING_DIR", staging),
                patch("server.jobs_store", fake_store),
                patch("server.indicator", fake_indicator),
                patch("server.job_queue", Mock()),
                patch("server.download_video", side_effect=fake_download),
                patch("server.FFMPEG_DIR", None),
            ):
                _process_video_job("video-job-123")

            self.assertEqual(job["status"], "completed")
            self.assertEqual(job["completed_tracks"], 1)
            self.assertEqual(job["filename"], "clip.mp4")
            self.assertEqual(job["file_size_mb"], 0.0)
            fake_indicator.clear_activity.assert_called_once()

    def test_album_serialization_keeps_existing_mp3_track_shape(self):
        from server import _serialize_job

        serialized = _serialize_job({
            "job_id": "album-job-123",
            "mode": "album",
            "album_label": "Test Album",
            "status": "completed",
            "total_tracks": 1,
            "completed_tracks": 1,
            "zip_path": None,
            "zip_filename": None,
            "zip_size_mb": None,
            "created_at": 1.0,
            "tracks": [{
                "index": 1, "track": 1, "title": "Track",
                "artist": "Artist", "album": "Album",
                "status": "completed", "stage": "done",
                "percent": 100.0, "downloaded_mb": 1.0,
                "total_mb": 1.0, "speed_mbps": None, "eta_sec": 0,
                "file_size_mb": 1.0, "filename": "track.mp3",
                "downloaded_video_id": "abc123", "error": None,
            }],
        })

        self.assertEqual(serialized["mode"], "album")
        self.assertEqual(serialized["tracks"][0]["filename"], "track.mp3")
        self.assertNotIn("job_type", serialized)



    def test_mp3_job_list_excludes_video_jobs(self):
        from server import list_jobs

        fake_store = {
            "album": {
                "job_id": "album", "user_id": "test-user",
                "job_type": "album", "mode": "album",
                "album_label": "Album", "status": "queued",
                "total_tracks": 1, "completed_tracks": 0,
                "tracks": [{
                    "index": 1, "track": 1, "title": "Track",
                    "artist": "Artist", "album": "Album",
                    "status": "queued", "stage": "queued",
                    "percent": 0.0, "downloaded_mb": 0.0,
                    "total_mb": None, "speed_mbps": None, "eta_sec": None,
                    "file_size_mb": None, "filename": None,
                    "downloaded_video_id": None, "error": None,
                }],
                "zip_path": None, "zip_filename": None, "zip_size_mb": None,
            },
            "video": {
                "job_id": "video", "user_id": "test-user",
                "job_type": "video", "album_label": "Video download",
                "status": "queued", "created_at": 2.0,
                "percent": 0.0, "downloaded_mb": 0.0,
            },
        }

        with patch("server.jobs_store", fake_store):
            result = list_jobs(x_user_id="test-user")

        self.assertEqual([job["job_id"] for job in result["jobs"]], ["album"])

    def test_mp3_job_detail_does_not_serialize_video_job(self):
        from server import get_job

        with patch("server.jobs_store", {
            "video-job-123": {
                "job_id": "video-job-123",
                "job_type": "video",
                "user_id": "test-user",
            }
        }):
            with self.assertRaises(HTTPException) as caught:
                get_job("video-job-123", x_user_id="test-user")

        self.assertEqual(caught.exception.status_code, 404)

    def test_video_job_list_and_detail_use_video_serializer(self):
        from server import get_video_job, list_video_jobs

        fake_store = {
            "video-job-123": {
                "job_id": "video-job-123",
                "job_type": "video",
                "user_id": "test-user",
                "album_label": "Video download",
                "status": "queued",
                "stage": "queued",
                "percent": 0.0,
                "downloaded_mb": 0.0,
                "created_at": 1.0,
            }
        }
        with patch("server.jobs_store", fake_store):
            listing = list_video_jobs(x_user_id="test-user")
            detail = get_video_job("video-job-123", x_user_id="test-user")

        self.assertEqual(listing["jobs"][0]["job_type"], "video")
        self.assertEqual(detail["job_id"], "video-job-123")
        self.assertNotIn("tracks", detail)

    def test_video_download_endpoint_returns_owned_video_file(self):
        import tempfile
        from pathlib import Path
        from server import download_video_job_output

        with tempfile.TemporaryDirectory() as temp_dir:
            video_path = Path(temp_dir) / "clip.mp4"
            video_path.write_bytes(b"video")
            fake_store = {
                "video-job-123": {
                    "job_id": "video-job-123",
                    "job_type": "video",
                    "user_id": "test-user",
                    "file_path": str(video_path),
                    "filename": "clip.mp4",
                }
            }
            with patch("server.jobs_store", fake_store):
                response = download_video_job_output(
                    "video-job-123",
                    x_user_id="test-user",
                )

        self.assertEqual(response.media_type, "video/mp4")
        self.assertEqual(response.filename, "clip.mp4")




if __name__ == "__main__":
    unittest.main()
