import unittest

from . import load_feed

f = load_feed()

ENTITIES = [
    {"id": "core", "kind": "core", "label": "gateway"},
    {"id": "agent:jarvis", "kind": "agent", "label": "jarvis"},
    {"id": "h:atlas", "kind": "host", "label": "atlas", "keys": ["host:atlas", "ip:10.0.0.5"]},
    {"id": "h:nimbus", "kind": "host", "label": "nimbus"},
    {"id": "s:media", "kind": "stack", "label": "media"},            # generic word: never a target
    {"id": "s:arr", "kind": "stack", "label": "arr-stack"},
    {"id": "svc:sonarr", "kind": "service", "label": "sonarr", "keys": ["svc:sonarr"]},
    {"id": "svc:sonarr-4k", "kind": "service", "label": "sonarr-4k"},
    {"id": "svc:plex", "kind": "service", "label": "Plex"},
    {"id": "svc:db", "kind": "service", "label": "db"},              # too short
    {"id": "svc:app", "kind": "service", "label": "whatever", "keys": ["app:immich"]},
    {"id": "dev:ap", "kind": "device", "label": "ap-upstairs"},      # not a target kind
    "garbage", {"kind": "service"}, {"id": 5, "kind": "service", "label": "x"},
]


class TargetTests(unittest.TestCase):
    def setUp(self):
        self.idx = f.TargetIndex(ENTITIES, actor="agent:jarvis")

    def m(self, *texts):
        return self.idx.match(list(texts))

    def test_whole_word(self):
        self.assertEqual(self.m("docker restart sonarr"), "svc:sonarr")
        self.assertEqual(self.m("/mnt/user/appdata/sonarr/config.xml"), "svc:sonarr")
        self.assertIsNone(self.m("sonarrific"))
        self.assertIsNone(self.m("presonarr"))
        self.assertEqual(self.m("restart PLEX now"), "svc:plex")

    def test_most_specific_wins(self):
        self.assertEqual(self.m("ssh atlas docker logs sonarr"), "svc:sonarr")
        self.assertEqual(self.m("on atlas, the arr-stack"), "s:arr")
        self.assertEqual(self.m("uptime on atlas"), "h:atlas")
        self.assertEqual(self.m("check sonarr-4k"), "svc:sonarr-4k")  # longer term beats its prefix

    def test_skips_generic_short_and_non_target_kinds(self):
        self.assertIsNone(self.m("the media stack db on ap-upstairs via gateway"))
        self.assertIsNone(self.m("jarvis"))

    def test_keys_are_terms(self):
        self.assertEqual(self.m("open immich"), "svc:app")

    def test_hosts(self):
        self.assertEqual(self.idx.host("atlas"), ("h:atlas", "atlas"))
        self.assertEqual(self.idx.host("ATLAS.lan"), ("h:atlas", "atlas"))
        self.assertIsNone(self.idx.host("sonarr"))

    def test_empty_index(self):
        self.assertIsNone(f.TargetIndex([]).match(["sonarr"]))
        self.assertIsNone(f.TargetIndex(None).match(["sonarr"]))

    def test_only_allowlisted_tools_are_scanned(self):
        feed = f.Feed(config_getter=lambda: f.Config("http://x", "t", "agent:jarvis", "jarvis", True),
                      start_thread=False)
        feed.index = self.idx
        self.assertEqual(f.phrase_for_tool(feed, "terminal", {"command": "docker restart sonarr"})[1], "svc:sonarr")
        self.assertEqual(f.phrase_for_tool(feed, "write_file", {"path": "/x", "content": "plex"})[1], "svc:plex")
        self.assertEqual(f.phrase_for_tool(feed, "browser_exec", {"code": "goto_url('http://sonarr:8989')"})[1],
                         "svc:sonarr")
        self.assertIsNone(f.phrase_for_tool(feed, "memory", {"action": "add", "content": "loves plex"})[1])
        self.assertIsNone(f.phrase_for_tool(feed, "send_message", {"text": "watch plex tonight?"})[1])
        self.assertIsNone(f.phrase_for_tool(feed, "web_search", {"query": "sonarr setup"})[1])

    def test_scan_is_bounded(self):
        big = "x" * (f.SCAN_MAX_CHARS + 10) + " sonarr"
        self.assertIsNone(self.idx.match(f._strings({"a": big})))


if __name__ == "__main__":
    unittest.main()


