"""Protocol tests run on Fedora; no display or installed updater is needed."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("executor_settings", Path(__file__).parents[1] / "console/app.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ConsoleProtocol(unittest.TestCase):
    def test_fixed_operations_and_boolean_policy(self):
        for operation in ("status", "check", "install", "remind"):
            self.assertEqual(module.update_arguments({"operation": operation}),
                             ["updates", operation, "--json"])
        self.assertEqual(module.update_arguments({"operation": "automatic", "enabled": False}),
                         ["updates", "automatic", "off", "--json"])

    def test_no_executable_url_channel_or_extra_arguments(self):
        for request in (
            None, [], {"operation": "setup"}, {"operation": "channel", "channel": "preview"},
            {"operation": "install", "url": "https://foreign.test/package"},
            {"operation": "status", "command": "touch /tmp/foreign"},
            {"operation": "automatic", "enabled": 1},
            {"operation": "automatic", "enabled": "off"},
        ):
            with self.assertRaises(ValueError):
                module.update_arguments(request)

    def test_background_polling_slows_down_when_idle_and_hidden(self):
        self.assertEqual(module.poll_interval_seconds(False, None), module.BACKGROUND_POLL_SECONDS)
        self.assertEqual(module.poll_interval_seconds(False, "idle"), module.BACKGROUND_POLL_SECONDS)
        self.assertEqual(module.poll_interval_seconds(True, "idle"), module.ACTIVE_POLL_SECONDS)
        for phase in module.ACTIVE:
            self.assertEqual(module.poll_interval_seconds(False, phase), module.ACTIVE_POLL_SECONDS)

    def test_background_lock_deduplicates_across_sessions(self):
        with tempfile.TemporaryDirectory() as directory:
            lock_path = Path(directory) / "console.lock"
            first = module.acquire_background_lock(lock_path)
            self.assertIsNotNone(first)
            try:
                self.assertIsNone(module.acquire_background_lock(lock_path))
            finally:
                first.close()
            reacquired = module.acquire_background_lock(lock_path)
            self.assertIsNotNone(reacquired)
            reacquired.close()


if __name__ == "__main__":
    unittest.main()
