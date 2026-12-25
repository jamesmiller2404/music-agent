import socket
import unittest
import io
import tempfile
from email.message import Message
from pathlib import Path
from PIL import Image
from unittest.mock import Mock, patch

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
            "https://www.youtube.com/watch?v=not-valid",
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

class FakeResponse:
    def __init__(self, status=200, content_type="image/png",
                 body=b"", headers=None):
        self.status = status
        self.code = status
        self.headers = Message()
        self.headers["Content-Type"] = content_type

        for key, value in (headers or {}).items():
            self.headers[key] = value

        self.body = io.BytesIO(body)
        self.closed = False

    def read(self, size=-1):
        return self.body.read(size)

    def close(self):
        self.closed = True
        self.body.close()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        self.close()


def make_test_image(image_format="PNG", size=(64, 64)):
    image = Image.new("RGB", size)
    pixels = [
        (
            (x * 17 + y * 3) % 256,
            (x * 5 + y * 19) % 256,
            (x * 11 + y * 7) % 256,
        )
        for y in range(size[1])
        for x in range(size[0])
    ]
    image.putdata(pixels)

    buffer = io.BytesIO()
    image.save(buffer, format=image_format)
    return buffer.getvalue()


class ArtworkDownloadTests(unittest.TestCase):
    TEST_URL = "https://coverartarchive.org/release/test/front-500"

    def download_with_response(self, response, filename="cover.jpg"):
        temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(temp_dir.cleanup)
        destination = Path(temp_dir.name) / filename

        with patch.object(
            safe_urls_module,
            "_open_pinned_artwork_url",
            return_value=response,
        ):
            result = safe_urls_module.download_cover_jpg(
                self.TEST_URL, destination
            )

        return result, destination

    def test_rejects_redirect_to_unapproved_host(self):
        response = FakeResponse(
            status=302,
            headers={"Location": "https://evil.example/image.png"},
        )

        with patch.object(
            safe_urls_module,
            "_open_pinned_artwork_url",
            return_value=response,
        ) as opener:
            result = safe_urls_module.download_cover_jpg(
                self.TEST_URL, Path("unused.jpg")
            )

        self.assertIsNone(result)
        self.assertEqual(opener.call_count, 1)
        self.assertTrue(response.closed)

    def test_rejects_http_redirect(self):
        response = FakeResponse(
            status=302,
            headers={"Location": "http://archive.org/image.png"},
        )

        with patch.object(
            safe_urls_module,
            "_open_pinned_artwork_url",
            return_value=response,
        ):
            result = safe_urls_module.download_cover_jpg(
                self.TEST_URL, Path("unused.jpg")
            )

        self.assertIsNone(result)

    def test_rejects_redirect_to_ip_literal(self):
        response = FakeResponse(
            status=302,
            headers={"Location": "https://127.0.0.1/image.png"},
        )

        with patch.object(
            safe_urls_module,
            "_open_pinned_artwork_url",
            return_value=response,
        ):
            result = safe_urls_module.download_cover_jpg(
                self.TEST_URL, Path("unused.jpg")
            )

        self.assertIsNone(result)

    def test_rejects_too_many_redirects(self):
        responses = [
            FakeResponse(
                status=302,
                headers={
                    "Location": f"https://archive.org/image-{index}.png"
                },
            )
            for index in range(safe_urls_module._MAX_REDIRECTS + 1)
        ]

        with patch.object(
            safe_urls_module,
            "_open_pinned_artwork_url",
            side_effect=responses,
        ) as opener:
            result = safe_urls_module.download_cover_jpg(
                self.TEST_URL, Path("unused.jpg")
            )

        self.assertIsNone(result)
        self.assertEqual(
            opener.call_count,
            safe_urls_module._MAX_REDIRECTS + 1,
        )

    def test_allows_coverartarchive_redirect_to_archive_org(self):
        redirect = FakeResponse(
            status=302,
            headers={
                "Location": "https://ia800000.us.archive.org/image.png"
            },
        )
        image_response = FakeResponse(
            content_type="image/png",
            body=make_test_image("PNG"),
        )

        with tempfile.TemporaryDirectory() as temp_dir:
            destination = Path(temp_dir) / "cover.jpg"

            with patch.object(
                safe_urls_module,
                "_open_pinned_artwork_url",
                side_effect=[redirect, image_response],
            ) as opener:
                result = safe_urls_module.download_cover_jpg(
                    self.TEST_URL, destination
                )

            self.assertEqual(result, destination)
            self.assertEqual(opener.call_count, 2)
            self.assertTrue(
                opener.call_args_list[1].args[0].startswith(
                    "https://ia800000.us.archive.org/"
                )
            )

    def test_rejects_content_length_over_limit(self):
        response = FakeResponse(
            content_type="image/png",
            headers={
                "Content-Length":
                    str(safe_urls_module._MAX_ARTWORK_BYTES + 1)
            },
        )

        result, _ = self.download_with_response(response)

        self.assertIsNone(result)

    def test_rejects_streamed_body_over_limit_without_length_header(self):
        body = b"x" * (safe_urls_module._MAX_ARTWORK_BYTES + 1)
        response = FakeResponse(
            content_type="image/png",
            body=body,
        )

        result, _ = self.download_with_response(response)

        self.assertIsNone(result)

    def test_rejects_invalid_content_length(self):
        response = FakeResponse(
            content_type="image/png",
            headers={"Content-Length": "not-a-number"},
        )

        result, _ = self.download_with_response(response)

        self.assertIsNone(result)

    def test_rejects_unsupported_content_type(self):
        response = FakeResponse(
            content_type="application/octet-stream",
            body=make_test_image("PNG"),
        )

        result, _ = self.download_with_response(response)

        self.assertIsNone(result)

    def test_rejects_mime_type_that_does_not_match_image_format(self):
        # Valid PNG bytes deliberately served with a JPEG content type.
        response = FakeResponse(
            content_type="image/jpeg",
            body=make_test_image("PNG"),
        )

        result, _ = self.download_with_response(response)

        self.assertIsNone(result)

    def test_rejects_malformed_image_bytes(self):
        response = FakeResponse(
            content_type="image/png",
            body=b"not a real image" * 20,
        )

        result, _ = self.download_with_response(response)

        self.assertIsNone(result)

    def test_rejects_images_over_pixel_limit(self):
        # Lower the threshold in this test to avoid allocating a huge image.
        response = FakeResponse(
            content_type="image/png",
            body=make_test_image("PNG", size=(11, 10)),
        )

        with patch.object(
            safe_urls_module,
            "_MAX_ARTWORK_PIXELS",
            100,
        ):
            result, _ = self.download_with_response(response)

        self.assertIsNone(result)

    def test_converts_valid_png_to_jpeg(self):
        response = FakeResponse(
            content_type="image/png",
            body=make_test_image("PNG"),
        )

        result, destination = self.download_with_response(response)

        self.assertEqual(result, destination)
        self.assertTrue(destination.exists())

        with Image.open(destination) as image:
            self.assertEqual(image.format, "JPEG")
            self.assertEqual(image.mode, "RGB")

    def test_converts_valid_webp_to_jpeg(self):
        if ".webp" not in Image.registered_extensions():
            self.skipTest("Pillow WebP support is unavailable")

        response = FakeResponse(
            content_type="image/webp",
            body=make_test_image("WEBP"),
        )

        result, destination = self.download_with_response(response)

        self.assertEqual(result, destination)

        with Image.open(destination) as image:
            self.assertEqual(image.format, "JPEG")
            self.assertEqual(image.mode, "RGB")

