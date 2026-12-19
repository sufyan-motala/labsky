import json
import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import load_feed

f = load_feed()


class FakeLabsky:
    """http.server stand-in for labsky: records POST /api/events bodies, serves a small /api/snapshot."""

    def __init__(self, status=202, delay=0.0):
        self.posts, self.auth, self.status, self.delay, self.snapshots = [], [], status, delay, 0
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if self.path != "/api/snapshot":
                    self.send_response(404)
                    self.end_headers()
                    return
                outer.snapshots += 1
                body = json.dumps({"entities": [{"id": "svc:sonarr", "kind": "service", "label": "sonarr"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(n)
                time.sleep(outer.delay)
                outer.posts.append(json.loads(body))
                outer.auth.append(self.headers.get("Authorization"))
                self.send_response(outer.status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"{}")

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def make_feed(url, clock=None, start_thread=False):
    cfg = f.Config(url, "tok", "agent:jarvis", "jarvis", True)
    return f.Feed(config_getter=lambda: cfg, clock=clock or time.monotonic, start_thread=start_thread)


class SenderTests(unittest.TestCase):
    def setUp(self):
        self.srv = FakeLabsky()

    def tearDown(self):
        self.srv.close()

    def test_batches_with_auth_and_fixed_fields(self):
        clock = Clock()
        feed = make_feed(self.srv.url, clock)
        for i in range(30):
            clock.t += 1.0  # enough to refill the rate bucket and leave the coalesce window
            self.assertTrue(feed.emit("line %d" % i))
        feed.step()
        feed.step()
        self.assertEqual([len(p) for p in self.srv.posts], [20, 10])
        self.assertEqual(set(self.srv.auth), {"Bearer tok"})
        ev = self.srv.posts[0][0]
        self.assertEqual(ev, {"text": "line 0", "source": "jarvis", "level": "info", "actor": "agent:jarvis"})
        self.assertEqual(self.srv.snapshots, 1)
        self.assertEqual(feed.stats["sent"], 30)

    def test_snapshot_feeds_target_index(self):
        feed = make_feed(self.srv.url)
        self.assertTrue(feed.refresh_index(feed.config()))
        text, target = f.phrase_for_tool(feed, "terminal", {"command": "docker logs sonarr | tail"})
        self.assertEqual((text, target), ("ran docker", "svc:sonarr"))

    def test_coalesce_identical_within_3s(self):
        clock = Clock()
        feed = make_feed(self.srv.url, clock)
        self.assertTrue(feed.emit("read a file"))
        clock.t += 1
        self.assertFalse(feed.emit("read a file"))
        clock.t += 1
        self.assertFalse(feed.emit("read a file"))
        clock.t += 1.5
        self.assertTrue(feed.emit("read a file"))   # 3.5 s after the first
        self.assertTrue(feed.emit("searched the web"))
        self.assertTrue(feed.emit("read a file"))   # not consecutive any more
        self.assertEqual(feed.pending(), 4)

    def test_rate_cap(self):
        clock = Clock()
        feed = make_feed(self.srv.url, clock)
        accepted = sum(feed.emit("line %d" % i) for i in range(50))  # same instant
        self.assertEqual(accepted, int(f.RATE_BURST))
        clock.t += 5
        accepted = sum(feed.emit("more %d" % i) for i in range(50))
        self.assertEqual(accepted, int(f.RATE_BURST))  # refills at 2/s, capped at the burst
        self.assertTrue(feed.emit("tool x failed", "warn"))  # warnings bypass the cap

    def test_bounded_queue_drops_oldest(self):
        clock = Clock()
        feed = make_feed(self.srv.url, clock)
        for i in range(f.QUEUE_MAX + 50):
            clock.t += 0.01
            feed.emit("w%d" % i, "warn")
        self.assertEqual(feed.pending(), f.QUEUE_MAX)
        self.assertEqual(feed._queue[0][1]["text"], "w50")

    def test_stale_events_dropped(self):
        clock = Clock()
        feed = make_feed(self.srv.url, clock)
        feed.emit("old")
        clock.t += f.MAX_AGE_S + 1
        feed.emit("new")
        feed.step()
        self.assertEqual([e["text"] for e in self.srv.posts[0]], ["new"])


class ServerDownTests(unittest.TestCase):
    def test_server_down_never_blocks_and_backs_off(self):
        url = "http://127.0.0.1:%d" % free_port()  # nothing listening
        clock = Clock()
        feed = make_feed(url, clock)
        t0 = time.monotonic()
        for i in range(500):
            clock.t += 0.6
            feed.emit("x%d" % i)
        self.assertLess(time.monotonic() - t0, 0.5, "emit must be instant even with the server down")
        feed.step()
        self.assertEqual(feed.stats["failed_posts"], 1)
        backoff_until = feed._backoff_until
        self.assertGreater(backoff_until, clock.t)
        before = feed.pending()
        feed.step()  # inside backoff: no attempt
        self.assertEqual((feed.stats["failed_posts"], feed.pending()), (1, before))
        clock.t = backoff_until + 0.1
        feed.step()
        self.assertEqual(feed.stats["failed_posts"], 2)
        self.assertGreater(feed._backoff_until - clock.t, backoff_until - (clock.t - 0.1) - 2.0 - 1e-6)

    def test_hanging_server_costs_the_worker_not_the_hook(self):
        srv = FakeLabsky(delay=5.0)  # slower than the 2 s timeout
        try:
            feed = make_feed(srv.url, start_thread=True)
            t0 = time.monotonic()
            for i in range(20):
                feed.emit("h%d" % i, "warn")
            self.assertLess(time.monotonic() - t0, 0.2)
            self.assertTrue(feed._thread.daemon)
            deadline = time.monotonic() + 6
            while feed.stats["failed_posts"] == 0 and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertEqual(feed.stats["failed_posts"], 1)  # timed out after ~2 s, now backing off
        finally:
            srv.close()

    def test_401_backs_off_long(self):
        srv = FakeLabsky(status=401)
        try:
            clock = Clock()
            feed = make_feed(srv.url, clock)
            feed.emit("x")
            feed.step()
            self.assertEqual(feed._backoff_until - clock.t, f.BACKOFF_MAX_S)
        finally:
            srv.close()

    def test_recovers_after_server_returns(self):
        port = free_port()
        clock = Clock()
        feed = make_feed("http://127.0.0.1:%d" % port, clock)
        feed.emit("a")
        feed.step()
        self.assertEqual(feed.stats["failed_posts"], 1)
        srv = FakeLabsky()
        try:
            feed._cfg.url = srv.url
            clock.t = feed._backoff_until + 0.1
            feed.emit("b")
            feed.step()
            self.assertEqual([e["text"] for e in srv.posts[0]], ["b"])
            self.assertEqual(feed._backoff_s, 0.0)
        finally:
            srv.close()


class PluginRegisterTests(unittest.TestCase):
    def test_register_wires_hooks(self):
        import importlib.util
        import os
        import sys
        from . import PLUGIN_DIR
        spec = importlib.util.spec_from_file_location("labsky_feed_pkg", os.path.join(PLUGIN_DIR, "__init__.py"),
                                                      submodule_search_locations=[PLUGIN_DIR])
        mod = importlib.util.module_from_spec(spec)
        sys.modules["labsky_feed_pkg"] = mod
        spec.loader.exec_module(mod)
        hooks = {}

        class Ctx:
            def register_hook(self, name, fn):
                hooks[name] = fn

        mod.register(Ctx())
        self.assertEqual(set(hooks), {"on_tool_start", "post_tool_call", "on_session_start", "on_session_end",
                                      "subagent_start", "subagent_stop", "pre_llm_call", "post_llm_call",
                                  "pre_approval_request", "post_approval_response"})


if __name__ == "__main__":
    unittest.main()
