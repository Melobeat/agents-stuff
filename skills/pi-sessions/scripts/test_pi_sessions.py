#!/usr/bin/env python3
"""Self-test for pi_sessions.py against synthetic sessions. Run: python3 test_pi_sessions.py"""

import json
import os
import re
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
            {
                "type": "session",
                "version": 3,
                "id": "aaaaaaaa-1111-4111-8111-111111111111",
                "timestamp": iso(-3600),
                "cwd": project,
                "parentSession": "/tmp/parent/session.jsonl",
            },
            {"type": "model_change", "id": "c0", "parentId": None, "timestamp": iso(-3600), "provider": "p", "modelId": "m"},
            message("u1", "c0", "user", "fix auth cache bug please", -3540),
            message(
                "a1",
                "u1",
                "assistant",
                [
                    {"type": "thinking", "thinking": "thinking marker pangolin_55"},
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
            message(
                "be1",
                "cp1",
                "bashExecution",
                "",
                -2500,
                command="echo bashuniqcmd_6c1",
                output="bashuniqout_6c1",
                exitCode=0,
                cancelled=False,
                truncated=False,
            ),
            message("cm1", "be1", "custom", "custom marker zebraquokka_42", -2400, customType="ext", display=True),
            message("uk1", "cm1", "mysteryRole", "unknown marker narwhal_77", -2300),
            message(
                "esc1",
                "uk1",
                "user",
                "ansi \x1b[31mred_token_88\x1b[0m osc \x1b]0;title\x07 st \x1b]2;t2\x1b\\ bell \x01\nline2\tend",
                -2200,
            ),
            {
                "type": "custom_message",
                "id": "hm1",
                "parentId": "esc1",
                "timestamp": iso(-2100),
                "customType": "ext",
                "content": "hidden extension secret_ibis_91",
                "display": False,
            },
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
        return self.run_cli_at(self.root, *args)

    def run_cli_at(self, root, *args, env=None):
        return subprocess.run(
            [sys.executable, SCRIPT, "--root", root, *args],
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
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

    def test_show_handles_all_message_roles(self):
        result = self.run_cli("show", "aaaaaaaa")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("None", result.stdout)
        for marker in (
            "bashuniqcmd_6c1",
            "bashuniqout_6c1",
            "zebraquokka_42",
            "narwhal_77",
            "red_token_88",
            "secret_ibis_91",
        ):
            self.assertIn(marker, result.stdout)
        shown = self.run_cli("show", "aaaaaaaa", "--msgs", "6-10")
        self.assertEqual(shown.returncode, 0, shown.stderr)
        self.assertIn("--- m6 user", shown.stdout)
        self.assertIn("!echo bashuniqcmd_6c1", shown.stdout)
        self.assertIn("bashuniqout_6c1", shown.stdout)
        self.assertIn("custom marker zebraquokka_42", shown.stdout)
        self.assertIn("unknown marker narwhal_77", shown.stdout)
        self.assertIn("line2\tend", shown.stdout)
        self.assertIn("hidden extension secret_ibis_91", shown.stdout)
        self.assertNotIn("\x1b", shown.stdout)

    def test_search_finds_new_roles_and_hidden_messages(self):
        bash = self.run_cli("search", "bashuniqcmd_6c1", "--role", "user")
        self.assertIn("1/3 sessions", bash.stdout)
        self.assertRegex(bash.stdout, r"m6\s+user")
        custom = self.run_cli("search", "zebraquokka_42", "--role", "custom")
        self.assertIn("1/3 sessions", custom.stdout)
        self.assertIn("zebraquokka_42", custom.stdout)
        unknown = self.run_cli("search", "narwhal_77")
        self.assertIn("1/3 sessions", unknown.stdout)
        self.assertIn("narwhal_77", unknown.stdout)
        hidden = self.run_cli("search", "secret_ibis_91")
        self.assertIn("1/3 sessions", hidden.stdout)
        match = re.search(r"m(\d+)\s+custom\b", hidden.stdout)
        self.assertIsNotNone(match, hidden.stdout)
        hidden_show = self.run_cli("show", "aaaaaaaa", "--msgs", match.group(1))
        self.assertEqual(hidden_show.returncode, 0, hidden_show.stderr)
        self.assertIn("hidden extension secret_ibis_91", hidden_show.stdout)

    def test_show_list_search_have_no_escape_or_control_bytes(self):
        control = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
        results = [
            self.run_cli("list"),
            self.run_cli("search", "red_token_88"),
            self.run_cli("show", "aaaaaaaa"),
            self.run_cli("show", "aaaaaaaa", "--msgs", "6-10"),
        ]
        for result in results:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn("\x1b", result.stdout)
            self.assertIsNone(control.search(result.stdout), repr(result.stdout))
            self.assertIsNone(control.search(result.stderr), repr(result.stderr))

    def test_messages_count_matches_active_outline(self):
        out = self.run_cli("show", "aaaaaaaa").stdout
        count = int(re.search(r"messages=(\d+)", out).group(1))
        numbers = [int(number) for number in re.findall(r"^m(\d+)\s", out, re.M)]
        self.assertTrue(numbers)
        self.assertEqual(count, max(numbers))
        self.assertEqual(count, 10)

    def test_messages_count_matches_all_scope_outline_and_search(self):
        out = self.run_cli("show", "aaaaaaaa", "--all").stdout
        count = int(re.search(r"messages=(\d+)", out).group(1))
        numbers = [int(number) for number in re.findall(r"^m(\d+)\s", out, re.M)]
        self.assertEqual(count, max(numbers))
        self.assertEqual(count, 11)
        found = self.run_cli("search", "secret_ibis_91", "--all").stdout
        self.assertIn("msgs=11", found)
        self.assertRegex(found, r"m11\s+custom")
        active = self.run_cli("search", "secret_ibis_91").stdout
        self.assertIn("msgs=10", active)

    def test_show_events_and_no_session_event(self):
        events = self.run_cli("show", "aaaaaaaa", "--events")
        self.assertEqual(events.returncode, 0, events.stderr)
        self.assertIn("--- model p/m", events.stdout)
        self.assertIn("--- name 'Refactor auth'", events.stdout)
        self.assertIn("--- label 'start' on u1", events.stdout)
        all_events = self.run_cli("show", "aaaaaaaa", "--all", "--events")
        self.assertEqual(all_events.returncode, 0, all_events.stderr)
        self.assertNotIn("--- session", all_events.stdout)

    def test_msgs_range_forms(self):
        head = self.run_cli("show", "aaaaaaaa", "--msgs", "-2").stdout
        self.assertIn("--- m1 ", head)
        self.assertIn("--- m2 ", head)
        self.assertNotIn("--- m3 ", head)
        tail = self.run_cli("show", "aaaaaaaa", "--msgs", "4-").stdout
        self.assertIn("--- m4 ", tail)
        self.assertIn("--- m10 ", tail)
        self.assertNotIn("--- m3 ", tail)
        some = self.run_cli("show", "aaaaaaaa", "--msgs", "1,3").stdout
        self.assertIn("--- m1 ", some)
        self.assertIn("--- m3 ", some)
        self.assertNotIn("--- m2 ", some)

    def test_thinking_flag(self):
        hidden = self.run_cli("show", "aaaaaaaa", "--msgs", "2")
        self.assertNotIn("thinking marker pangolin_55", hidden.stdout)
        shown = self.run_cli("show", "aaaaaaaa", "--msgs", "2", "--thinking")
        self.assertEqual(shown.returncode, 0, shown.stderr)
        self.assertIn("thinking marker pangolin_55", shown.stdout)

    def test_parent_session_is_printed(self):
        out = self.run_cli("show", "aaaaaaaa").stdout
        self.assertIn("parent=/tmp/parent/session.jsonl", out)

    def test_until_scope(self):
        result = self.run_cli("list", "--until", "5d")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count("id="), 2)
        self.assertNotIn("aaaaaaaa", result.stdout)
        self.assertIn("bbbbbbbb", result.stdout)

    def test_ambiguous_ref_exits_2(self):
        with tempfile.TemporaryDirectory() as root:
            for suffix in ("1111", "2222"):
                write_session(
                    root,
                    "flat",
                    f"2026-01-01T00-00-00-000Z_dddddddd-{suffix}-4111-8111-111111111111.jsonl",
                    [
                        {
                            "type": "session",
                            "version": 3,
                            "id": f"dddddddd-{suffix}-4111-8111-111111111111",
                            "timestamp": iso(-3600),
                            "cwd": root,
                        }
                    ],
                )
            result = self.run_cli_at(root, "show", "dddddddd")
            self.assertEqual(result.returncode, 2)
            self.assertIn("ambiguous", result.stderr)
            self.assertIn("dddddddd-1111", result.stderr)
            self.assertIn("dddddddd-2222", result.stderr)

    def test_flat_root_and_env_override(self):
        with tempfile.TemporaryDirectory() as root:
            write_session(
                root,
                "",
                "2026-01-01T00-00-00-000Z_eeeeeeee-4444-4444-8444-444444444444.jsonl",
                [
                    {
                        "type": "session",
                        "version": 3,
                        "id": "eeeeeeee-4444-4444-8444-444444444444",
                        "timestamp": iso(-3600),
                        "cwd": root,
                    },
                    message("fe1", None, "user", "flat custom dir probe", -3500),
                ],
            )
            by_root = self.run_cli_at(root, "list")
            self.assertEqual(by_root.returncode, 0, by_root.stderr)
            self.assertIn("1 sessions", by_root.stdout)
            self.assertIn("flat custom dir probe", by_root.stdout)
            env = os.environ.copy()
            env["PI_CODING_AGENT_SESSION_DIR"] = root
            by_env = subprocess.run(
                [sys.executable, SCRIPT, "list"],
                capture_output=True,
                text=True,
                timeout=60,
                env=env,
            )
            self.assertEqual(by_env.returncode, 0, by_env.stderr)
            self.assertIn("1 sessions", by_env.stdout)
            self.assertIn("flat custom dir probe", by_env.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=2)