class DnsPinningTests(unittest.TestCase):
    TEST_HOST = "coverartarchive.org"
    TEST_URL = "https://coverartarchive.org/release/test/front-500"

    def test_rejects_mixed_public_and_private_dns_answers(self):
        answers = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("1.1.1.1", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443)),
        ]

        with patch.object(
            safe_urls_module.socket,
            "getaddrinfo",
            return_value=answers,
        ):
            with self.assertRaises(ValueError):
                safe_urls_module._resolve_public_ip(self.TEST_HOST, 443)

    def test_opener_uses_the_resolved_public_ip(self):
        public_answer = (
            socket.AF_INET,
            socket.SOCK_STREAM,
            6,
            "",
            ("1.1.1.1", 443),
        )

        fake_opener = Mock()
        fake_opener.open.return_value = FakeResponse()

        with patch.object(
            safe_urls_module.socket,
            "getaddrinfo",
            return_value=[public_answer],
        ) as resolver, patch.object(
            safe_urls_module.urllib.request,
            "build_opener",
            return_value=fake_opener,
        ) as build_opener:

            safe_urls_module._open_pinned_artwork_url(self.TEST_URL)

        resolver.assert_called_once_with(
            self.TEST_HOST,
            443,
            type=socket.SOCK_STREAM,
        )


        build_opener.assert_called_once()

        handlers = build_opener.call_args.args
        pinned_handlers = [
            handler
            for handler in handlers
            if isinstance(handler, safe_urls_module._PinnedHTTPSHandler)
        ]

        self.assertEqual(len(pinned_handlers), 1)
        self.assertEqual(pinned_handlers[0]._pinned_ip, "1.1.1.1")

    def test_private_dns_answer_prevents_opener_creation(self):
        private_answer = (
            socket.AF_INET,
            socket.SOCK_STREAM,
            6,
            "",
            ("127.0.0.1", 443),
        )

        with patch.object(
            safe_urls_module.socket,
            "getaddrinfo",
            return_value=[private_answer],
        ), patch.object(
            safe_urls_module.urllib.request,
            "build_opener",
        ) as build_opener:

            with self.assertRaises(ValueError):
                safe_urls_module._open_pinned_artwork_url(self.TEST_URL)

        build_opener.assert_not_called()

    def test_connection_uses_pinned_ip_but_original_tls_hostname(self):
        connection = safe_urls_module._PinnedHTTPSConnection(
            self.TEST_HOST,
            pinned_ip="1.1.1.1",
        )

        raw_socket = object()
        tls_socket = object()

        with patch.object(
            safe_urls_module.socket,
            "create_connection",
            return_value=raw_socket,
        ) as create_connection, patch.object(
            connection._context,
            "wrap_socket",
            return_value=tls_socket,
        ) as wrap_socket:

            connection.connect()

        create_connection.assert_called_once_with(
            ("1.1.1.1", 443),
            connection.timeout,
            connection.source_address,
        )

        wrap_socket.assert_called_once_with(
            raw_socket,
            server_hostname=self.TEST_HOST,
        )

        self.assertIs(connection.sock, tls_socket)

    def test_https_handler_passes_pinned_ip_to_connection(self):
        handler = safe_urls_module._PinnedHTTPSHandler("1.1.1.1")
        request = safe_urls_module.urllib.request.Request(self.TEST_URL)

        with patch.object(handler, "do_open", return_value="opened") as do_open:
            result = handler.https_open(request)

        self.assertEqual(result, "opened")

        connection_factory = do_open.call_args.args[0]
        connection = connection_factory(self.TEST_HOST, timeout=7)

        self.assertIsInstance(
            connection,
            safe_urls_module._PinnedHTTPSConnection,
        )
        self.assertEqual(connection._pinned_ip, "1.1.1.1")

if __name__ == "__main__":
    unittest.main()
