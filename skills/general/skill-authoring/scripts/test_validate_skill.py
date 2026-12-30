#!/usr/bin/env python3
"""Regression tests for validate_skill.py frontmatter and reference handling."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import validate_skill


def parse(text: str):
    return validate_skill.parse_frontmatter(text)


def validate_text(text: str):
    with tempfile.TemporaryDirectory() as tmp:
        skill = Path(tmp) / "skill"
        skill.mkdir()
        (skill / "SKILL.md").write_text(text, encoding="utf-8")
        return validate_skill.validate(skill)


VALID_SKILL = "---\nname: skill\ndescription: Good.\n---\n# Body\n"


def validate_files(files: dict[str, str]):
    with tempfile.TemporaryDirectory() as tmp:
        skill = Path(tmp) / "skill"
        skill.mkdir()
        for relative, content in files.items():
            path = skill / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        return validate_skill.validate(skill)


class FrontmatterParserTests(unittest.TestCase):
    def test_unquoted_colon_is_an_error(self):
        _, _, errors = parse(
            "---\nname: skill\ndescription: Build: test: with colons\n---\n# Body\n"
        )
        self.assertTrue(errors)

    def test_inline_comment_is_stripped(self):
        data, _, errors = parse(
            "---\nname: skill # trailing\nlicense: MIT # trailing\n---\n# Body\n"
        )
        self.assertEqual(errors, [])
        self.assertEqual(data["name"], "skill")
        self.assertEqual(data["license"], "MIT")

    def test_wrapped_plain_scalar_is_folded(self):
        data, _, errors = parse(
            "---\nname: skill\ndescription: Do X.\n  Use when Y.\n---\n# Body\n"
        )
        self.assertEqual(errors, [])
        self.assertEqual(data["description"], "Do X. Use when Y.")

    def test_indented_delimiters(self):
        _, _, errors = parse(
            "  ---\nname: skill\ndescription: Good.\n  ---\n# Body\n"
        )
        self.assertTrue(errors)

        data, _, errors = parse(
            "---\nname: skill\ndescription: |\n  line one\n  ---\n  line two\n"
            "license: MIT\n---\n# Body\n"
        )
        self.assertEqual(errors, [])
        self.assertEqual(data["description"].strip(), "line one\n---\nline two")
        self.assertEqual(data["license"], "MIT")

    def test_metadata_values_checked_when_yaml_available(self):
        class FakeYaml:
            def __init__(self, parsed):
                self.parsed = parsed

            def safe_load(self, _text):
                return self.parsed

        text = (
            "---\nname: skill\ndescription: Good.\n"
            "metadata:\n  author: 123\n---\n# Body\n"
        )
        invalid = FakeYaml(
            {
                "name": "skill",
                "description": "Good.",
                "metadata": {"author": 123},
            }
        )
        with mock.patch.object(validate_skill, "_yaml", invalid):
            result = validate_text(text)
        self.assertTrue(
            any("metadata" in warning for warning in result["warnings"])
        )

        valid = FakeYaml(
            {
                "name": "skill",
                "description": "Good.",
                "metadata": {"author": "tester"},
            }
        )
        with mock.patch.object(validate_skill, "_yaml", valid):
            result = validate_text(text)
        self.assertEqual(result["warnings"], [])

    def test_nested_plain_scalar_and_collection_types(self):
        data, _, errors = parse(
            "---\nname: skill\ndescription:\n  first\n  second\n---\n# Body\n"
        )
        self.assertEqual(errors, [])
        self.assertEqual(data["description"], "first second")

        result = validate_text(
            "---\nname: skill\ndescription: Good.\n"
            "metadata: {author: tester}\n---\n# Body\n"
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["warnings"], [])

        result = validate_text(
            "---\nname: skill\ndescription: Good.\n"
            "metadata:\n  - a\n---\n# Body\n"
        )
        self.assertTrue(any("metadata" in warning for warning in result["warnings"]))

        result = validate_text(
            "---\nname: skill\ndescription: Good.\n"
            "allowed-tools: [Read, Write]\n---\n# Body\n"
        )
        self.assertTrue(
            any("allowed-tools" in warning for warning in result["warnings"])
        )


class ReferenceValidationTests(unittest.TestCase):
    def test_fenced_code_hides_references(self):
        for marker in ("`", "~"):
            opening = "   " + marker * 3 + "text"
            closing = "   " + marker * 4
            body = (
                VALID_SKILL
                + f"{opening}\n"
                "[link](references/missing.md)\n"
                "`scripts/missing.sh`\n"
                f"{closing}\n"
                "See `references/after.md`.\n"
            )
            result = validate_text(body)
            self.assertEqual(
                result["warnings"],
                ["referenced path not found: references/after.md"],
                marker,
            )

    def test_inline_path_with_arguments_is_checked(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL + "Run `scripts/run.sh --flag`.\n",
                "scripts/run.sh": "#!/bin/sh\n",
            }
        )
        self.assertEqual(result["warnings"], [])

    def test_interpreter_invoked_script_paths_are_checked(self):
        missing = {
            "Run `python3 scripts/missing.py`.\n": [
                "referenced path not found: scripts/missing.py"
            ],
            "Run `bash scripts/missing.sh`.\n": [
                "referenced path not found: scripts/missing.sh"
            ],
            "Run `node scripts/missing.js`.\n": [
                "referenced path not found: scripts/missing.js"
            ],
            "Run `./scripts/missing.sh`.\n": [
                "referenced path not found: scripts/missing.sh"
            ],
            "Run `python3 scripts/a.py` and `bash scripts/b.sh`.\n": [
                "referenced path not found: scripts/a.py",
                "referenced path not found: scripts/b.sh",
            ],
        }
        for snippet, expected in missing.items():
            with self.subTest(snippet=snippet):
                result = validate_files({"SKILL.md": VALID_SKILL + snippet})
                self.assertEqual(result["warnings"], expected)

        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "Run `python3 scripts/run.py` and `bash scripts/run.sh`.\n",
                "scripts/run.py": "",
                "scripts/run.sh": "#!/bin/sh\n",
            }
        )
        self.assertEqual(result["warnings"], [])

    def test_reference_style_link_definitions_are_checked(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "Read [guide][g] and [other][o].\n\n"
                "[g]: references/guide.md \"Title\"\n"
                "[o]: <references/guide(1).md>\n",
                "references/guide.md": "# Guide\n",
                "references/guide(1).md": "# Guide\n",
            }
        )
        self.assertEqual(result["warnings"], [])

        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "Read [guide][g].\n\n[g]: references/missing.md\n"
            }
        )
        self.assertEqual(
            result["warnings"],
            ["referenced path not found: references/missing.md"],
        )

        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "```\n[g]: references/missing.md\n```\n"
            }
        )
        self.assertEqual(result["warnings"], [])

        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "Text[^1].\n\n[^1]: A footnote.\n"
            }
        )
        self.assertEqual(result["warnings"], [])

    def test_globs_are_skipped(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "See `references/*.md`, `references/[a].md`, "
                "`references/<variant>.md`, `references/foo?.md`, "
                "`references/{a,b}.md`, [star](references/*.md), "
                "and [bracket](references/[a].md).\n"
            }
        )
        self.assertEqual(result["warnings"], [])

    def test_bare_directory_tokens_are_ignored(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "Optional `references/`, `scripts/`, and `assets/` folders.\n"
            }
        )
        self.assertEqual(result["warnings"], [])
        self.assertEqual(result["errors"], [])

    def test_inline_code_markdown_example_is_ignored(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "Example: `[x](references/nope.md)` in prose.\n"
            }
        )
        self.assertEqual(result["warnings"], [])
        self.assertEqual(result["errors"], [])

    def test_triple_backtick_inline_line_does_not_open_fence(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "```code``` is an example.\n"
                "See [missing](references/nope.md).\n"
            }
        )
        self.assertEqual(
            result["warnings"], ["referenced path not found: references/nope.md"]
        )
        self.assertEqual(result["errors"], [])

    def test_link_with_nested_parentheses(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL
                + "Read [guide](references/guide(1).md) and "
                "[titled](<references/guide(1).md> \"Title\").\n",
                "references/guide(1).md": "# Guide\n",
            }
        )
        self.assertEqual(result["warnings"], [])

    def test_broken_link_inside_reference_file(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL + "Read `references/guide.md`.\n",
                "references/guide.md": "See [missing](missing.md).\n",
            }
        )
        self.assertEqual(
            result["warnings"], ["referenced path not found: missing.md"]
        )
        self.assertEqual(result["errors"], [])
        self.assertTrue(result["ok"])

    def test_relative_link_to_sibling_in_references(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL + "Read `references/guide.md`.\n",
                "references/guide.md": "See [sibling](sibling.md).\n",
                "references/sibling.md": "# Sibling\n",
            }
        )
        self.assertEqual(result["warnings"], [])

    def test_skill_root_fallback_and_inline_paths_in_reference_file(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL + "Read `references/guide.md`.\n",
                "references/guide.md": (
                    "See [b](references/b.md) and run `scripts/run.sh`.\n"
                ),
                "references/b.md": "# B\n",
                "scripts/run.sh": "#!/bin/sh\n",
            }
        )
        self.assertEqual(result["warnings"], [])
        self.assertEqual(result["errors"], [])

    def test_absolute_home_and_site_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            skill = Path(tmp) / "skill"
            skill.mkdir()
            skill = skill.resolve()
            (skill / "references").mkdir()
            guide = skill / "references" / "guide.md"
            guide.write_text("# Guide\n", encoding="utf-8")
            absolute = str(guide)
            body = (
                VALID_SKILL
                + f"[absolute]({absolute}) and `{absolute}`\n"
                "[home](~/somewhere/references/guide.md)\n"
                "[api](/api/v1) and `/api/v1`\n"
            )
            (skill / "SKILL.md").write_text(body, encoding="utf-8")
            result = validate_skill.validate(skill)
        self.assertEqual(
            sorted(result["warnings"]),
            sorted(
                [
                    "referenced path should be relative to the skill directory: "
                    f"{absolute}",
                    "referenced path should be relative to the skill directory: "
                    "~/somewhere/references/guide.md",
                ]
            ),
        )

    def test_outside_skill_reference_warns(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            skill = root / "skill"
            skill.mkdir()
            (root / "x.md").write_text("x", encoding="utf-8")
            (skill / "SKILL.md").write_text(
                VALID_SKILL + "[x](../x.md)\n", encoding="utf-8"
            )
            result = validate_skill.validate(skill)
        self.assertEqual(
            result["warnings"],
            ["referenced path is outside the skill directory: ../x.md"],
        )

    def test_symlinked_skill_name_matches_either_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "target-name"
            target.mkdir()
            (target / "SKILL.md").write_text(
                "---\nname: linked-name\ndescription: Good.\n---\n# Body\n",
                encoding="utf-8",
            )
            link = root / "linked-name"
            link.symlink_to(target, target_is_directory=True)
            result = validate_skill.validate(link)
        self.assertEqual(result["errors"], [])

    def test_skill_file_byte_limit_warns(self):
        result = validate_text(VALID_SKILL + "é" * 11000)
        self.assertTrue(
            any("20000" in warning or "20,000" in warning for warning in result["warnings"])
        )
        self.assertFalse(
            any("tokens" in warning for warning in result["warnings"])
        )

    def test_deep_reference_warns(self):
        result = validate_files(
            {
                "SKILL.md": VALID_SKILL + "Read `references/sub/deep.md`.\n",
                "references/sub/deep.md": "# Deep\n",
            }
        )
        self.assertEqual(
            result["warnings"],
            ["reference is more than one level deep: references/sub/deep.md"],
        )


if __name__ == "__main__":
    unittest.main()
