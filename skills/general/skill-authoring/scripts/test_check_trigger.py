#!/usr/bin/env python3
"""Regression tests for check_trigger.py."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_trigger


def make_skill(root: Path) -> Path:
    skill = root / "foo"
    skill.mkdir()
    (skill / "SKILL.md").write_text(
        "---\nname: foo\ndescription: Test.\n---\n# Body\n", encoding="utf-8"
    )
    return skill


def write_queries(root: Path, queries: list[dict]) -> Path:
    path = root / "queries.json"
    path.write_text(json.dumps(queries), encoding="utf-8")
    return path


def event(args: dict) -> dict:
    return {"type": "tool_execution_start", "args": args}


class EventTests(unittest.TestCase):
    def setUp(self):
        self.skill_file = Path("/tmp/workspace/foo/SKILL.md")

    def test_exact_path_matches(self):
        self.assertTrue(
            check_trigger.event_mentions_skill(
                event({"path": str(self.skill_file)}), self.skill_file, "foo"
            )
        )

    def test_name_suffix_does_not_match(self):
        self.assertFalse(
            check_trigger.event_mentions_skill(
                event({"path": "/tmp/workspace/notfoo/SKILL.md"}),
                self.skill_file,
                "foo",
            )
        )

    def test_relative_and_bash_paths_match(self):
        self.assertTrue(
            check_trigger.event_mentions_skill(
                event({"path": "foo/SKILL.md"}), self.skill_file, "foo"
            )
        )
        self.assertTrue(
            check_trigger.event_mentions_skill(
                event({"command": "cat /tmp/ws/foo/SKILL.md"}),
                self.skill_file,
                "foo",
            )
        )
        self.assertFalse(
            check_trigger.event_mentions_skill(
                event({"command": "cat /tmp/ws/notfoo/SKILL.md"}),
                self.skill_file,
                "foo",
            )
        )


class CommandTests(unittest.TestCase):
    def test_build_command_separator_and_optional_thinking(self):
        command = check_trigger.build_command("pi", Path("/ws/foo"), "- dash", None, None)
        self.assertEqual(command[-2:], ["--", "- dash"])
        self.assertNotIn("--thinking", command)

        command = check_trigger.build_command("pi", Path("/ws/foo"), "hi", "m", "off")
        self.assertEqual(command[command.index("--thinking") + 1], "off")
        self.assertEqual(command[-2:], ["--", "hi"])

    @mock.patch("check_trigger.subprocess.run")
    def test_run_once_uses_devnull_stdin(self, run_mock):
        run_mock.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = make_skill(root)
            triggered, error = check_trigger.run_once(
                "pi",
                skill,
                skill / "SKILL.md",
                "foo",
                "hi",
                None,
                None,
                5,
                root,
                1,
                1,
            )
        self.assertFalse(triggered)
        self.assertIsNone(error)
        self.assertIs(run_mock.call_args.kwargs["stdin"], check_trigger.subprocess.DEVNULL)
        self.assertEqual(run_mock.call_args.args[0][-2:], ["--", "hi"])


class MainTests(unittest.TestCase):
    def test_dry_run_does_not_require_pi(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = make_skill(root)
            queries = write_queries(
                root, [{"query": "- dash prompt", "should_trigger": True}]
            )
            output = io.StringIO()
            with mock.patch.object(
                check_trigger.shutil, "which", return_value=None
            ), contextlib.redirect_stdout(output):
                code = check_trigger.main(
                    [str(queries), "--skill", str(skill), "--dry-run"]
                )
        self.assertEqual(code, 0)
        self.assertIn("--", output.getvalue())
        self.assertIn("dash prompt", output.getvalue())

    def test_run_error_fails_query(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = make_skill(root)
            queries = write_queries(
                root, [{"query": "trigger me", "should_trigger": True}]
            )
            output = io.StringIO()
            with mock.patch.object(
                check_trigger,
                "run_once",
                side_effect=[(True, ""), (False, "boom")],
            ), contextlib.redirect_stdout(output):
                code = check_trigger.main(
                    [str(queries), "--skill", str(skill), "--runs", "2", "--json"]
                )
        self.assertEqual(code, 1)
        result = json.loads(output.getvalue())
        item = result["results"][0]
        self.assertFalse(item["passed"])
        self.assertEqual(item["triggers"], 1)
        self.assertEqual(item["completed_runs"], 1)
        self.assertEqual(item["rate"], 0.5)
        self.assertEqual(item["errors"], ["boom"])

    def test_all_runs_failing_exits_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = make_skill(root)
            queries = write_queries(
                root, [{"query": "trigger me", "should_trigger": True}]
            )
            output = io.StringIO()
            errors = io.StringIO()
            with mock.patch.object(
                check_trigger, "run_once", return_value=(False, "auth failed")
            ), contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
                code = check_trigger.main(
                    [str(queries), "--skill", str(skill), "--json"]
                )
        self.assertEqual(code, 2)
        self.assertIn("no pi run completed", errors.getvalue())
        result = json.loads(output.getvalue())
        self.assertEqual(result["results"][0]["completed_runs"], 0)

    def test_leading_at_query_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = make_skill(root)
            queries = write_queries(
                root, [{"query": "@notes.txt summarize", "should_trigger": True}]
            )
            errors = io.StringIO()
            with contextlib.redirect_stderr(errors):
                code = check_trigger.main(
                    [str(queries), "--skill", str(skill), "--dry-run"]
                )
        self.assertEqual(code, 2)
        self.assertIn("leading '@'", errors.getvalue())


if __name__ == "__main__":
    unittest.main()
