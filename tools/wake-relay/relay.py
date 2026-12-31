#!/usr/bin/env python3
"""Switchyard wake relay.

Wakes a sleeping computer for Switchyard's phone app when the phone is away from home. A
Wake-on-LAN "magic packet" is a broadcast, and a broadcast cannot cross Tailscale; so this small
server runs on an always-on machine on the same network as the computer, and sends the packet
there when the phone asks it to over Tailscale.

It wakes only the computers it was set up with, only for a caller that knows the shared secret,
and only a few times a minute. It needs Python 3.8 or newer and nothing else.

    POST /wake    sends the magic packet           Authorization: Bearer <secret>
    POST /check   checks the secret, sends nothing  Authorization: Bearer <secret>
    GET  /health  says it runs; tells nothing else

Settings come from a JSON file (relay.py --config relay.json):

    {
      "bind": "100.101.102.103",       the address to listen on; this machine's Tailscale address
      "port": 47619,
      "secret": "...",                 at least 16 characters
      "macs": ["00:00:5E:00:53:01"],   the computers it may wake
      "addresses": ["255.255.255.255", "192.168.0.255"],   where the packet is sent
      "ports": [9, 7]
    }
"""

import argparse
import hmac
import json
import logging
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY = 4096
log = logging.getLogger("wake-relay")


def parse_mac(text):
    """Six bytes from a MAC address written with colons, dashes, dots or nothing between the pairs."""
    digits = "".join(ch for ch in str(text) if ch not in ":-. ")
    if len(digits) != 12:
        raise ValueError(f"not a MAC address: {text!r}")
    raw = bytes.fromhex(digits)
    if raw in (b"\x00" * 6, b"\xff" * 6):
        raise ValueError(f"not a usable MAC address: {text!r}")
    return raw


def magic_packet(mac):
    """Six 0xFF bytes, then the MAC address sixteen times: 102 bytes that wake the computer with that address."""
    return b"\xff" * 6 + parse_mac(mac) * 16


def secret_ok(given, expected):
    """Compares in constant time, so the answer's timing tells nothing about the secret. An empty secret never matches."""
    if not expected or not given:
        return False
    return hmac.compare_digest(str(given).encode("utf-8"), str(expected).encode("utf-8"))


class Window:
    """Allows at most `limit` events in any `seconds`, per key."""

    def __init__(self, limit, seconds, clock=time.monotonic):
        self.limit, self.seconds, self.clock = limit, seconds, clock
        self.seen = {}
        self.lock = threading.Lock()

    def allow(self, key="", record=True):
        now = self.clock()
        with self.lock:
            recent = [t for t in self.seen.get(key, []) if now - t < self.seconds]
            ok = len(recent) < self.limit
            if ok and record:
                recent.append(now)
            if recent:
                self.seen[key] = recent
            else:
                self.seen.pop(key, None)
            # A flood from many addresses must not grow the table without bound.
            if len(self.seen) > 1000:
                self.seen.clear()
            return ok

    def note(self, key=""):
        with self.lock:
            self.seen.setdefault(key, []).append(self.clock())


def send(packets, addresses, ports, repeat=3):
    """Sends each packet to every address and port, a few times over (UDP may drop one). Returns how many were sent."""
    sent = 0
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for attempt in range(repeat):
            for packet in packets:
                for address in addresses:
                    for port in ports:
                        try:
                            sock.sendto(packet, (address, port))
                            sent += 1
                        except OSError as err:
                            log.warning("could not send to %s:%s: %s", address, port, err)
            if attempt + 1 < repeat:
                time.sleep(0.1)
    return sent