class SubagentNameTests(unittest.TestCase):
    def setUp(self):
        self.idx = f.TargetIndex([
            {"id": "docker:orion/transactions", "kind": "service", "label": "transactions", "keys": []},
            {"id": "docker:orion/labsky", "kind": "service", "label": "labsky", "keys": []},
        ])

    def name(self, goal, role=None, taken=(), n=7):
        return f.subagent_name(goal, role, self.idx, set(taken), n)

    def test_named_after_the_entity_in_the_goal(self):
        self.assertEqual(self.name("Audit the labsky repo for bugs"), "labsky")

    def test_long_label_is_shortened_to_fit_never_longer_than_the_cap(self):
        self.assertEqual(self.name("fix transactions sync"), "transaction")
        self.assertLessEqual(len(f.short_name("a-very-long-service-name")), f.NAME_MAX)
        self.assertEqual(f.short_name("home-assistant"), "home")
        self.assertEqual(f.short_name("Plex"), "plex")

    def test_work_word_then_role_then_number(self):
        self.assertEqual(self.name("Research GPU prices"), "research")
        self.assertEqual(self.name("do something odd", role="coder"), "coder")
        self.assertEqual(self.name("do something odd", role="leaf"), "task")
        self.assertEqual(self.name(None), "task")
        self.assertEqual(self.name(12345), "task")

    def test_live_duplicates_get_a_number(self):
        self.assertEqual(self.name("audit labsky", taken={"labsky"}), "labsky2")
        self.assertEqual(self.name("audit labsky", taken={"labsky", "labsky2"}), "labsky3")

    def test_nothing_but_a_label_or_word_leaves(self):
        out = self.name("deploy my password hunter2 to labsky")
        self.assertEqual(out, "labsky")
        self.assertNotIn("hunter2", self.name("zzz hunter2 secret", role="please email my mom the password"))

    def test_explicit_name_tag_wins(self):
        self.assertEqual(self.name("[name: prom-audit] check labsky targets"), "prom-audit")
        self.assertEqual(self.name("  [Name:ssd] fix transactions"), "ssd")

    def test_bad_tags_fall_through(self):
        self.assertEqual(self.name("[name: way-too-long-name] audit labsky"), "labsky")
        self.assertEqual(self.name("[name: sk-abcdef1234567890] hello"), "task")
        self.assertEqual(self.name("[name: ghp_x] hello"), "task")
        self.assertEqual(self.name("hello [name: late]"), "task")

    def test_work_word_anywhere_in_first_sentence(self):
        self.assertEqual(self.name("Please carefully inspect the disks. Then reboot."), "inspect")
        self.assertEqual(self.name("You are a reviewer. Later: audit things"), "task")

    def test_child_of_named_parent_is_named_after_it(self):
        self.assertEqual(self.idx and f.subagent_name("hmm", "leaf", self.idx, set(), 3, "labsky"), "labsky-w")
        self.assertEqual(f.subagent_name("hmm", "leaf", self.idx, {"labsky-w"}, 3, "labsky"), "labsky-w2")
        self.assertLessEqual(len(f.subagent_name("hmm", "leaf", self.idx, set(), 3, "transaction")), f.NAME_MAX)


class VaultTargetTests(unittest.TestCase):
    ENTS = ENTITIES + [
        {"id": "vault:root", "kind": "host", "label": "vault", "source": "vault"},
        {"id": "vault:dir:Knowledge", "kind": "stack", "label": "Knowledge", "source": "vault"},
        {"id": "vault:note:Knowledge/Sonarr.md", "kind": "service", "label": "Sonarr", "source": "vault"},
        {"id": "vault:note:Knowledge/Claude-Code/_Index.md", "kind": "service", "label": "_Index", "source": "vault"},
    ]

    def setUp(self):
        self.idx = f.TargetIndex(self.ENTS, actor="agent:jarvis")

    def x(self, tool, **args):
        return f.extract(tool, args, self.idx)[2]

    def test_file_tools_aim_at_the_note(self):
        self.assertEqual(self.x("read_file", path="/opt/data/vault/Knowledge/Sonarr.md"), "vault:note:Knowledge/Sonarr.md")
        self.assertEqual(self.x("patch", path="/opt/data/vault/Knowledge/Claude-Code/_Index.md"), "vault:note:Knowledge/Claude-Code/_Index.md")
        self.assertEqual(self.x("search_files", path="/opt/data/vault/Knowledge"), "vault:dir:Knowledge")

    def test_unknown_excluded_or_escaping_paths_get_no_beam(self):
        self.assertIsNone(self.x("read_file", path="/opt/data/vault/Private/Messages/Bob.md"))
        self.assertIsNone(self.x("read_file", path="/opt/data/vault/Knowledge/../Private/x.md"))
        self.assertIsNone(self.x("read_file", path="/opt/data/work/Sonarr.md"))

    def test_notes_are_not_text_match_terms(self):
        # the Sonarr NOTE must not steal beams from the sonarr container
        self.assertEqual(self.idx.match(["restart sonarr"]), "svc:sonarr")
        self.assertIsNone(f.TargetIndex(self.ENTS).match(["Index vault Knowledge"]))

    def test_note_beam_is_not_overridden_by_words_in_the_text(self):
        feed = f.Feed(config_getter=lambda: f.Config())
        feed.index = self.idx
        _, t = f.phrase_for_tool(feed, "write_file", {"path": "/opt/data/vault/Knowledge/Sonarr.md", "content": "restart plex"})
        self.assertEqual(t, "vault:note:Knowledge/Sonarr.md")

    def test_terminal_commands_naming_a_note_aim_at_it(self):
        self.assertEqual(self.x("terminal", command="cat /opt/data/vault/Knowledge/Sonarr.md | head -5"), "vault:note:Knowledge/Sonarr.md")
        self.assertEqual(self.x("terminal", command="sed -i s/a/b/ /opt/data/vault/Knowledge/Claude-Code/_Index.md"), "vault:note:Knowledge/Claude-Code/_Index.md")
        self.assertIsNone(self.x("terminal", command="cat /opt/data/vault/Private/Messages/Bob.md"))
        self.assertIsNone(self.x("terminal", command="ls /opt/data/vault/Knowledge"))
