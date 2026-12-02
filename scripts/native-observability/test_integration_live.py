import unittest
from unittest.mock import patch

from live import Discovery


class ConcurrentDiscoveryTests(unittest.TestCase):
    def test_refresh_publishes_bindings_only_when_complete(self):
        import json
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            data = home / "data"
            data.mkdir()
            (data / "desktop-connection.json").write_text(
                json.dumps(
                    {
                        "url": "http://127.0.0.1:4317",
                        "token": "synthetic",
                        "agentId": "default",
                    }
                )
            )
            discovery = Discovery([data])
            discovery.bindings = {"existing": {"marker": True}}

            def inspect_read(*args):
                self.assertIn("existing", discovery.bindings)
                return "node"

            with (
                patch("live.Path.home", return_value=home),
                patch("live.listeners", return_value=[123]),
                patch("live.command", side_effect=inspect_read),
                patch("live.cwd", return_value=str(home)),
            ):
                result = discovery.discover()
            self.assertEqual(len(result["items"]), 1)
            self.assertEqual(set(discovery.bindings), {result["items"][0]["id"]})
