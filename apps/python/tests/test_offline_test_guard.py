import os
import socket
import subprocess
import unittest


class OfflineTestGuardTests(unittest.TestCase):
    def test_offline_test_mode_is_explicitly_enabled(self):
        self.assertEqual(os.environ.get("WORKSPACE_TEST_OFFLINE"), "1")

    def test_external_name_resolution_is_blocked(self):
        with self.assertRaises(socket.gaierror):
            socket.getaddrinfo("example.com", 443)

    def test_loopback_resolution_remains_available_for_local_http_tests(self):
        results = socket.getaddrinfo("127.0.0.1", 0)
        self.assertTrue(results)

    def test_direct_external_socket_connect_is_blocked_before_network_io(self):
        client = socket.socket()
        try:
            with self.assertRaisesRegex(OSError, "network access disabled"):
                client.connect(("203.0.113.10", 443))
        finally:
            client.close()

    def test_external_connect_ex_is_blocked_before_network_io(self):
        client = socket.socket()
        try:
            self.assertNotEqual(client.connect_ex(("203.0.113.10", 443)), 0)
        finally:
            client.close()

    def test_provider_cli_execution_is_blocked(self):
        with self.assertRaisesRegex(RuntimeError, "disabled by WORKSPACE_TEST_OFFLINE"):
            subprocess.run(["kaggle", "kernels", "push"], check=False)

    def test_shell_wrapped_provider_cli_execution_is_blocked(self):
        with self.assertRaisesRegex(RuntimeError, "disabled by WORKSPACE_TEST_OFFLINE"):
            subprocess.run(["/bin/sh", "-c", "kaggle kernels push"], check=False)


if __name__ == "__main__":
    unittest.main()
