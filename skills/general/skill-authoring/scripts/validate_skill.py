#!/usr/bin/env python3
"""Validate an Agent Skills directory against the portable specification.

Checks the required frontmatter, naming rules, length limits, optional field
types, body size, and relative paths referenced from SKILL.md.

Markdown links, reference definitions, and inline code paths are checked; raw
HTML href/src attributes are not scanned. Metadata key/value types are checked
only when PyYAML is available; the builtin fallback parser cannot inspect
mapping entries.

Exit codes:
  0  no errors (warnings are allowed unless --strict is used)
  1  validation errors, or warnings with --strict
  2  usage error
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

try:
    import yaml as _yaml
except ImportError:
    _yaml = None

NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
FM_KEY_RE = re.compile(r"^([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$")
LINK_RE = re.compile(r"\[[^\]]*\]\(((?:[^()\n]|\([^()\n]*\))+)\)")
REF_DEF_RE = re.compile(
    r"^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(<[^>\n]+>|\S+)", re.MULTILINE
)
FENCE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
BUNDLED_DIRS = {"references", "scripts", "assets"}
GLOB_CHARS = "*?[]<>{}"

ALLOWED_KEYS = {
    "name",
    "description",
    "license",
    "compatibility",
    "metadata",
    "allowed-tools",
    "disable-model-invocation",
}

MAX_NAME = 64
MAX_DESCRIPTION = 1024
MAX_COMPATIBILITY = 500
SOFT_BODY_LINES = 500
SOFT_BODY_TOKENS = 5000
SOFT_SKILL_BYTES = 20000


def strip_inline_comment(raw: str) -> str:
    """Remove an unquoted YAML comment (a # preceded by whitespace)."""
    value = raw.strip()
    quote = None
    if value.startswith('"'):
        quote = '"'
    elif value.startswith("'"):
        quote = "'"
    index = 0
    while index < len(value):
        char = value[index]
        if quote == '"':
            if char == "\\":
                index += 2
                continue
            if index > 0 and char == '"':
                quote = None
        elif quote == "'":
            if index > 0 and char == "'":
                if index + 1 < len(value) and value[index + 1] == "'":
                    index += 2
                    continue
                quote = None
        elif char == "#" and (index == 0 or value[index - 1] in " \t"):
            return value[:index].rstrip()
        index += 1
    return value.rstrip()


def parse_scalar(raw: str):
    """Parse a small, common subset of YAML scalars."""
    value = strip_inline_comment(raw)
    if not value:
        return ""
    if value.startswith('"') and value.endswith('"'):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return value[1:-1]
    if value.startswith("'") and value.endswith("'"):
        return value[1:-1].replace("''", "'")
    if value == "{}":
        return {}
    if value == "[]":
        return []
    if value.startswith("{") and value.endswith("}"):
        return {"__mapping__": True}
    if value.startswith("[") and value.endswith("]"):
        return [None]
    if value in {"true", "True", "TRUE"}:
        return True
    if value in {"false", "False", "FALSE"}:
        return False
    if value in {"null", "Null", "NULL", "~"}:
        return None
    return value


def has_plain_colon(value: str) -> bool:
    if not value or value[0] in "\"'":
        return False
    if (value.startswith("{") and value.endswith("}")) or (
        value.startswith("[") and value.endswith("]")
    ):
        return False
    return re.search(r":(?:\s|$)", value) is not None


def parse_field_value(key: str, raw: str, errors: list[str]):
    cleaned = strip_inline_comment(raw)
    if has_plain_colon(cleaned):
        errors.append(
            f"frontmatter field {key!r} contains an unquoted ': '; quote the value"
        )
    return parse_scalar(raw)


def fold_block(lines: list[str]) -> str:
    """Join a YAML folded block scalar into a single string."""
    parts: list[str] = []
    previous_blank = True
    for line in lines:
        if line.strip() == "":
            parts.append("\n")
            previous_blank = True
        else:
            if parts and not previous_blank:
                parts.append(" ")
            parts.append(line.strip())
            previous_blank = False
    return "".join(parts).strip()


def parse_nested_block(lines: list[str], key: str, errors: list[str]):
    meaningful = [
        line for line in lines if line.strip() and not line.lstrip().startswith("#")
    ]
    if not meaningful:
        return ""
    first = meaningful[0].lstrip()
    if first == "-" or first.startswith("- "):
        return [None]
    if re.search(r":(?:\s|$)", first):
        return {"__mapping__": True}
    folded = fold_block([line for line in lines if not line.lstrip().startswith("#")])
    return parse_field_value(key, folded, errors)


def parse_frontmatter(text: str):
    """Return (data, body, errors)."""
    text = text.lstrip("\ufeff")
    lines = text.splitlines()
    if not lines or lines[0].rstrip() != "---":
        return {}, text, ["SKILL.md must start with YAML frontmatter delimited by ---"]

    closing = None
    for index in range(1, len(lines)):
        if lines[index].rstrip() == "---":
            closing = index
            break
    if closing is None:
        return {}, text, ["frontmatter is missing its closing ---"]

    raw = lines[1:closing]
    body = "\n".join(lines[closing + 1 :])

    if _yaml is not None:
        try:
            parsed = _yaml.safe_load("\n".join(raw))
        except Exception as exc:
            return {}, body, [f"invalid YAML frontmatter: {exc}"]
        if parsed is None:
            parsed = {}
        if not isinstance(parsed, dict):
            return {}, body, ["frontmatter must be a YAML mapping"]
        return parsed, body, []

    data: dict = {}
    errors: list[str] = []
    index = 0

    while index < len(raw):
        line = raw[index]
        if not line.strip() or line.lstrip().startswith("#"):
            index += 1
            continue

        if line[0].isspace():
            errors.append(f"unexpected indented line in frontmatter: {line!r}")
            index += 1
            continue

        match = FM_KEY_RE.match(line)
        if not match:
            errors.append(f"cannot parse frontmatter line: {line!r}")
            index += 1
            continue

        key = match.group(1)
        rest = (match.group(2) or "").strip()

        if rest in {"|", "|-", "|+", ">", ">-", ">+"}:
            block_lines: list[str] = []
            cursor = index + 1
            while cursor < len(raw):
                candidate = raw[cursor]
                if candidate.strip() == "":
                    block_lines.append("")
                    cursor += 1
                    continue
                if not candidate[0].isspace():
                    break
                block_lines.append(candidate)
                cursor += 1

            non_empty = [line for line in block_lines if line.strip()]
            if non_empty:
                indent = min(len(line) - len(line.lstrip(" ")) for line in non_empty)
                block_lines = [
                    line[indent:] if len(line) >= indent else "" for line in block_lines
                ]

            if rest.startswith(">"):
                data[key] = fold_block(block_lines)
            else:
                data[key] = "\n".join(block_lines).strip()
            index = cursor
            continue

        if rest == "":
            nested: list[str] = []
            cursor = index + 1
            while cursor < len(raw) and (
                raw[cursor].strip() == "" or raw[cursor][0].isspace()
            ):
                nested.append(raw[cursor])
                cursor += 1
            data[key] = parse_nested_block(nested, key, errors)
            index = cursor
            continue

        continuation: list[str] = []
        cursor = index + 1
        while cursor < len(raw) and (
            raw[cursor].strip() == "" or raw[cursor][0].isspace()
        ):
            continuation.append(raw[cursor])
            cursor += 1
        continuation = [
            line for line in continuation if not line.lstrip().startswith("#")
        ]
        value_text = rest
        if continuation:
            folded = fold_block(continuation)
            if folded:
                value_text = f"{value_text} {folded}"
        data[key] = parse_field_value(key, value_text, errors)
        index = cursor

    return data, body, errors


def strip_fenced_code(text: str) -> str:
    """Blank out Markdown fenced code blocks so references inside them are ignored."""
    kept: list[str] = []
    fence_char = ""
    fence_len = 0
    for line in text.splitlines(keepends=True):
        content = line.rstrip("\r\n")
        ending = line[len(content) :]
        match = FENCE_RE.match(content)
        if not fence_char:
            if match and not (
                match.group(1)[0] == "`" and "`" in match.group(2)
            ):
                fence_char = match.group(1)[0]
                fence_len = len(match.group(1))
                kept.append(ending)
            else:
                kept.append(line)
            continue
        if (
            match
            and match.group(1)[0] == fence_char
            and len(match.group(1)) >= fence_len
            and not match.group(2).strip()
        ):
            fence_char = ""
            fence_len = 0
        kept.append(ending)
    return "".join(kept)


def iter_code_spans(text: str):
    index = 0
    length = len(text)
    while index < length:
        if text[index] != "`":
            index += 1
            continue
        open_end = index
        while open_end < length and text[open_end] == "`":
            open_end += 1
        run_length = open_end - index
        cursor = open_end
        while cursor < length:
            if text[cursor] != "`":
                cursor += 1
                continue
            close_end = cursor
            while close_end < length and text[close_end] == "`":
                close_end += 1
            if close_end - cursor == run_length:
                yield index, close_end, text[open_end:cursor]
                index = close_end
                break
            cursor = close_end
        else:
            index = open_end


def strip_inline_code(text: str) -> str:
    """Mask inline code spans so Markdown-like examples are not parsed as links."""
    parts: list[str] = []
    last = 0
    for start, end, _ in iter_code_spans(text):
        parts.append(text[last:start])
        parts.append(" ")
        last = end
    parts.append(text[last:])
    return "".join(parts)


def clean_link_target(raw: str) -> str:
    target = raw.strip()
    if target.startswith("<") and ">" in target:
        target = target[1 : target.index(">")]
    else:
        target = target.split()[0] if target.split() else target
    return target.strip("'\"")


def collect_link_targets(text: str) -> list[str]:
    targets: list[str] = []
    visible = strip_inline_code(strip_fenced_code(text))
    for match in LINK_RE.finditer(visible):
        target = clean_link_target(match.group(1))
        if target:
            targets.append(target)
    for match in REF_DEF_RE.finditer(visible):
        target = clean_link_target(match.group(1))
        if target:
            targets.append(target)
    return targets


def collect_inline_paths(text: str) -> list[str]:
    targets: list[str] = []
    for _, _, span in iter_code_spans(strip_fenced_code(text)):
        for raw_token in span.split():
            token = raw_token.rstrip(".,;:!?").strip("'\"")
            if token.startswith("./"):
                token = token[2:]
            if not token or token.endswith("/"):
                continue
            if token.startswith(("references/", "scripts/", "assets/")):
                targets.append(token)
            elif token.startswith(("/", "~/")):
                if any(segment in BUNDLED_DIRS for segment in token.split("/")):
                    targets.append(token)
    return targets


def is_external(target: str) -> bool:
    lowered = target.lower()
    if lowered.startswith("#"):
        return True
    return any(
        lowered.startswith(prefix)
        for prefix in ("http://", "https://", "mailto:", "data:")
    )


def validate(skill_dir: Path, strict: bool = False) -> dict:
    raw_skill_dir = skill_dir.expanduser()
    skill_dir = raw_skill_dir.resolve()
    folder_names = {skill_dir.name}
    if raw_skill_dir.name not in {"", ".", ".."}:
        folder_names.add(raw_skill_dir.name)
    errors: list[str] = []
    warnings: list[str] = []
    info: dict = {}

    result = {
        "skill": str(skill_dir),
        "ok": False,
        "errors": errors,
        "warnings": warnings,
        "info": info,
    }

    if not skill_dir.exists():
        errors.append(f"skill directory does not exist: {skill_dir}")
        return result
    if not skill_dir.is_dir():
        errors.append(f"skill path is not a directory: {skill_dir}")
        return result

    skill_file = skill_dir / "SKILL.md"
    if not skill_file.exists():
        errors.append("SKILL.md is missing")
        return result
    if not skill_file.is_file():
        errors.append("SKILL.md is not a regular file")
        return result

    try:
        text = skill_file.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        errors.append(f"SKILL.md is not valid UTF-8: {exc}")
        return result
    except OSError as exc:
        errors.append(f"cannot read SKILL.md: {exc}")
        return result

    data, body, parse_errors = parse_frontmatter(text)
    errors.extend(parse_errors)

    if not parse_errors:
        for key in data:
            if key not in ALLOWED_KEYS:
                warnings.append(f"unknown frontmatter field: {key}")

        name = data.get("name")
        if name is None:
            errors.append("frontmatter is missing required field: name")
        elif not isinstance(name, str):
            errors.append("name must be a string")
        else:
            if len(name) > MAX_NAME:
                errors.append(f"name is {len(name)} characters; maximum is {MAX_NAME}")
            if not NAME_RE.match(name):
                errors.append(
                    "name must use lowercase letters, digits, and single hyphens, "
                    "with no leading, trailing, or consecutive hyphens"
                )
            if name not in folder_names:
                expected = " or ".join(repr(n) for n in sorted(folder_names))
                errors.append(
                    f"name does not match the directory name: {name!r} != {expected}"
                )

        description = data.get("description")
        if description is None:
            errors.append("frontmatter is missing required field: description")
        elif not isinstance(description, str):
            errors.append("description must be a string")
        elif not description.strip():
            errors.append("description must not be empty")
        elif len(description) > MAX_DESCRIPTION:
            errors.append(
                f"description is {len(description)} characters; maximum is {MAX_DESCRIPTION}"
            )

        license_value = data.get("license")
        if license_value is not None:
            if not isinstance(license_value, str):
                errors.append("license must be a string")
            elif not license_value.strip():
                warnings.append("license is present but empty")

        compatibility = data.get("compatibility")
        if compatibility is not None:
            if not isinstance(compatibility, str):
                errors.append("compatibility must be a string")
            elif not compatibility.strip():
                errors.append("compatibility must not be empty")
            elif len(compatibility) > MAX_COMPATIBILITY:
                errors.append(
                    f"compatibility is {len(compatibility)} characters; "
                    f"maximum is {MAX_COMPATIBILITY}"
                )

        metadata = data.get("metadata")
        if metadata is not None:
            if not isinstance(metadata, dict):
                warnings.append(
                    "metadata should be a mapping of string keys to string values"
                )
            elif metadata != {"__mapping__": True} and any(
                not isinstance(key, str) or not isinstance(value, str)
                for key, value in metadata.items()
            ):
                warnings.append(
                    "metadata should be a mapping of string keys to string values"
                )

        allowed_tools = data.get("allowed-tools")
        if allowed_tools is not None and not isinstance(allowed_tools, str):
            warnings.append("allowed-tools should be a space-separated string")

        disabled = data.get("disable-model-invocation")
        if disabled is not None and not isinstance(disabled, bool):
            warnings.append("disable-model-invocation should be true or false")

    stripped_body = body.strip()
    body_lines = len(body.splitlines())
    body_chars = len(body)
    estimated_tokens = body_chars // 4
    skill_bytes = len(skill_file.read_bytes())
    info.update(
        {
            "body_lines": body_lines,
            "body_characters": body_chars,
            "estimated_body_tokens": estimated_tokens,
            "skill_bytes": skill_bytes,
            "frontmatter_parser": "pyyaml" if _yaml is not None else "builtin",
        }
    )

    if skill_bytes > SOFT_SKILL_BYTES:
        warnings.append(
            f"SKILL.md is {skill_bytes} bytes; the recommended maximum is "
            f"{SOFT_SKILL_BYTES}. Move detail into references/."
        )

    if not stripped_body:
        warnings.append("SKILL.md has no body instructions after the frontmatter")
    else:
        if body_lines > SOFT_BODY_LINES:
            warnings.append(
                f"body is {body_lines} lines; the recommended maximum is {SOFT_BODY_LINES}. "
                "Move detail into references/."
            )
        if estimated_tokens > SOFT_BODY_TOKENS:
            warnings.append(
                f"body is roughly {estimated_tokens} tokens; the recommended maximum is "
                f"{SOFT_BODY_TOKENS}. Move detail into references/."
            )

    warning_set = set(warnings)

    def add_warning(message: str) -> None:
        if message not in warning_set:
            warning_set.add(message)
            warnings.append(message)

    def check_target(target: str, source_dir: Path) -> None:
        if is_external(target):
            return
        if any(char in GLOB_CHARS for char in target):
            return
        target_path = target.split("#", 1)[0]
        if not target_path:
            return

        if target_path.startswith(("/", "~/")):
            expanded = Path(target_path).expanduser()
            try:
                expanded.resolve().relative_to(skill_dir)
                inside_skill = True
            except ValueError:
                inside_skill = False
            if inside_skill or any(
                segment in BUNDLED_DIRS for segment in expanded.parts
            ):
                add_warning(
                    "referenced path should be relative to the skill directory: "
                    f"{target}"
                )
            return

        candidate = (source_dir / target_path).resolve()
        if not candidate.exists():
            fallback = (skill_dir / target_path).resolve()
            if fallback.exists():
                candidate = fallback

        try:
            candidate.relative_to(skill_dir)
        except ValueError:
            add_warning(f"referenced path is outside the skill directory: {target}")
        else:
            if not candidate.exists():
                add_warning(f"referenced path not found: {target}")
                return

        if len(Path(target_path).parts) > 2:
            add_warning(f"reference is more than one level deep: {target}")

    scanned: list[tuple[Path, str]] = [(skill_file, body)]
    references_dir = skill_dir / "references"
    if references_dir.is_dir():
        for reference_file in sorted(references_dir.rglob("*.md")):
            if not reference_file.is_file():
                continue
            try:
                reference_text = reference_file.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            scanned.append((reference_file, reference_text))

    referenced_count = 0
    for source_file, source_text in scanned:
        link_targets = collect_link_targets(source_text)
        inline_targets = collect_inline_paths(source_text)
        referenced_count += len(link_targets) + len(inline_targets)
        for target in link_targets:
            check_target(target, source_file.parent)
        for target in inline_targets:
            check_target(target, skill_dir)
    info["referenced_paths"] = referenced_count

    info["markdown_files"] = len(list(skill_dir.rglob("*.md")))
    info["scripts"] = len([p for p in (skill_dir / "scripts").glob("*") if p.is_file()]) if (skill_dir / "scripts").is_dir() else 0

    result["ok"] = not errors and (not strict or not warnings)
    return result


def print_human(result: dict) -> None:
    errors = result["errors"]
    warnings = result["warnings"]
    info = result["info"]

    print(f"Skill: {result['skill']}")
    if result["ok"]:
        print("Status: OK")
    else:
        print("Status: FAILED")

    if info:
        details = []
        if "body_lines" in info:
            details.append(f"{info['body_lines']} body lines")
        if "estimated_body_tokens" in info:
            details.append(
                f"~{info['estimated_body_tokens']} tokens (estimated as characters / 4)"
            )
        if info.get("referenced_paths"):
            details.append(f"{info['referenced_paths']} referenced paths")
        if info.get("scripts"):
            details.append(f"{info['scripts']} scripts")
        if details:
            print("Info: " + ", ".join(details))

    if errors:
        print("\nErrors:")
        for error in errors:
            print(f"  - {error}")
    if warnings:
        print("\nWarnings:")
        for warning in warnings:
            print(f"  - {warning}")
    if not errors and not warnings:
        print("No issues found.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Validate an Agent Skill directory against the portable specification.",
        epilog=(
            "Examples:\n"
            "  python3 scripts/validate_skill.py ~/.agents/skills/my-skill\n"
            "  python3 scripts/validate_skill.py ./my-skill --json\n"
            "  python3 scripts/validate_skill.py ./my-skill --strict\n\n"
            "Exit codes: 0 no errors, 1 validation errors (or warnings with --strict), "
            "2 usage error\n"
            "Body tokens are estimated as characters / 4 (rough, not a tokenizer)."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("skill_dir", type=Path, help="path to the skill directory")
    parser.add_argument(
        "--json",
        action="store_true",
        help="print a machine-readable JSON report",
    )
    parser.add_argument(
        "--strict",
        action="store_true",
        help="treat warnings as failures",
    )
    args = parser.parse_args(argv)

    result = validate(args.skill_dir.expanduser(), strict=args.strict)

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print_human(result)

    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
