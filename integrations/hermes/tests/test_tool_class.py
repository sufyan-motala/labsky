import unittest

from . import load_feed

f = load_feed()


class ToolClassTests(unittest.TestCase):
    def test_classes_come_from_the_tool_name(self):
        c = f.tool_class
        self.assertEqual(c("read_file"), "read")
        self.assertEqual(c("patch"), "write")
        self.assertEqual(c("web_search"), "net")
        self.assertEqual(c("browser_exec"), "net")
        self.assertEqual(c("delegate_task"), "agent")
        self.assertEqual(c("mcp__hermes__terminal", {"command": "ls /"}), "read")
        self.assertEqual(c("something_new"), "other")

    def test_terminal_uses_only_the_first_word_class(self):
        self.assertEqual(f.tool_class("terminal", {"command": "curl https://x.test"}), "net")
        self.assertEqual(f.tool_class("terminal", {"command": "git push"}), "shell")
        self.assertEqual(f.tool_class("terminal", {"command": "cat /etc/hosts"}), "read")

    def test_never_raises(self):
        self.assertEqual(f.tool_class(None, 5), "other")
        self.assertEqual(f.tool_class("terminal", {"command": 3}), "shell")


if __name__ == "__main__":
    unittest.main()
