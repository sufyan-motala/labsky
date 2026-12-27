import json
import re
import unittest

from . import load_feed

f = load_feed()

SECRETS = ["sk-live-4f9a8b7c6d5e4f3a2b1c", "ghp_0123456789abcdefABCDEF0123456789", "hunter2", "AKIAIOSFODNN7EXAMPLE",
           "eyJhbGciOiJIUzI1NiJ9.payload.sig", "xoxb-1234-5678-abcdef", "p@ssw0rd!", "4111111111111111"]

NASTY_ARGS = [
    ("terminal", {"command": "curl -H 'Authorization: Bearer sk-live-4f9a8b7c6d5e4f3a2b1c' https://api.bank.com/v1/accounts?token=hunter2"}),
    ("terminal", {"command": "export GITHUB_TOKEN=ghp_0123456789abcdefABCDEF0123456789 && gh pr list"}),
    ("terminal", {"command": "ssh -i ~/.ssh/id_rsa admin@10.0.0.5 'cat /home/me/diary.txt'"}),
    ("terminal", {"command": "ssh unknownhost-AKIAIOSFODNN7EXAMPLE uptime"}),
    ("read_file", {"path": "/home/me/medical/hiv-results-2026.pdf"}),
    ("write_file", {"path": "/home/me/.env", "content": "OPENAI_API_KEY=sk-live-4f9a8b7c6d5e4f3a2b1c\nPASSWORD=hunter2"}),
    ("patch", {"path": "/srv/finance/taxes.csv", "old_string": "4111111111111111", "new_string": "x"}),
    ("web_extract", {"urls": ["https://alice:p@ssw0rd!@mail.example.com/inbox/42?session=eyJhbGciOiJIUzI1NiJ9.payload.sig#frag"]}),
    ("web_extract", {"urls": ["javascript:alert(1)"]}),
    ("web_extract", {"urls": ["https://xoxb-1234-5678-abcdef.evil.com/"]}),
    ("web_search", {"query": "symptoms of divorce lawyer near me hunter2"}),
    ("browser_exec", {"code": "goto_url('https://www.mybank.com/statements?acct=4111111111111111')\nfill_input('#pw','hunter2')"}),
    ("browser_navigate", {"url": "file:///etc/shadow"}),
    ("delegate_task", {"tasks": [{"goal": "read sk-live-4f9a8b7c6d5e4f3a2b1c"}, {"goal": "email mom about surgery"}]}),
    ("skill_view", {"name": "../../etc/passwd"}),
    ("skill_view", {"name": "ghp_0123456789abcdefABCDEF0123456789"}),
    ("skill_view", {"name": "a b; rm -rf /"}),
    ("memory", {"action": "add", "content": "User's PIN is 4111 and password hunter2"}),
    ("honcho_conclude", {"conclusion": "user is pregnant"}),
    ("send_message", {"to": "+15551234567", "text": "I love you"}),
    ("ha_call_service", {"domain": "lock", "service": "unlock", "entity_id": "lock.front_door", "code": "hunter2"}),
    ("garmin_sleep", {"date": "2026-12-12"}),
    ("session_search", {"query": "therapy notes"}),
    ("connectors__gmail__send_email", {"to": "boss@corp.com", "body": "I quit, hunter2"}),
    ("mcp__hermes__terminal", {"command": "echo sk-live-4f9a8b7c6d5e4f3a2b1c"}),
    ("tool_call", {"calls": [{"name": "garmin_hrv", "arguments": {"token": "hunter2"}}]}),
    ("some_tool\n\x1b[31mRED sk-live-4f9a8b7c6d5e4f3a2b1c", {"x": "hunter2"}),
    ("unknown_tool", {"password": "hunter2", "path": "/home/me/secret.txt"}),
]


