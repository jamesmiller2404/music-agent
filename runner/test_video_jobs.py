import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from video_jobs import (
    build_format_selector,
    download_video,
    validate_video_url,
)


class VideoUrlValidationTests(unittest.TestCase):
    def test_accepts_supported_platform_urls(self):
        urls = [
            "https://www.youtube.com/watch?v=abc123",
            "https://youtu.be/abc123",
            "https://x.com:443/user/status/123",
            "https://x.com/user/status/123",
            "https://twitter.com/user/status/123",
            "https://www.facebook.com/watch/?v=123",
            "https://fb.watch/abc123/",
            "https://www.instagram.com/reel/abc123/",
        ]
        for url in urls:
            with self.subTest(url=url):
                self.assertEqual(validate_video_url(url), url)

    def test_rejects_non_https_and_untrusted_urls(self):
        urls = [
            "http://www.youtube.com/watch?v=abc123",
            "https://youtube.com.evil.example/watch?v=abc123",
            "https://evil-youtube.com/watch?v=abc123",
            "https://notx.com/user/status/123",
            "https://evil.example/?url=https://x.com",
            "https://user:pass@x.com/user/status/123",
            "https://x.com:8443/user/status/123",
            "https://x.com:/user/status/123",
            "file:///C:/video.mp4",
            "https://127.0.0.1/video",
            "",
            "x" * 2049,
        ]
        for url in urls:
            with self.subTest(url=url), self.assertRaises(ValueError):
                validate_video_url(url)


class VideoFormatSelectorTests(unittest.TestCase):
    def test_best_quality_prefers_separate_video_and_audio(self):
        selector = build_format_selector()
        self.assertIn("bestvideo", selector)
        self.assertIn("bestaudio", selector)

    def test_video_quality_is_capped(self):
        selector = build_format_selector(video_quality="720")
        self.assertIn("[height<=720]", selector)

    def test_audio_can_be_disabled(self):
        selector = build_format_selector(audio_enabled=False)
        self.assertIn("bestvideo", selector)
        self.assertNotIn("bestaudio", selector)
        self.assertNotIn("/best[", selector)

    def test_audio_quality_is_capped(self):
        selector = build_format_selector(audio_quality="192")
        self.assertIn("[abr<=192]", selector)

    def test_mp4_single_file_is_preferred_before_other_container_fallbacks(self):
        selector = build_format_selector(video_quality="720")
        mp4_single = selector.index("best[height<=720][ext=mp4]")
        generic_separate = selector.index("bestvideo[height<=720]+bestaudio")
        generic_single = selector.rindex("best[height<=720]")
        self.assertLess(mp4_single, generic_separate)
        self.assertLess(generic_separate, generic_single)

    def test_audio_quality_filter_is_kept_on_single_file_fallbacks(self):
        selector = build_format_selector(video_quality="720", audio_quality="128")
        self.assertIn("best[height<=720][ext=mp4][abr<=128]", selector)
        self.assertTrue(selector.endswith("best[height<=720][abr<=128]"))


    def test_rejects_unsupported_quality_options(self):
        with self.assertRaises(ValueError):
            build_format_selector(video_quality="8K")
        with self.assertRaises(ValueError):
            build_format_selector(audio_quality="lossless")


class VideoDownloadTests(unittest.TestCase):
    def test_download_uses_single_video_and_returns_output(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_dir = Path(temp_dir)
            output_file = output_dir / "Example [abc123].mp4"

            class FakeYdl:
                def __init__(self, options):
                    self.options = options

                def __enter__(self):
                    return self

                def __exit__(self, *_args):
                    return False

                def extract_info(self, url, download):
                    self.assert_url = url
                    self.assert_download = download
                    output_file.write_bytes(b"video")

            with patch("video_jobs.yt_dlp.YoutubeDL", FakeYdl):
                result = download_video(
                    "https://youtu.be/abc123",
                    output_dir,
                    ffmpeg_location="C:/ffmpeg",
                )

            self.assertEqual(result, output_file)
            self.assertTrue(output_file.exists())

    def test_raises_if_downloader_produces_no_video(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            class FakeYdl:
                def __init__(self, _options):
                    pass

                def __enter__(self):
                    return self

                def __exit__(self, *_args):
                    return False

                def extract_info(self, _url, download):
                    return {}

            with patch("video_jobs.yt_dlp.YoutubeDL", FakeYdl):
                with self.assertRaisesRegex(RuntimeError, "without producing"):
                    download_video("https://youtu.be/abc123", Path(temp_dir))


if __name__ == "__main__":
    unittest.main()
