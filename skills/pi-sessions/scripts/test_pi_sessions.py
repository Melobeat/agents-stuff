#!/usr/bin/env python3
"""Self-test for pi_sessions.py against synthetic sessions. Run: python3 test_pi_sessions.py"""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pi_sessions.py")
NOW = time.time()


def iso(offset):
    return datetime.fromtimestamp(NOW + offset, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def message(mid, parent, role, content, offset, **extra):
    payload = {"role": role, "content": content, "timestamp": int((NOW + offset) * 1000), **extra}
    return {"type": "message", "id": mid, "parentId": parent, "timestamp": iso(offset), "message": payload}


def write_session(root, folder, filename, entries):
    path = os.path.join(root, folder, filename)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        for entry in entries:
            handle.write(json.dumps(entry) + "\n")


def build_fixtures(root):
    project = os.path.join(root, "proj")
    other = os.path.join(root, "other")
    write_session(
        root,
        "--proj--",
        "2026-01-01T00-00-00-000Z_aaaaaaaa-1111-4111-8111-111111111111.jsonl",
        [
            {"type": "session", "version": 3, "id": "aaaaaaaa-1111-4111-8111-111111111111", "timestamp": iso(-3600), "cwd": project},
            {"type": "model_change", "id": "c0", "parentId": None, "timestamp": iso(-3600), "provider": "p", "modelId": "m"},
            message("u1", "c0", "user", "fix auth cache bug please", -3540),
            message(
                "a1",
                "u1",
                "assistant",
                [
                    {"type": "text", "text": "I found it in tokens.py"},
                    {"type": "toolCall", "id": "call_1", "name": "bash", "arguments": {"command": "rg auth"}},
                ],
                -3500,
            ),
            message("t1", "a1", "toolResult", [{"type": "text", "text": "tokens.py:42 auth_cache"}], -3490, toolCallId="call_1", toolName="bash", isError=False),
            message("u2", "a1", "user", "wrong direction: try appstate", -3000),
            message("a2", "t1", "assistant", [{"type": "text", "text": "approach B works"}], -2900),
            {"type": "label", "id": "l1", "parentId": "a2", "timestamp": iso(-2800), "targetId": "u1", "label": "start"},
            {"type": "session_info", "id": "s1", "parentId": "l1", "timestamp": iso(-2700), "name": "Refactor auth"},
            {"type": "compaction", "id": "cp1", "parentId": "s1", "timestamp": iso(-2600), "summary": "summarized earlier auth work", "firstKeptEntryId": "u1", "tokensBefore": 100},
        ],
    )
    write_session(
        root,
        "--legacy--",
        "2025-01-01T00-00-00-000Z_cccccccc-3333-4333-8333-333333333333.jsonl",
        [
            {"type": "session", "version": 1, "id": "cccccccc-3333-4333-8333-333333333333", "timestamp": iso(-864000), "cwd": project},
            {"type": "message", "timestamp": iso(-864000), "message": {"role": "user", "content": "legacy linear question", "timestamp": int((NOW - 864000) * 1000)}},
            {"type": "message", "timestamp": iso(-863900), "message": {"role": "assistant", "content": [{"type": "text", "text": "legacy linear answer"}], "timestamp": int((NOW - 863900) * 1000)}},
        ],
    )
    write_session(
        root,
        "--other--",
        "2025-12-20T00-00-00-000Z_bbbbbbbb-2222-4222-8222-222222222222.jsonl",
        [
            {"type": "session", "version": 3, "id": "bbbbbbbb-2222-4222-8222-222222222222", "timestamp": iso(-864000), "cwd": other},
            message("u9", None, "user", "unrelated ponytail levels", -864000),
            message("a9", "u9", "assistant", [{"type": "text", "text": "lite full ultra"}], -863900),
        ],
    )


class SessionSearchTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = cls.tmp.name
        build_fixtures(cls.root)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, SCRIPT, "--root", self.root, *args],
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_list_names_and_counts(self):
        result = self.run_cli("list")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("3 sessions", result.stdout)
        self.assertIn("Refactor auth", result.stdout)
        self.assertIn("id=aaaaaaaa-1111", result.stdout)

    def test_search_groups_by_session(self):
        result = self.run_cli("search", "auth cache")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("1/3 sessions", result.stdout)
        self.assertIn("tokens.py:42", result.stdout)
        self.assertNotIn("ponytail", result.stdout)

    def test_active_branch_excludes_abandoned_and_all_includes_it(self):
        self.assertIn("no matches", self.run_cli("search", "wrong direction").stdout)
        included = self.run_cli("search", "wrong direction", "--all")
        self.assertIn("1/3 sessions", included.stdout)
        self.assertIn("m4", included.stdout)

    def test_role_filter(self):
        user_only = self.run_cli("search", "auth cache", "--role", "user")
        self.assertIn("1/3 sessions", user_only.stdout)
        assistant_only = self.run_cli("search", "auth cache", "--role", "assistant")
        self.assertIn("no matches", assistant_only.stdout)

    def test_compaction_summary_is_searchable(self):
        result = self.run_cli("search", "summarized earlier")
        self.assertIn("summary", result.stdout)
        self.assertIn("1/3 sessions", result.stdout)

    def test_scope_filters(self):
        assert self.run_cli("list", "--since", "5d").stdout.count("id=") == 1
        project = self.run_cli("search", "levels", "--project", "other")
        self.assertIn("1/3 sessions", project.stdout)
        self.assertIn("bbbbbbbb", project.stdout)

    def test_show_outline_label_and_name(self):
        result = self.run_cli("show", "aaaaaaaa")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("session aaaaaaaa-1111-4111-8111-111111111111", result.stdout)
        self.assertIn("Refactor auth", result.stdout)
        self.assertIn("resume: pi --session", result.stdout)
        self.assertIn("[start]", result.stdout)

    def test_show_reads_range_and_hides_tools(self):
        plain = self.run_cli("show", "aaaaaaaa", "--msgs", "1")
        self.assertIn("fix auth cache bug please", plain.stdout)
        hidden = self.run_cli("show", "aaaaaaaa", "--msgs", "3")
        self.assertIn("add --tools", hidden.stdout)
        shown = self.run_cli("show", "aaaaaaaa", "--msgs", "3", "--tools")
        self.assertIn("tokens.py:42 auth_cache", shown.stdout)

    def test_show_all_reads_abandoned_branch(self):
        result = self.run_cli("show", "aaaaaaaa", "--all")
        self.assertIn("wrong direction", result.stdout)
        self.assertIn("scope=all branches", result.stdout)

    def test_legacy_linear_session_keeps_history(self):
        result = self.run_cli("search", "legacy linear question")
        self.assertIn("cccccccc-3333", result.stdout)
        shown = self.run_cli("show", "cccccccc", "--msgs", "1")
        self.assertIn("legacy linear question", shown.stdout)

    def test_bad_refs(self):
        self.assertEqual(self.run_cli("show", "ffffffff").returncode, 1)
        self.assertEqual(self.run_cli("show", "aaaaaaaa", "--msgs", "99").returncode, 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