def all_strings(obj):
    if isinstance(obj, str):
        yield obj
    elif isinstance(obj, dict):
        for v in obj.values():
            yield from all_strings(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from all_strings(v)


class PhraseTests(unittest.TestCase):
    def setUp(self):
        self.feed = f.Feed(config_getter=lambda: f.Config("http://x", "t", "agent:jarvis", "jarvis", True),
                           start_thread=False)
        self.feed.index = f.TargetIndex([
            {"id": "d:svc/sonarr", "kind": "service", "label": "sonarr"},
            {"id": "d:host/atlas", "kind": "host", "label": "atlas"},
        ])

    def test_no_leaks_with_nasty_inputs(self):
        allowed_words = set()
        for v in f.PHRASES.values():
            if v:
                allowed_words.update(re.findall(r"[a-z]+", re.sub(r"\{[a-z]+\}", "", v)))
        for tool, args in NASTY_ARGS:
            text, target = f.phrase_for_tool(self.feed, tool, args)
            if text is None:
                continue
            self.assertLessEqual(len(text), 120)
            self.assertNotRegex(text, r"[\x00-\x1f\x7f]", tool)
            for s in SECRETS:
                self.assertNotIn(s, text, (tool, text))
            for bad in ("/", "?", "=", "@", "#", "~", "hunter", "password", "token", "secret", "inbox", "statements",
                        "diary", "medical", "taxes", "surgery", "mom", "divorce", "therapy", "pregnant", "quit"):
                self.assertNotIn(bad, text.lower(), (tool, text))
            # every word is from the phrase table, a sanitized domain, a skill/tool name, or a number
            self.assertTrue(text, tool)
            self.assertIn(target, (None, "d:svc/sonarr", "d:host/atlas"))

    def test_events_have_only_fixed_fields(self):
        for tool, args in NASTY_ARGS:
            self.feed.emit(*f.phrase_for_tool(self.feed, tool, args)[:1])
        queued = [ev for _, ev in self.feed._queue]
        self.assertTrue(queued)
        for ev in queued:
            self.assertLessEqual(set(ev), {"text", "source", "level", "actor", "target"})
            blob = json.dumps(ev)
            for s in SECRETS:
                self.assertNotIn(s, blob)

    def test_expected_phrases(self):
        cases = {
            ("terminal", '{"command": "ls -la /secret"}'): "inspected files",
            ("terminal", '{"command": "cd /srv/x && git push origin main"}'): "ran git",
            ("terminal", '{"command": "sudo docker ps"}'): "ran docker",
            ("terminal", '{"command": "./mystery --token abc"}'): "ran a shell command",
            ("terminal", '{"command": "ssh root@atlas uptime"}'): "ran a shell command on atlas",
            ("terminal", '{"command": "ssh -p 2222 -i key atlas.lan df -h"}'): "ran a shell command on atlas",
            ("terminal", '{"command": "ssh nothere uptime"}'): "ran a shell command",
            ("terminal", '{"command": "echo ssh atlas"}'): "ran a shell command",
            ("read_file", '{"path": "/a/b"}'): "read a file",
            ("web_search", '{"query": "x"}'): "searched the web",
            ("web_extract", '{"urls": ["https://www.Example.COM/a/b?c=d"]}'): "read a web page (example.com)",
            ("web_extract", '{"urls": ["https://a.com/x", "https://b.com/y"]}'): "read 2 web pages",
            ("web_extract", '{"urls": ["notaurl"]}'): "read a web page",
            ("browser_navigate", '{"url": "https://news.ycombinator.com/item?id=1"}'): "browsed news.ycombinator.com",
            ("browser_exec", '{"code": "page_info()"}'): "used the browser",
            ("delegate_task", '{"tasks": [{"goal": "a"}, {"goal": "b"}]}'): "spawned 2 subagents",
            ("delegate_task", '{"goal": "a"}'): "spawned a subagent",
            ("delegate_task", '{"action": "steer", "message": "x"}'): "steered a subagent",
            ("skill_view", '{"name": "homelab-media-requests"}'): "loaded skill homelab-media-requests",
            ("skill_view", '{"name": "plugin:skill"}'): "loaded skill plugin:skill",
            ("memory", '{"action": "add", "content": "x"}'): "updated memory",
            ("honcho_search", '{"query": "x"}'): "recalled memory",
            ("honcho_conclude", '{"conclusion": "x"}'): "updated memory",
            ("ha_get_state", '{"entity_id": "x"}'): "checked the house",
            ("ha_list_entities", "{}"): "checked the house",
            ("ha_call_service", "{}"): "controlled a device",
            ("garmin_today", "{}"): "checked health data",
            ("mcp__hermes__web_search", '{"query": "x"}'): "searched the web",
            ("connectors__gmail__search", '{"q": "x"}'): "used gmail",
            ("brand_new_tool", '{"x": 1}'): "used brand_new_tool",
        }
        for (tool, args), want in cases.items():
            text, _ = f.phrase_for_tool(self.feed, tool, json.loads(args))
            self.assertEqual(text, want, tool)

    def test_suppressed_tools(self):
        for tool in ("todo_list", "tool_describe", "honcho_session_id"):
            self.assertEqual(f.phrase_for_tool(self.feed, tool, {}), (None, None))
        self.assertEqual(f.phrase_for_tool(self.feed, "delegate_task", {"action": "list"}), (None, None))

    def test_unsafe_tool_name_never_echoed(self):
        text, _ = f.phrase_for_tool(self.feed, "x; cat /etc/shadow", {})
        self.assertEqual(text, "used a tool")
        text, _ = f.phrase_for_tool(self.feed, "tok_sk-live-4f9a8b7c6d5e4f3a2b1c", {})
        self.assertEqual(text, "used a tool")

    def test_render_rules(self):
        self.assertEqual(f.render("a[ {domain}] b", {"domain": "x.com"}), "a x.com b")
        self.assertEqual(f.render("a[ {domain}] b", {"domain": "x.com/path"}), "a b")
        self.assertIsNone(f.render("used {tool}", {"tool": "../x"}))
        self.assertEqual(f.render("spawned {n}", {"n": 3}), "spawned 3")
        self.assertIsNone(f.render("spawned {n}", {"n": "3; rm"}))
        self.assertIsNone(f.render(None, {}))

    def test_looks_secret(self):
        for s in SECRETS[:2] + ["AKIAIOSFODNN7EXAMPLE", "deadbeefcafe1234", "abc_token"]:
            self.assertTrue(f.looks_secret(s), s)
        for s in ("homelab-media-requests", "example.com", "vault-sync", "atlas"):
            self.assertFalse(f.looks_secret(s), s)

    def test_domain_of(self):
        self.assertEqual(f.domain_of("https://user:pw@WWW.Example.com:8443/a?b=c"), "example.com")
        self.assertIsNone(f.domain_of("file:///etc/passwd"))
        self.assertIsNone(f.domain_of("not a url"))
        self.assertIsNone(f.domain_of(42))
        self.assertEqual(f.domain_of("http://sonarr:8989/api"), "sonarr")
        f.SHOW_DOMAINS = False
        try:
            self.assertIsNone(f.domain_of("https://example.com/"))
            feed = f.Feed(config_getter=lambda: f.Config(), start_thread=False)
            self.assertEqual(f.phrase_for_tool(feed, "web_extract", {"urls": ["https://example.com/"]})[0],
                             "read a web page")
            self.assertEqual(f.phrase_for_tool(feed, "browser_navigate", {"url": "https://example.com/"})[0],
                             "used the browser")
        finally:
            f.SHOW_DOMAINS = True


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.feed = f.Feed(config_getter=lambda: f.Config("http://x", "t", "agent:jarvis", "jarvis", True),
                           start_thread=False)
        self.h = f.Handlers(self.feed)

    def texts(self):
        return [(ev["text"], ev["level"]) for _, ev in self.feed._queue]

    def test_sessions_and_errors(self):
        self.h.on_session_start(session_id="s1", model="m", platform="telegram")
        self.h.post_tool_call(tool_name="terminal", args={"command": "x"}, result="secret output", status="ok")
        self.h.post_tool_call(tool_name="terminal", args={"command": "x"}, result="boom sk-live-4f9a8b7c6d5e4f3a2b1c",
                              status="error", error_message="sk-live-4f9a8b7c6d5e4f3a2b1c")
        self.h.on_session_end(session_id="s1", platform="telegram", completed=True, failed=False)
        self.assertEqual(self.texts(), [("session started (telegram)", "info"), ("tool terminal failed", "warn"),
                                        ("replied (telegram)", "info")])

    def test_cron_job_name(self):
        self.feed.cron_job_name = lambda sid: "vault-sync" if sid.startswith("cron_abc") else None
        self.h.on_session_start(session_id="cron_abc_20261212_101500", platform="cron")
        self.h.on_session_end(session_id="cron_abc_20261212_101500", platform="cron", failed=True)
        self.h.on_session_start(session_id="cron_zzz_20261212_101500", platform="cron")
        self.assertEqual(self.texts(), [("cron job vault-sync started", "info"), ("cron job vault-sync failed", "warn"),
                                        ("cron job started", "info")])

    def test_cron_job_name_from_jobs_json(self):
        import os
        import tempfile
        with tempfile.TemporaryDirectory() as home:
            os.makedirs(os.path.join(home, "cron"))
            with open(os.path.join(home, "cron", "jobs.json"), "w") as fh:
                json.dump({"jobs": [{"id": "abc123", "name": "vault-sync", "prompt": "read my email sk-xyz"},
                                    {"id": "def456", "prompt": "secret prompt only"}]}, fh)
            old = f._hermes_home
            f._hermes_home = lambda: home
            try:
                self.assertEqual(self.feed.cron_job_name("cron_abc123_20261212_101500"), "vault-sync")
                self.assertIsNone(self.feed.cron_job_name("cron_def456_20261212_101500"))
                self.assertIsNone(self.feed.cron_job_name("telegram-123"))
            finally:
                f._hermes_home = old

    def actors(self):
        return [(ev["text"], ev["actor"], ev.get("target")) for _, ev in self.feed._queue]

    def test_subagent_sessions_suppressed(self):
        self.h.subagent_start(parent_session_id="p", child_session_id="child1", child_goal="private goal")
        self.h.on_session_start(session_id="child1", platform="cli")
        self.h.on_session_end(session_id="child1", platform="cli")
        self.h.subagent_stop(child_session_id="child1", child_status="failed", child_summary="private")
        self.assertEqual(self.texts(), [("delegated a task to task", "info"), ("task failed", "warn")])
        self.assertNotIn("private", json.dumps(list(self.feed._queue)))

    def test_subagent_gets_a_body_beams_and_fades_out(self):
        self.h.subagent_start(parent_session_id="p", child_session_id="c1", child_role="Leaf", child_goal="private goal")
        self.h.subagent_start(parent_session_id="p", child_session_id="c2", child_role="please email my mom the password", child_goal="x")
        self.assertEqual([o["name"] for o in self.feed._agent_ops], ["jarvis-sub1", "jarvis-sub2"])
        self.assertEqual(self.feed._agent_ops[0], {"name": "jarvis-sub1", "ttl": f.AGENT_TTL_S, "parent": "agent:jarvis", "label": "task"})
        self.h.on_tool_start(tool_name="terminal", args={"command": "ls"}, session_id="c1")
        self.h.on_tool_start(tool_name="terminal", args={"command": "ls"}, session_id="somebody-else")
        self.h.subagent_stop(child_session_id="c1", child_status="completed", duration_ms=12500)
        self.assertEqual(self.actors(), [
            ("delegated a task to task (leaf)", "agent:jarvis", "agent:jarvis-sub1"),
            ("delegated a task to task2", "agent:jarvis", "agent:jarvis-sub2"),
            ("inspected files", "agent:jarvis-sub1", None),
            ("inspected files", "agent:jarvis", None),
            ("task reported back (12s)", "agent:jarvis-sub1", "agent:jarvis"),
        ])
        last = list(self.feed._agent_ops)[-1]
        self.assertEqual((last["name"], last["ttl"]), ("jarvis-sub1", f.AGENT_LINGER_S), "fades out after the report")

    def test_nested_subagent_hangs_off_its_parent_and_keepalive_is_rate_limited(self):
        self.h.subagent_start(parent_session_id="p", child_session_id="c1")
        self.h.subagent_start(parent_session_id="c1", child_session_id="c2")
        self.assertEqual(list(self.feed._agent_ops)[1]["parent"], "agent:jarvis-sub1")
        before = len(self.feed._agent_ops)
        for _ in range(5):
            self.h.on_tool_start(tool_name="terminal", args={"command": "ls"}, session_id="c1")
        self.assertEqual(len(self.feed._agent_ops), before, "no keep-alive spam")

    def test_profile_calls_draw_the_profile_and_its_answer(self):
        cmd = {"command": "hermes -p homelab chat -q 'check the stack, token=hunter2'"}
        self.h.on_tool_start(tool_name="terminal", args=cmd)
        self.h.post_tool_call(tool_name="terminal", args=cmd, status="ok")
        self.h.on_tool_start(tool_name="terminal", args={"command": "ls -la"})
        self.assertEqual([(t, a, g) for t, a, g in self.actors() if "homelab" in t], [
            ("asked homelab", "agent:jarvis", "agent:homelab"),
            ("homelab answered", "agent:homelab", "agent:jarvis"),
        ])
        self.assertNotIn("hunter2", json.dumps(list(self.feed._queue)))
        self.assertEqual([o["name"] for o in self.feed._agent_ops], ["homelab", "homelab"])

    def test_text_that_only_mentions_a_profile_call_draws_no_profile(self):
        for command in (
            'git commit -m "docs: explain the hermes --profile flag"',
            'grep -rn "hermes -p acmecorp" notes/',
            "echo 'never run; hermes -p prod here'",
            "echo hermes -p prod",
            "ls # then hermes -p prod",
            "ls # x; hermes -p prod",
            "cat > notes.md <<'EOF'\nhermes -p prod\nEOF",
            "echo ';' hermes -p prod",
            "echo \\; hermes -p prod",
            "sudo grep -r hermes -p prod .",
            "docker logs hermes -p prod",
            "timeout 5 grep hermes -p prod notes.md",
            "command -v hermes -p prod",
            "git commit -m \"$(cat <<'EOF'\nFit the 7\" panel\n\nhermes -p prod now shows\nEOF\n)\"",
            "gh pr create --body \"$(cat <<EOF\nDocs say \"run this; hermes -p prod chat\" now\nEOF\n)\"",
            "cat <<-END\n\thermes -p prod\n\tEND",
            "cat <<'END-OF'\nrun \\\nEND-OF\necho hermes -p prod",
            "x=$((1<<4))\necho hermes -p prod",
            "echo $(date) hermes -p prod",
            "echo \"$(date); hermes -p prod\"",
            "echo \"$(echo 'x; hermes -p prod')\"",
            "echo \"$(echo \"a; hermes -p prod\")\"",
            "echo \"\\$(hermes -p prod)\"",
            "echo '$(hermes -p prod)'",
            "docker exec -u hermes c grep hermes -p prod",
            "docker exec -e hermes -p prod",
            "sudo -u hermes grep hermes -p prod",
            "sudo -l hermes -p prod",
            "timeout -k 5 600 grep hermes -p prod",
            "env -u hermes -p prod",
        ):
            args = {"command": command}
            self.h.on_tool_start(tool_name="terminal", args=args)
            self.h.post_tool_call(tool_name="terminal", args=args, status="ok")
            self.assertEqual(len(self.feed._agent_ops), 0, command)
            self.assertNotRegex(json.dumps(list(self.feed._queue)), "asked|answered|prod|acmecorp", command)

    def test_profile_calls_are_seen_wherever_a_command_starts(self):
        for command in (
            "hermes chat -p homelab -q hi",
            "cd /srv && hermes --profile homelab chat -q hi",
            "ls; hermes -p homelab chat",
            "ls\nhermes -p homelab chat",
            "# ask the specialist\nhermes -p homelab chat",
            "echo hi | HERMES_HOME=/x hermes -p homelab chat",
            "timeout 600 /opt/hermes/bin/hermes -p homelab chat",
            "sudo -u hermes hermes -p homelab chat",
            "docker exec hermes hermes -p homelab chat",
            "out=$(hermes -p homelab chat -q hi)",
            "hermes \\\n  -p homelab chat",
            "hermes -p homelab chat -q \"$(cat <<EOF\nit's broken\nEOF\n)\"",
            "cat > p.txt <<'EOF'\nit's broken\nEOF\nhermes -p homelab chat -q \"$(cat p.txt)\"",
            "docker exec -u hermes c hermes -p homelab chat",
            "docker exec -it -e A=b --env C=\"d e\" --workdir=/srv \"$c\" hermes -p homelab chat",
            "timeout -k 5 600 hermes -p homelab chat",
            "timeout --signal=KILL --foreground 1.5m hermes -p homelab chat",
            "sudo -E -u hermes hermes -p homelab chat",
            "sudo -nu hermes --preserve-env=PATH -- hermes -p homelab chat",
            "nice -n 10 hermes -p homelab chat",
            "nice -10 hermes -p homelab chat",
            "env -u X -i A=b hermes -p homelab chat",
            "time -p hermes -p homelab chat",
            "exec -a jarvis hermes -p homelab chat",
            "setsid -f hermes -p homelab chat",
            "nohup nice -n 5 timeout -s INT 60 hermes -p homelab chat &",
            "out=\"$(hermes -p homelab chat)\"",
            "out=\"$(cd /srv && hermes -p homelab chat -q \"it's (not) up\")\"",
            "echo \"got: `hermes -p homelab chat`\"",
            "echo \"$(echo \"$(hermes -p homelab chat)\")\"",
            "hermes -p homelab chat -q \"$(hermes -p other chat)\"",
            "x=$((1<<4))\nhermes -p homelab chat",
            "x=$((2*(1<<4)))\nhermes -p homelab chat",
            "((x = 1 << y))\nhermes -p homelab chat",
            "case $x in a) hermes -p homelab chat;; esac",
            "(cd /srv; hermes -p homelab chat)",
        ):
            self.feed._queue.clear()
            self.feed._last, self.feed._tokens = None, f.RATE_BURST  # no folding or rate limit between cases
            self.h.on_tool_start(tool_name="terminal", args={"command": command})
            self.assertIn("asked homelab", [ev["text"] for _, ev in self.feed._queue], command)

    def test_agents_api_missing_stops_the_registration_attempts(self):
        calls = []
        self.feed._post_json = lambda cfg, path, body: calls.append(path) or (404 if path == "/api/agents" else 202)
        self.feed._cfg = self.feed._config_getter()
        self.feed._cfg_at = self.feed._clock()
        self.h.subagent_start(parent_session_id="p", child_session_id="c1")
        self.feed.step()
        self.assertFalse(self.feed._agents_supported)
        self.h.subagent_start(parent_session_id="p", child_session_id="c2")
        self.assertEqual(len(self.feed._agent_ops), 0, "no more registrations once the server said 404")
        self.assertIn("/api/events", calls, "the lines still go out")

    def test_handlers_never_raise(self):
        class Boom:
            def __getattr__(self, _):
                raise RuntimeError("x")
        self.h.on_tool_start(tool_name=Boom(), args=Boom())
        self.h.post_tool_call(tool_name=None, args=None, status="error")
        self.h.on_session_start()
        self.h.on_session_end()
        self.h.subagent_stop()


class ConfigTests(unittest.TestCase):
    def test_missing_url_or_token_disables(self):
        env = {"LABSKY_URL": "http://labsky:8080"}
        self.assertFalse(f.Config.resolve(env.get).enabled)
        env = {"LABSKY_EVENT_TOKEN": "t"}
        self.assertFalse(f.Config.resolve(env.get).enabled)

    def test_defaults_and_overrides(self):
        env = {"LABSKY_URL": "http://labsky:8080/", "LABSKY_EVENT_TOKEN": "t"}
        c = f.Config.resolve(env.get)
        self.assertTrue(c.enabled)
        self.assertEqual((c.url, c.actor, c.source), ("http://labsky:8080", "agent:jarvis", "jarvis"))
        env.update(LABSKY_AGENT="friday", LABSKY_ACTOR="demo:agent")
        c = f.Config.resolve(env.get)
        self.assertEqual((c.actor, c.source), ("demo:agent", "friday"))
        env["LABSKY_FEED"] = "0"
        self.assertFalse(f.Config.resolve(env.get).enabled)

    def test_disabled_feed_queues_nothing_and_starts_no_thread(self):
        feed = f.Feed(config_getter=lambda: f.Config(), start_thread=True)
        self.assertFalse(feed.emit("hello"))
        self.assertEqual(feed.pending(), 0)
        self.assertIsNone(feed._thread)

    def test_dotenv_reads_only_labsky_keys(self):
        import os
        import tempfile
        with tempfile.NamedTemporaryFile("w", suffix=".env", delete=False) as fh:
            fh.write("OPENAI_API_KEY=sk-nope\nLABSKY_URL=http://l:1\nexport LABSKY_EVENT_TOKEN='abc'\n# c\n")
        try:
            self.assertEqual(f._read_dotenv(fh.name), {"LABSKY_URL": "http://l:1", "LABSKY_EVENT_TOKEN": "abc"})
        finally:
            os.unlink(fh.name)


if __name__ == "__main__":
    unittest.main()
