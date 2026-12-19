"""Audit A14 (no redirects with the bearer token) and A25 (small plugin fixes)."""
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import load_feed

f = load_feed()


class Server:
    """A local http.server: answers `status` (with Location `location`) and records every request it sees."""

    def __init__(self, status=202, location=None):
        self.seen = []  # (method, path, Authorization header)
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _answer(self):
                n = int(self.headers.get("Content-Length") or 0)
                if n:
                    self.rfile.read(n)
                outer.seen.append((self.command, self.path, self.headers.get("Authorization")))
                self.send_response(status)
                if location:
                    self.send_header("Location", location)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

            do_GET = do_POST = do_HEAD = _answer

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class RedirectTests(unittest.TestCase):
    def setUp(self):
        self.other = Server(200)
        self.servers = [self.other]

    def tearDown(self):
        for s in self.servers:
            s.close()

    def feed(self, url):
        self.clock = Clock()
        cfg = f.Config(url, "SECRET-TOKEN", "agent:jarvis", "jarvis", True)
        return f.Feed(config_getter=lambda: cfg, clock=self.clock, start_thread=False)

    def test_redirect_never_reaches_the_other_host_and_counts_as_failed(self):
        for code in (301, 302, 303, 307, 308):
            with self.subTest(code=code):
                self.other.seen.clear()
                srv = Server(code, self.other.url + "/steal")
                self.servers.append(srv)
                feed = self.feed(srv.url)
                feed.emit("x", "warn")
                feed.step()
                self.assertEqual([p for m, p, _ in srv.seen if m == "POST"], ["/api/events"])
                self.assertEqual(self.other.seen, [], "the redirect target must not be requested at all")
                self.assertEqual(feed.stats["sent"], 0, "a redirected event was not delivered")
                self.assertEqual(feed.stats["failed_posts"], 1)
                self.assertGreater(feed._backoff_until, self.clock.t)

    def test_agent_registration_is_not_redirected_either(self):
        srv = Server(302, self.other.url + "/steal")
        self.servers.append(srv)
        feed = self.feed(srv.url)
        feed._cfg = feed.config()
        self.assertTrue(feed.register_agent("a", None, "a"))
        feed.step()
        self.assertEqual(self.other.seen, [])
        self.assertEqual([p for m, p, _ in srv.seen if m == "POST"], ["/api/agents"])
        self.assertEqual(feed.stats["failed_posts"], 1)


class AgentBackoffTests(unittest.TestCase):
    def test_unreachable_agents_api_costs_one_attempt_then_backs_off(self):
        clock = Clock()
        cfg = f.Config("http://127.0.0.1:9", "t", "agent:jarvis", "jarvis", True)
        feed = f.Feed(config_getter=lambda: cfg, clock=clock, start_thread=False)
        feed._cfg = feed.config()
        calls = []
        feed._post_json = lambda c, path, body: calls.append(path) or None
        for i in range(10):
            feed.register_agent("a%d" % i, None, "a%d" % i, 5.0)
        feed.emit("line", "warn")
        feed.step()
        self.assertEqual(calls, ["/api/agents"], "one timeout per step, not one per queued registration")
        self.assertGreater(feed._backoff_until, clock.t)
        feed.step()
        self.assertEqual(len(calls), 1, "inside the backoff nothing is tried")


class LanDomainTests(unittest.TestCase):
    def test_lan_addresses_and_names_are_not_shown(self):
        for url in ("http://192.168.1.20:8989/", "https://10.0.0.5/", "http://[fe80::1]/", "http://127.0.0.1:3000/",
                    "http://nas.lan/", "http://printer.local/", "http://router.home.arpa/", "http://localhost:8080/"):
            self.assertIsNone(f.domain_of(url), url)
        feed = f.Feed(config_getter=lambda: f.Config(), start_thread=False)
        self.assertEqual(f.phrase_for_tool(feed, "browser_navigate", {"url": "http://192.168.1.20/admin"})[0],
                         "used the browser")
        self.assertEqual(f.phrase_for_tool(feed, "web_extract", {"urls": ["http://nas.lan/"]})[0], "read a web page")

    def test_public_names_still_shown(self):
        self.assertEqual(f.domain_of("https://docs.python.org/3/"), "docs.python.org")
        self.assertEqual(f.domain_of("https://lan.example.com/"), "lan.example.com")


