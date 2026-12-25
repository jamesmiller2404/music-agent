import socket
import unittest
from unittest.mock import patch

try:
    from . import safe_urls as safe_urls_module
except ImportError:
    import safe_urls as safe_urls_module

canonicalize_youtube_url = safe_urls_module.canonicalize_youtube_url
validate_artwork_url = safe_urls_module.validate_artwork_url
_resolve_public_ip = safe_urls_module._resolve_public_ip


class UrlValidationTests(unittest.TestCase):
    def test_accepts_expected_artwork_providers(self):
        self.assertEqual(
            validate_artwork_url("https://coverartarchive.org/release/abc/front-500"),
            "https://coverartarchive.org/release/abc/front-500",
        )
        self.assertEqual(
            validate_artwork_url("https://is1-ssl.mzstatic.com/image/thumb/example.jpg"),
            "https://is1-ssl.mzstatic.com/image/thumb/example.jpg",
        )

    def test_rejects_untrusted_artwork_destinations(self):
        rejected = [
            "http://coverartarchive.org/image.jpg",
            "https://coverartarchive.org.evil.example/image.jpg",
            "https://127.0.0.1/image.jpg",
            "https://user:pass@coverartarchive.org/image.jpg",
            "https://coverartarchive.org:8443/image.jpg",
            "https://coverartarchive.org\\\\@127.0.0.1/image.jpg",
        ]
        for url in rejected:
            with self.subTest(url=url), self.assertRaises(ValueError):
                validate_artwork_url(url)

    def test_canonicalizes_supported_youtube_urls(self):
        self.assertEqual(
            canonicalize_youtube_url("https://youtu.be/abcdefghijk?t=12"),
            "https://www.youtube.com/watch?v=abcdefghijk",
        )
        self.assertEqual(
            canonicalize_youtube_url("https://www.youtube.com/watch?v=abcdefghijk&list=PL123"),
            "https://www.youtube.com/watch?v=abcdefghijk",
        )
        self.assertEqual(
            canonicalize_youtube_url("https://www.youtube.com/shorts/abcdefghijk"),
            "https://www.youtube.com/watch?v=abcdefghijk",
        )

    def test_rejects_non_youtube_or_invalid_video_urls(self):
        rejected = [
            "http://www.youtube.com/watch?v=abcdefghijk",
            "https://youtube.com.evil.example/watch?v=abcdefghijk",
            "https://127.0.0.1/watch?v=abcdefghijk",
            "https://www.youtube.com/watch?v=not-a-video",
            "https://www.youtube.com/channel/UC123",
            "https://example.com/video/abcdefghijk",
        ]
        for url in rejected:
            with self.subTest(url=url), self.assertRaises(ValueError):
                canonicalize_youtube_url(url)


    def test_rejects_private_dns_answers(self):
        private_answer = (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))
        with patch.object(safe_urls_module.socket, "getaddrinfo", return_value=[private_answer]):
            with self.assertRaises(ValueError):
                _resolve_public_ip("coverartarchive.org", 443)

    def test_pins_a_public_dns_answer(self):
        public_answer = (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("1.1.1.1", 443))
        with patch.object(safe_urls_module.socket, "getaddrinfo", return_value=[public_answer]):
            self.assertEqual(_resolve_public_ip("coverartarchive.org", 443), "1.1.1.1")


if __name__ == "__main__":
    unittest.main()