def load_config(path):
    """Reads and checks the settings. Raises ValueError saying what is wrong."""
    with open(path, encoding="utf-8") as handle:
        config = json.load(handle)
    secret = str(config.get("secret", ""))
    if len(secret) < 16:
        raise ValueError("secret must be at least 16 characters")
    macs = [m for m in config.get("macs", []) if m]
    if not macs:
        raise ValueError("macs must name at least one computer")
    for mac in macs:
        parse_mac(mac)
    ports = [int(p) for p in config.get("ports", [9, 7])]
    if not ports or any(p < 1 or p > 65535 for p in ports):
        raise ValueError("ports must be between 1 and 65535")
    return {
        "bind": str(config.get("bind", "127.0.0.1")),
        "port": int(config.get("port", 47619)),
        "secret": secret,
        "macs": [":".join(f"{b:02X}" for b in parse_mac(m)) for m in macs],
        "addresses": [str(a) for a in config.get("addresses", ["255.255.255.255"])] or ["255.255.255.255"],
        "ports": ports,
    }


class Relay:
    """What the server does, apart from HTTP: checks the caller and sends the packets."""

    def __init__(self, config, sender=send):
        self.config = config
        self.sender = sender
        # Wakes: one every few seconds, and a handful a minute. More never helps a sleeping computer.
        self.wakes = Window(1, 3)
        self.wakes_minute = Window(6, 60)
        # Wrong secrets: five a minute from one address, then that address waits.
        self.failures = Window(5, 60)

    def handle(self, method, path, auth, client):
        """Returns (status, body) for one request."""
        if method == "GET" and path == "/health":
            return 200, {"ok": True}
        if method != "POST" or path not in ("/wake", "/check"):
            return 404, {"error": "not found"}
        if not self.failures.allow(client, record=False):
            return 429, {"error": "too many wrong secrets; wait a minute"}
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        if not secret_ok(token, self.config["secret"]):
            self.failures.note(client)
            log.warning("wrong secret from %s", client)
            return 401, {"error": "wrong secret"}
        if path == "/check":
            return 200, {"ok": True, "macs": self.config["macs"]}
        if not self.wakes.allow() or not self.wakes_minute.allow():
            return 429, {"error": "a wake was just sent; wait a few seconds"}
        packets = [magic_packet(mac) for mac in self.config["macs"]]
        sent = self.sender(packets, self.config["addresses"], self.config["ports"])
        log.info("sent a wake for %s to %s on ports %s (%d packets), asked by %s",
                 ", ".join(self.config["macs"]), ", ".join(self.config["addresses"]),
                 ", ".join(map(str, self.config["ports"])), sent, client)
        if not sent:
            return 500, {"error": "no packet could be sent"}
        return 200, {"ok": True, "sent": sent, "macs": self.config["macs"]}


def make_handler(relay):
    class Handler(BaseHTTPRequestHandler):
        server_version = "SwitchyardWakeRelay"
        sys_version = ""
        timeout = 10

        def answer(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                status, body = 413, {"error": "too large"}
            else:
                if length:
                    self.rfile.read(length)
                status, body = relay.handle(self.command, self.path.split("?")[0], self.headers.get("Authorization", ""), self.client_address[0])
            data = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            # It answers one request per connection (HTTP/1.0); said out loud, so no client sends a
            # second request on a connection that is being closed.
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)

        do_GET = answer
        do_POST = answer

        def log_message(self, fmt, *args):
            log.debug("%s %s", self.client_address[0], fmt % args)

    return Handler


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):
        # The Tailscale address may not exist yet when the service starts at boot. Linux can bind to
        # it anyway (IP_FREEBIND), and the relay answers as soon as Tailscale is up.
        freebind = getattr(socket, "IP_FREEBIND", 15 if sys.platform.startswith("linux") else None)
        if freebind is not None:
            try:
                self.socket.setsockopt(socket.IPPROTO_IP, freebind, 1)
            except OSError:
                pass
        super().server_bind()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Sends Wake-on-LAN packets for Switchyard's phone app.")
    parser.add_argument("--config", required=True, help="the settings file (JSON)")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        config = load_config(args.config)
    except (OSError, ValueError) as err:
        log.error("cannot start: %s", err)
        return 2
    server = Server((config["bind"], config["port"]), make_handler(Relay(config)))
    log.info("listening on %s:%d, waking %s", config["bind"], server.server_address[1], ", ".join(config["macs"]))
    # Says which port it got, for a caller that asked for any free one (port 0).
    print(f"PORT {server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