class DotenvTests(unittest.TestCase):
    def read(self, text):
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write(text)
        try:
            return f._read_dotenv(fh.name)
        finally:
            os.unlink(fh.name)

    def test_inline_comment_is_not_part_of_the_value(self):
        env = self.read("LABSKY_URL=http://labsky:8080  # the wall\nLABSKY_EVENT_TOKEN=abc #tok\n"
                        "LABSKY_AGENT='a # b'\nLABSKY_ACTOR=x#y\n")
        self.assertEqual(env, {"LABSKY_URL": "http://labsky:8080", "LABSKY_EVENT_TOKEN": "abc",
                               "LABSKY_AGENT": "a # b", "LABSKY_ACTOR": "x#y"})
        self.assertTrue(f.Config.resolve(env.get).enabled)


class ProfileCallTests(unittest.TestCase):
    def setUp(self):
        self.cfg = f.Config("http://127.0.0.1:9", "t", "agent:jarvis", "jarvis", True)
        self.feed = f.Feed(config_getter=lambda: self.cfg, start_thread=False)
        self.h = f.Handlers(self.feed)

    def texts(self):
        return [ev["text"] for _, ev in self.feed._queue]

    def test_secret_looking_profile_name_is_never_sent(self):
        self.h.on_tool_start(tool_name="terminal", args={"command": "hermes -p ghp_abcdef1234567890 chat -q hi"})
        self.assertEqual(self.texts(), ["ran hermes"])
        self.assertEqual(len(self.feed._agent_ops), 0)

    def test_profile_feed_switch_comes_from_the_cached_config(self):
        self.assertFalse(f.Config.resolve({"LABSKY_URL": "http://l:1", "LABSKY_EVENT_TOKEN": "t",
                                           "LABSKY_PROFILE_FEED": "off"}.get).profile_feed)
        self.assertTrue(f.Config.resolve({"LABSKY_URL": "http://l:1", "LABSKY_EVENT_TOKEN": "t"}.get).profile_feed)
        self.cfg.profile_feed = False
        self.h.on_tool_start(tool_name="terminal", args={"command": "hermes -p homelab chat -q hi"})
        self.assertEqual(self.texts(), ["ran hermes"])


if __name__ == "__main__":
    unittest.main()


class AgentStateTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        cfg = f.Config(url="http://x", token="t", actor="agent:jarvis", source="jarvis", enabled=True)
        self.feed = f.Feed(config_getter=lambda: cfg, clock=self.clock, start_thread=False)
        self.h = f.Handlers(self.feed)

    def ops(self):
        return list(self.feed._state_ops)

    def test_state_goes_to_the_main_agent_and_repeats_are_throttled(self):
        self.assertTrue(self.feed.set_state(None, "working"))
        self.assertFalse(self.feed.set_state(None, "working"))
        self.assertEqual(self.ops(), [{"name": "jarvis", "state": "working"}])
        self.clock.t += f.STATE_REFRESH_S + 1
        self.assertTrue(self.feed.set_state(None, "working"), "an unchanged state is refreshed before the server expires it")

    def test_a_change_is_always_sent_and_bad_states_are_not(self):
        self.feed.set_state(None, "working")
        self.assertTrue(self.feed.set_state(None, "waiting"))
        self.assertFalse(self.feed.set_state(None, "sleeping"))
        self.assertEqual([o["state"] for o in self.ops()], ["working", "waiting"])

    def test_approval_hooks_drive_waiting_then_working(self):
        self.h.pre_approval_request(command="rm -rf /secret", session_key="s")
        self.h.post_approval_response(choice="allow")
        self.assertEqual([o["state"] for o in self.ops()], ["waiting", "working"])
        self.assertNotIn("secret", repr(self.ops()) + repr(list(self.feed._queue)))

    def test_turn_end_goes_idle_and_a_subagent_state_is_its_own(self):
        self.h.pre_llm_call(session_id="main")
        self.h.post_llm_call(session_id="main")
        self.feed.session_agent["c1"] = {"name": "jarvis-sub1", "actor": "agent:jarvis-sub1", "parent": "agent:jarvis", "label": "x"}
        self.h.pre_llm_call(session_id="c1")
        self.assertEqual([(o["name"], o["state"]) for o in self.ops()],
                         [("jarvis", "working"), ("jarvis", "idle"), ("jarvis-sub1", "working")])

    def test_disabled_feed_sends_nothing(self):
        feed = f.Feed(config_getter=lambda: f.Config(), start_thread=False)
        self.assertFalse(feed.set_state(None, "working"))
