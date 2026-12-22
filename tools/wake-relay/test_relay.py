"""Tests for the wake relay. Run with: python3 -m unittest discover tools/wake-relay"""

import json
import os
import tempfile
import unittest

import relay


class MagicPacket(unittest.TestCase):
    def test_six_ff_then_the_mac_sixteen_times(self):
        packet = relay.magic_packet("00:00:5E:00:53:01")
        self.assertEqual(len(packet), 102)
        self.assertEqual(packet[:6], b"\xff" * 6)
        self.assertEqual(packet[6:], bytes.fromhex("00005e005301") * 16)

    def test_any_usual_spelling_of_a_mac(self):
        for text in ("00-00-5e-00-53-01", "0000.5e00.5301", "00005E005301"):
            self.assertEqual(relay.parse_mac(text), bytes.fromhex("00005e005301"))

    def test_rejects_what_is_not_a_mac(self):
        for text in ("", "00:00:5E:00:53", "00:00:00:00:00:00", "FF:FF:FF:FF:FF:FF", "zz:00:5e:00:53:01"):
            with self.assertRaises(ValueError):
                relay.parse_mac(text)


class Secret(unittest.TestCase):
    def test_matches_only_the_same_secret(self):
        self.assertTrue(relay.secret_ok("a" * 24, "a" * 24))
        self.assertFalse(relay.secret_ok("a" * 23 + "b", "a" * 24))
        self.assertFalse(relay.secret_ok("a" * 23, "a" * 24))

    def test_an_empty_secret_never_matches(self):
        self.assertFalse(relay.secret_ok("", ""))
        self.assertFalse(relay.secret_ok("x", ""))


class Limits(unittest.TestCase):
    def test_window(self):
        now = [0.0]
        window = relay.Window(2, 10, clock=lambda: now[0])
        self.assertTrue(window.allow())
        self.assertTrue(window.allow())
        self.assertFalse(window.allow())
        now[0] = 10.5
        self.assertTrue(window.allow())

    def test_wrong_secrets_lock_one_address_out(self):
        sent = []
        r = relay.Relay({"secret": "s" * 20, "macs": ["00:00:5E:00:53:01"], "addresses": ["127.0.0.1"], "ports": [9]}, sender=lambda p, a, ports: sent.append(p) or 1)
        for _ in range(5):
            self.assertEqual(r.handle("POST", "/wake", "Bearer nope", "10.0.0.1")[0], 401)
        # Even the right secret is refused from that address for now; another address is not affected.
        self.assertEqual(r.handle("POST", "/wake", "Bearer " + "s" * 20, "10.0.0.1")[0], 429)
        self.assertEqual(r.handle("POST", "/wake", "Bearer " + "s" * 20, "10.0.0.2")[0], 200)
        self.assertEqual(len(sent), 1)

    def test_wakes_are_spaced_out(self):
        r = relay.Relay({"secret": "s" * 20, "macs": ["00:00:5E:00:53:01"], "addresses": ["127.0.0.1"], "ports": [9]}, sender=lambda p, a, ports: 1)
        auth = "Bearer " + "s" * 20
        self.assertEqual(r.handle("POST", "/wake", auth, "x")[0], 200)
        self.assertEqual(r.handle("POST", "/wake", auth, "x")[0], 429)
        # Checking the secret sends nothing and is not limited by wakes.
        self.assertEqual(r.handle("POST", "/check", auth, "x"), (200, {"ok": True, "macs": ["00:00:5E:00:53:01"]}))

    def test_health_tells_nothing(self):
        r = relay.Relay({"secret": "s" * 20, "macs": ["00:00:5E:00:53:01"], "addresses": [], "ports": [9]})
        self.assertEqual(r.handle("GET", "/health", "", "x"), (200, {"ok": True}))
        self.assertEqual(r.handle("GET", "/wake", "", "x")[0], 404)


class Config(unittest.TestCase):
    def write(self, value):
        handle = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        json.dump(value, handle)
        handle.close()
        self.addCleanup(os.unlink, handle.name)
        return handle.name

    def test_reads_and_normalises(self):
        config = relay.load_config(self.write({"secret": "x" * 16, "macs": ["00-00-5e-00-53-01"], "addresses": ["192.168.0.255"]}))
        self.assertEqual(config["macs"], ["00:00:5E:00:53:01"])
        self.assertEqual(config["ports"], [9, 7])
        self.assertEqual(config["addresses"], ["192.168.0.255"])

    def test_refuses_a_short_secret_or_no_computer(self):
        with self.assertRaises(ValueError):
            relay.load_config(self.write({"secret": "short", "macs": ["00:00:5E:00:53:01"]}))
        with self.assertRaises(ValueError):
            relay.load_config(self.write({"secret": "x" * 16, "macs": []}))


if __name__ == "__main__":
    unittest.main()
