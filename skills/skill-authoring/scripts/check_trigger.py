#!/usr/bin/env python3
"""Check whether a skill activates for a set of realistic prompts.

Runs each query in a fresh `pi -p` session with only the target skill loaded
and detects whether the session read the skill's SKILL.md.

Queries file format (a list, or an object with a "queries" list):

  [
    {"query": "realistic user prompt", "should_trigger": true},
    {"query": "near-miss prompt", "should_trigger": false}
  ]

Exit codes:
  0  every query passed
  1  at least one query failed (threshold miss or run error)
  2  usage or configuration error, or no pi run completed at all
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_TIMEOUT = 180


def positive_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("must be an integer") from exc
    if parsed < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return parsed


def threshold_float(value: str) -> float:
    try:
        parsed = float(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("must be a number") from exc
    if not 0.0 <= parsed <= 1.0:
        raise argparse.ArgumentTypeError("must be between 0 and 1")
    return parsed


def load_queries(path: Path) -> list[dict]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise ValueError(f"cannot read queries file: {exc}") from exc
    except json.JSONDecodeError as exc:
        raise ValueError(f"queries file is not valid JSON: {exc}") from exc

    if isinstance(raw, dict):
        raw = raw.get("queries")
    if not isinstance(raw, list) or not raw:
        raise ValueError("queries file must contain a non-empty list of query objects")

    queries: list[dict] = []
    for index, item in enumerate(raw, start=1):
        if not isinstance(item, dict):
            raise ValueError(f"query {index} must be an object")
        query = item.get("query")
        should_trigger = item.get("should_trigger")
        if not isinstance(query, str) or not query.strip():
            raise ValueError(f"query {index} is missing a non-empty 'query' string")
        if query.startswith("@"):
            raise ValueError(
                f"query {index} starts with '@', which pi treats as a file argument; "
                "rewrite the prompt without a leading '@'"
            )
        if not isinstance(should_trigger, bool):
            raise ValueError(f"query {index} is missing a boolean 'should_trigger'")
        queries.append({"query": query, "should_trigger": should_trigger})
    return queries


def iter_arg_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from iter_arg_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from iter_arg_strings(item)


def string_mentions_skill(value: str, skill_name: str) -> bool:
    pattern = (
        rf"(?<![A-Za-z0-9_.-]){re.escape(skill_name)}[/\\]SKILL\.md"
        rf"(?![A-Za-z0-9_.-])"
    )
    return re.search(pattern, value) is not None


def event_mentions_skill(event: dict, skill_file: Path, skill_name: str) -> bool:
    if event.get("type") != "tool_execution_start":
        return False
    args = event.get("args")
    if not isinstance(args, dict):
        return False

    candidate = args.get("path")
    if isinstance(candidate, str):
        try:
            if Path(candidate).expanduser().resolve() == skill_file:
                return True
        except (OSError, RuntimeError):
            pass

    return any(
        string_mentions_skill(text, skill_name) for text in iter_arg_strings(args)
    )


def build_command(
    pi_command: str,
    skill_dir: Path,
    query: str,
    model: str | None,
    thinking: str | None,
) -> list[str]:
    command = [
        pi_command,
        "-p",
        "--no-session",
        "--no-skills",
        "--skill",
        str(skill_dir),
        "--mode",
        "json",
    ]
    if thinking:
        command.extend(["--thinking", thinking])
    if model:
        command.extend(["--model", model])
    command.extend(["--", query])
    return command


def run_once(
    pi_command: str,
    skill_dir: Path,
    skill_file: Path,
    skill_name: str,
    query: str,
    model: str | None,
    thinking: str | None,
    timeout: int,
    transcript_dir: Path,
    index: int,
    run: int,
) -> tuple[bool, str | None]:
    command = build_command(pi_command, skill_dir, query, model, thinking)

    transcript = transcript_dir / f"query-{index:02d}-run-{run}.jsonl"
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired:
        transcript.write_text("", encoding="utf-8")
        return False, f"timed out after {timeout}s"
    except OSError as exc:
        return False, f"could not run pi: {exc}"

    transcript.write_text(completed.stdout, encoding="utf-8")

    if completed.returncode != 0:
        detail = completed.stderr.strip().splitlines()
        message = detail[-1] if detail else f"pi exited with code {completed.returncode}"
        return False, message

    for line in completed.stdout.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if event_mentions_skill(event, skill_file, skill_name):
            return True, ""

    return False, None


def print_human(result: dict) -> None:
    print(f"Skill: {result['skill']}")
    print(
        f"Queries: {result['summary']['total']}  "
        f"Runs: {result['runs']}  "
        f"Threshold: {result['threshold']}"
    )
    print()

    for item in result["results"]:
        status = "PASS" if item["passed"] else "FAIL"
        expected = "should trigger" if item["should_trigger"] else "should not trigger"
        query = item["query"].replace("\n", " ")
        if len(query) > 88:
            query = query[:85] + "..."
        error_count = len(item.get("errors", []))
        suffix = f"  ({error_count} error{'s' if error_count != 1 else ''})" if error_count else ""
        print(
            f"{status}  {expected:<18}  "
            f"{item['triggers']}/{item['runs']}  {query}{suffix}"
        )
        for error in item.get("errors", []):
            print(f"      {error}")

    summary = result["summary"]
    print()
    print(f"Summary: {summary['passed']}/{summary['total']} passed ({summary['pass_rate']:.0%})")
    if result["runs"] < 3:
        print("Note: fewer than 3 runs per query gives a noisy trigger estimate.")
    if result.get("transcripts"):
        print(f"Transcripts: {result['transcripts']}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check whether a skill activates for realistic prompts using fresh pi sessions.",
        epilog=(
            "Examples:\n"
            "  python3 scripts/check_trigger.py queries.json --skill ./my-skill\n"
            "  python3 scripts/check_trigger.py queries.json --skill ./my-skill --runs 3\n"
            "  python3 scripts/check_trigger.py queries.json --skill ./my-skill --dry-run\n\n"
            "Exit codes: 0 all queries passed, 1 one or more queries failed, "
            "2 usage or configuration error (including no run completing)"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("queries", type=Path, help="JSON file of query objects")
    parser.add_argument(
        "--skill",
        type=Path,
        required=True,
        help="path to the skill directory containing SKILL.md",
    )
    parser.add_argument(
        "--runs",
        type=positive_int,
        default=1,
        help="runs per query (default: 1; use 3 for a stable estimate)",
    )
    parser.add_argument(
        "--threshold",
        type=threshold_float,
        default=0.5,
        help="trigger rate needed to pass (default: 0.5)",
    )
    parser.add_argument(
        "--timeout",
        type=positive_int,
        default=DEFAULT_TIMEOUT,
        help=f"seconds per run (default: {DEFAULT_TIMEOUT})",
    )
    parser.add_argument("--model", help="model to use for the nested pi runs")
    parser.add_argument(
        "--thinking",
        default=None,
        choices=["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        help="thinking level for nested pi runs (default: use pi's configured level)",
    )
    parser.add_argument("--json", action="store_true", help="print a JSON summary")
    parser.add_argument(
        "--keep",
        action="store_true",
        help="keep raw JSONL transcripts and print their directory",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="validate inputs and print the commands without calling pi",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="print progress for each run as it starts",
    )
    args = parser.parse_args(argv)

    skill_dir = args.skill.expanduser().resolve()
    skill_file = skill_dir / "SKILL.md"
    if not skill_dir.is_dir():
        print(f"Error: skill directory does not exist: {skill_dir}", file=sys.stderr)
        return 2
    if not skill_file.is_file():
        print(f"Error: SKILL.md not found in {skill_dir}", file=sys.stderr)
        return 2

    try:
        queries = load_queries(args.queries.expanduser())
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    if args.dry_run:
        pi_command = "pi"
    else:
        pi_command = shutil.which("pi")
        if not pi_command:
            print("Error: 'pi' was not found on PATH", file=sys.stderr)
            return 2

    skill_name = skill_dir.name
    if args.dry_run:
        for index, item in enumerate(queries, start=1):
            command = build_command(
                pi_command, skill_dir, item["query"], args.model, args.thinking
            )
            print(f"# query {index}: should_trigger={str(item['should_trigger']).lower()}")
            print(" ".join(shlex.quote(part) for part in command))
        return 0

    transcript_root = Path(tempfile.mkdtemp(prefix="skill-trigger-"))
    results: list[dict] = []
    try:
        for index, item in enumerate(queries, start=1):
            triggers = 0
            errors: list[str] = []
            for run in range(1, args.runs + 1):
                if args.verbose:
                    print(
                        f"[{index}/{len(queries)}] run {run}/{args.runs}: {item['query'][:70]}",
                        file=sys.stderr,
                    )
                triggered, error = run_once(
                    pi_command=pi_command,
                    skill_dir=skill_dir,
                    skill_file=skill_file,
                    skill_name=skill_name,
                    query=item["query"],
                    model=args.model,
                    thinking=args.thinking,
                    timeout=args.timeout,
                    transcript_dir=transcript_root,
                    index=index,
                    run=run,
                )
                if triggered:
                    triggers += 1
                elif error:
                    errors.append(error)
            completed_runs = args.runs - len(errors)
            rate = triggers / args.runs
            complete = completed_runs == args.runs
            passed = complete and (
                rate >= args.threshold
                if item["should_trigger"]
                else rate < args.threshold
            )
            results.append(
                {
                    "query": item["query"],
                    "should_trigger": item["should_trigger"],
                    "triggers": triggers,
                    "runs": args.runs,
                    "completed_runs": completed_runs,
                    "rate": rate,
                    "passed": passed,
                    "errors": errors,
                }
            )
    finally:
        if not args.keep:
            shutil.rmtree(transcript_root, ignore_errors=True)

    passed_count = sum(1 for item in results if item["passed"])
    completed_total = sum(item["completed_runs"] for item in results)
    result = {
        "skill": str(skill_dir),
        "runs": args.runs,
        "threshold": args.threshold,
        "results": results,
        "summary": {
            "passed": passed_count,
            "total": len(results),
            "pass_rate": passed_count / len(results),
        },
        "transcripts": str(transcript_root) if args.keep else "",
    }

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print_human(result)

    if completed_total == 0:
        print(
            "Error: no pi run completed; check pi, model, and authentication settings",
            file=sys.stderr,
        )
        return 2
    return 0 if passed_count == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
