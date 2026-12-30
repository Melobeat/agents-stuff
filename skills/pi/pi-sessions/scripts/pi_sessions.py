#!/usr/bin/env python3
"""Search and traverse pi session history.

Sessions are JSONL files under ~/.pi/agent/sessions (or PI_CODING_AGENT_SESSION_DIR
/ sessionDir). Entries form a tree; the active branch is the parent chain from the
last line back to the root, matching SessionManager's leaf handling.

Commands: list, search, show. See SKILL.md for the agent workflow.
"""

import argparse
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta

ROLE_WEIGHT = {"user": 3.0, "assistant": 2.0, "custom": 2.0, "summary": 2.0, "tool": 1.0}
UNITS = {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}
SUMMARY_TYPES = ("compaction", "branch_summary")
ANSI_ESCAPE_RE = re.compile(
    r"(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)"
    r"|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]"
    r"|\x1b[\x40-\x5f]"
)
CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


def sanitize(text):
    if text is None:
        return ""
    if not isinstance(text, str):
        text = str(text)
    return CONTROL_RE.sub("", ANSI_ESCAPE_RE.sub("", text))


def fail(message):
    print(f"pi_sessions: {message}", file=sys.stderr)
    sys.exit(1)


def expand(path):
    return os.path.abspath(os.path.expanduser(path))


def agent_dir():
    return expand(os.environ.get("PI_CODING_AGENT_DIR") or "~/.pi/agent")


def read_session_dir_setting(path):
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    value = data.get("sessionDir") if isinstance(data, dict) else None
    return value if isinstance(value, str) and value.strip() else None


def session_root():
    env = os.environ.get("PI_CODING_AGENT_SESSION_DIR")
    if env:
        return expand(env)
    cwd = os.getcwd()
    for settings in (
        os.path.join(cwd, ".pi", "settings.json"),
        os.path.join(agent_dir(), "settings.json"),
    ):
        value = read_session_dir_setting(settings)
        if value:
            return expand(os.path.join(cwd, value))
    return os.path.join(agent_dir(), "sessions")


def find_files(root):
    if not os.path.isdir(root):
        return []
    files = []
    for base, _dirs, names in os.walk(root):
        for name in names:
            if name.endswith(".jsonl"):
                files.append(os.path.join(base, name))
    return sorted(files)


def load_entries(path):
    entries = []
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if isinstance(entry, dict):
                    entries.append(entry)
    except OSError as error:
        print(f"pi_sessions: skipping {path}: {error}", file=sys.stderr)
    return entries


def read_header(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for _, line in zip(range(10), handle):
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if isinstance(entry, dict) and entry.get("type") == "session":
                    return entry
    except OSError:
        pass
    return {}


def parse_iso(value):
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def activity_ts(entry):
    message = entry.get("message") or {}
    ts = message.get("timestamp")
    if isinstance(ts, (int, float)):
        return ts / 1000
    parsed = parse_iso(entry.get("timestamp"))
    return parsed.timestamp() if parsed else None


def content_text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for block in content:
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "text" and isinstance(block.get("text"), str):
            parts.append(block["text"])
        elif kind == "image":
            parts.append("[image]")
    return "\n".join(parts)


def session_meta(path, entries=None):
    entries = entries if entries is not None else load_entries(path)
    header = next((e for e in entries if e.get("type") == "session"), {})
    name = None
    first_user = ""
    last_activity = None
    for entry in entries:
        kind = entry.get("type")
        if kind == "session_info":
            name = (entry.get("name") or "").strip() or None
        elif kind == "message":
            message = entry.get("message") or {}
            role = message.get("role")
            if role in ("user", "assistant"):
                ts = activity_ts(entry)
                if ts:
                    last_activity = max(last_activity or 0, ts)
                if role == "user" and not first_user:
                    text = " ".join(content_text(message.get("content")).split())
                    if text:
                        first_user = text
    messages = len(numbered_entries(entries))
    header_dt = parse_iso(header.get("timestamp"))
    created = header_dt.timestamp() if header_dt else os.path.getmtime(path)
    session_id = header.get("id") or os.path.basename(path).rsplit("_", 1)[-1].replace(".jsonl", "")
    return {
        "path": path,
        "id": session_id,
        "cwd": header.get("cwd") or "",
        "name": name,
        "first_user": first_user,
        "created": created,
        "modified": last_activity or created,
        "messages": messages,
        "parent": header.get("parentSession"),
    }


def active_branch(entries):
    if not any("parentId" in entry for entry in entries):
        return entries  # version 1 linear sessions have no tree links
    by_id = {e["id"]: e for e in entries if isinstance(e.get("id"), str)}
    current = next((e for e in reversed(entries) if isinstance(e.get("id"), str)), None)
    branch, seen = [], set()
    while current is not None and current.get("id") not in seen:
        branch.append(current)
        seen.add(current.get("id"))
        parent = current.get("parentId")
        current = by_id.get(parent) if isinstance(parent, str) else None
    branch.reverse()
    return branch


def numbered_entries(entries, all_branches=False):
    sequence = entries if all_branches else active_branch(entries)
    result = []
    for entry in sequence:
        kind = entry.get("type")
        if kind == "message":
            if (entry.get("message") or {}).get("role") == "system":
                continue
            result.append(entry)
        elif kind in SUMMARY_TYPES:
            result.append(entry)
        elif kind == "custom_message":
            result.append(entry)
    return result


def label_map(sequence):
    labels = {}
    for entry in sequence:
        if entry.get("type") == "label":
            target = entry.get("targetId")
            if isinstance(target, str):
                labels[target] = entry.get("label")
    return {key: value for key, value in labels.items() if value}


def entry_text(entry):
    kind = entry.get("type")
    if kind in SUMMARY_TYPES:
        return "summary", (entry.get("summary") or "").strip()
    if kind == "custom_message":
        return "custom", content_text(entry.get("content")).strip()
    message = entry.get("message") or {}
    role = message.get("role")
    if role == "user":
        return "user", content_text(message.get("content")).strip()
    if role == "assistant":
        content = message.get("content")
        parts = []
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text":
                    parts.append(block.get("text") or "")
                elif block.get("type") == "toolCall":
                    parts.append(f"{block.get('name')} {flatten_arguments(block.get('arguments'))}")
        return "assistant", "\n".join(parts).strip()
    if role == "toolResult":
        return "tool", content_text(message.get("content")).strip()
    if role == "bashExecution":
        command = message.get("command") or ""
        output = message.get("output") or ""
        return "user", f"!{command}\n{output}".strip()
    if role in ("custom", "hookMessage"):
        return "custom", content_text(message.get("content")).strip()
    if role in ("branchSummary", "compactionSummary"):
        return "summary", (message.get("summary") or "").strip()
    text = content_text(message.get("content")).strip() or (message.get("summary") or "").strip()
    return (role if isinstance(role, str) and role else "?"), text


def flatten_arguments(value):
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return " ".join(f"{key}: {flatten_arguments(item)}" for key, item in value.items())
    if isinstance(value, list):
        return " ".join(flatten_arguments(item) for item in value)
    return "" if value is None else str(value)


def display_role(entry):
    kind = entry.get("type")
    if kind == "compaction":
        return "summary"
    if kind == "branch_summary":
        return "branch"
    if kind == "custom_message":
        return "custom"
    role = (entry.get("message") or {}).get("role")
    if not isinstance(role, str) or not role:
        return "?"
    if role == "toolResult":
        return "tool"
    if role == "bashExecution":
        return "user"
    if role in ("custom", "hookMessage"):
        return "custom"
    if role in ("branchSummary", "compactionSummary"):
        return "summary"
    return role


def parse_query(query):
    terms = []
    for quoted, bare in re.findall(r'"([^"]+)"|(\S+)', query):
        term = (quoted or bare).lower()
        if term:
            terms.append(term)
    return terms


def parse_time_arg(value, end=False):
    text = value.strip().lower()
    now = datetime.now()
    if text in ("today", "yesterday"):
        day = now.replace(hour=0, minute=0, second=0, microsecond=0)
        if text == "yesterday":
            day -= timedelta(days=1)
        return day.timestamp() if not end else (day + timedelta(days=1)).timestamp() - 1
    parts = re.findall(r"(\d+(?:\.\d+)?)([smhdw])", text)
    if parts and "".join(amount + unit for amount, unit in parts) == text:
        seconds = sum(float(amount) * UNITS[unit] for amount, unit in parts)
        return (now - timedelta(seconds=seconds)).timestamp()
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            parsed = datetime.strptime(text, fmt)
        except ValueError:
            continue
        if end and fmt == "%Y-%m-%d":
            parsed += timedelta(days=1)
            return parsed.timestamp() - 1
        return parsed.timestamp()
    fail(f"cannot parse time {value!r}; use 30m, 2h, 7d, 2w, or 2026-01-31")


def in_scope(meta, args):
    if getattr(args, "project", None) and args.project.lower() not in meta["cwd"].lower():
        return False
    if getattr(args, "here", False):
        here = os.getcwd().rstrip("/")
        if not (meta["cwd"] == here or meta["cwd"].startswith(here + "/")):
            return False
    if getattr(args, "since_ts", None) and meta["modified"] < args.since_ts:
        return False
    if getattr(args, "until_ts", None) and meta["modified"] > args.until_ts:
        return False
    return True


def fmt_dt(ts):
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")


def fmt_time(iso):
    parsed = parse_iso(iso)
    return parsed.astimezone().strftime("%H:%M") if parsed else "--:--"


def short_id(session_id):
    return session_id if len(session_id) <= 13 else session_id[:13]


def shorten_path(path):
    home = expand("~")
    return "~" + path[len(home):] if path == home or path.startswith(home + "/") else path


def one_line(text, width):
    text = " ".join(sanitize(text).split())
    return text if len(text) <= width else text[: width - 1] + "…"


def snippet(text, terms, width):
    text = sanitize(text)
    low = text.lower()
    positions = [low.find(term) for term in terms if term in low]
    position = min(positions) if positions else 0
    start = max(0, position - width // 3)
    end = min(len(text), start + width)
    start = max(0, end - width)
    body = " ".join(text[start:end].split())
    return ("…" if start > 0 else "") + body + ("…" if end < len(text) else "")


def cut(text, limit):
    text = sanitize(text)
    if len(text) <= limit:
        return text, False
    return text[:limit] + f"\n... [cut {len(text) - limit} of {len(text)} chars; raise --chars]", True


def resolve_ref(ref, root):
    if os.path.isfile(expand(ref)):
        return expand(ref)
    exact, prefix = [], []
    for path in find_files(root):
        base = os.path.basename(path)
        session_id = read_header(path).get("id") or ""
        stem = os.path.splitext(base)[0]
        uuid_part = base.rsplit("_", 1)[-1].replace(".jsonl", "")
        if base == ref or stem == ref or session_id == ref:
            exact.append(path)
        elif (session_id and session_id.startswith(ref)) or base.startswith(ref) or uuid_part.startswith(ref):
            prefix.append(path)
    candidates = sorted(set(exact)) if exact else sorted(set(prefix))
    if not candidates:
        fail(f"no session matches {ref!r} under {root}")
    if len(candidates) > 1:
        print(f"pi_sessions: ambiguous session ref {ref!r}:", file=sys.stderr)
        for path in candidates[:10]:
            print(f"  {read_header(path).get('id')}  {fmt_dt(os.path.getmtime(path))}  {path}", file=sys.stderr)
        sys.exit(2)
    return candidates[0]


def parse_msgs(spec, count):
    wanted = set()
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        match = re.fullmatch(r"(\d*)-(\d*)", part)
        if match and (match.group(1) or match.group(2)):
            start = int(match.group(1) or 1)
            end = int(match.group(2) or count)
        elif part.isdigit():
            start = end = int(part)
        else:
            fail(f"cannot parse --msgs {spec!r}; use 12, 12-18, 12-, -18, or 1,3,5-7")
        wanted.update(range(max(1, start), min(count, end) + 1))
    if not wanted:
        fail(f"--msgs {spec!r} selects nothing (session has {count} messages)")
    return wanted


def cmd_list(args, root):
    started = time.time()
    metas = []
    files = find_files(root)
    for path in files:
        entries = load_entries(path)
        if not entries:
            continue
        meta = session_meta(path, entries)
        if in_scope(meta, args):
            metas.append(meta)
    metas.sort(key=lambda item: -item["modified"])
    limit = args.limit if args.limit and args.limit > 0 else len(metas)
    print(f"{len(metas)} sessions in {root} (scanned {len(files)} files in {time.time() - started:.1f}s)")
    for index, meta in enumerate(metas[:limit], 1):
        title = meta["name"] or meta["first_user"] or "(no messages)"
        line = (
            f"[{index:>2}] {fmt_dt(meta['modified'])}  id={short_id(meta['id'])}  "
            f"msgs={meta['messages']:<4} {sanitize(shorten_path(meta['cwd']))}  {one_line(title, 60)}"
        )
        if args.paths:
            line += f"  path={sanitize(meta['path'])}"
        print(line)
    if len(metas) > limit:
        print(f"... {len(metas) - limit} more; --limit 0 for all")
    return 0


def cmd_search(args, root):
    terms = parse_query(args.query)
    if not terms:
        fail("empty query")
    files = [resolve_ref(args.session, root)] if args.session else find_files(root)
    current_file = expand(os.environ["PI_SESSION_FILE"]) if os.environ.get("PI_SESSION_FILE") else None
    started = time.time()
    sessions = []
    for path in files:
        entries = load_entries(path)
        if not entries:
            continue
        meta = session_meta(path, entries)
        if not in_scope(meta, args):
            continue
        labels = label_map(entries if args.all else active_branch(entries))
        scoped = numbered_entries(entries, args.all)
        hits = []
        for number, entry in enumerate(scoped, 1):
            role, text = entry_text(entry)
            if role is None or not text:
                continue
            if args.role and role != args.role:
                continue
            low = text.lower()
            if not all(term in low for term in terms):
                continue
            occurrences = sum(low.count(term) for term in terms)
            hits.append(
                {
                    "n": number,
                    "role": role,
                    "text": text,
                    "label": labels.get(entry.get("id")),
                    "score": ROLE_WEIGHT.get(role, 1.0) + min(occurrences, 5) * 0.1,
                }
            )
        if not hits:
            continue
        title = meta["name"] or meta["first_user"]
        bonus = 5.0 if title and all(term in title.lower() for term in terms) else 0.0
        top = sorted(sorted(hits, key=lambda hit: -hit["score"])[: args.hits], key=lambda hit: hit["n"])
        sessions.append({**meta, "messages": len(scoped), "hits": hits, "top": top, "score": sum(h["score"] for h in hits) + bonus})
    sessions.sort(key=lambda item: (-item["score"], -item["modified"]))
    elapsed = time.time() - started
    if not sessions:
        print(f"no matches for {' '.join(terms)!r} in {len(files)} sessions ({elapsed:.1f}s)")
        print("try fewer/different terms; --role user to match only prompts; --all to include abandoned branches")
        return 0
    limit = args.limit if args.limit and args.limit > 0 else len(sessions)
    total_hits = sum(len(item["hits"]) for item in sessions)
    branch = "all branches" if args.all else "active branch"
    print(f"{len(sessions)}/{len(files)} sessions, {total_hits} hits for {' '.join(terms)!r} ({branch}, {elapsed:.1f}s)")
    for index, item in enumerate(sessions[:limit], 1):
        title = item["name"] or item["first_user"] or "(no messages)"
        current = "  [current session]" if current_file and os.path.abspath(item["path"]) == current_file else ""
        print(
            f"[{index}] {fmt_dt(item['modified'])}  id={short_id(item['id'])}  msgs={item['messages']:<4}  "
            f"{sanitize(shorten_path(item['cwd']))}  score={item['score']:.1f}  {one_line(title, 55)}{current}"
        )
        for hit in item["top"]:
            mark = f" [{sanitize(hit['label'])}]" if hit["label"] else ""
            print(f"    m{hit['n']:<4} {sanitize(hit['role']):<9} {snippet(hit['text'], terms, args.chars)}{mark}")
        if len(item["hits"]) > len(item["top"]):
            print(f"    ... {len(item['hits']) - len(item['top'])} more hits; --hits N to show")
    if len(sessions) > limit:
        print(f"... {len(sessions) - limit} more sessions; --limit N to show")
    return 0


def render_read(entry, args):
    kind = entry.get("type")
    if kind in SUMMARY_TYPES:
        label = "compaction summary" if kind == "compaction" else "branch summary"
        text = f"[{label}]\n{(entry.get('summary') or '').strip()}"
        return cut(text, args.chars)
    if kind == "custom_message":
        return cut(content_text(entry.get("content")).strip() or "(empty)", args.chars)
    message = entry.get("message") or {}
    role = message.get("role")
    content = message.get("content")
    parts, hidden = [], []
    if role == "user":
        parts.append(content_text(content))
    elif role == "assistant":
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text":
                    parts.append(block.get("text") or "")
                elif block.get("type") == "thinking":
                    if args.thinking:
                        parts.append("[thinking]\n" + (block.get("thinking") or ""))
                elif block.get("type") == "toolCall":
                    if args.tools:
                        args_text = json.dumps(block.get("arguments"), ensure_ascii=False)
                        parts.append(f"[tool {block.get('name')}] {args_text}")
                    else:
                        hidden.append(str(block.get("name")))
    elif role == "toolResult":
        name = message.get("toolName") or "tool"
        text = content_text(content)
        if not args.tools:
            return sanitize(f"[{name} result: {len(text)} chars; add --tools to read]"), False
        parts.append(f"[{name} result]\n{text}")
    elif role == "bashExecution":
        command = message.get("command") or ""
        output = message.get("output") or ""
        parts.append(f"!{command}\n{output}".strip())
    elif role in ("custom", "hookMessage"):
        parts.append(content_text(content))
    elif role in ("branchSummary", "compactionSummary"):
        parts.append((message.get("summary") or "").strip())
    else:
        parts.append(content_text(content).strip() or (message.get("summary") or "").strip())
    text = "\n".join(part for part in parts if part).strip()
    if hidden:
        text += f"\n[{len(hidden)} tool call(s) hidden: {', '.join(hidden)}; add --tools]"
    return cut(text or "(empty)", args.chars)


def cmd_show(args, root):
    path = resolve_ref(args.ref, root)
    entries = load_entries(path)
    if not entries:
        fail(f"no readable entries in {path}")
    meta = session_meta(path, entries)
    sequence = entries if args.all else active_branch(entries)
    numbered = numbered_entries(entries, args.all)
    labels = label_map(sequence)
    print(f"session {sanitize(meta['id'])}  {sanitize(meta['name'] or '(unnamed)')}")
    print(
        f"  cwd={sanitize(meta['cwd'] or '(unknown)')}  created={fmt_dt(meta['created'])}  "
        f"messages={len(numbered)}  branch={len(sequence)}/{len(entries)} entries"
    )
    if meta["parent"]:
        print(f"  parent={sanitize(meta['parent'])}")
    print(f"  path={sanitize(path)}")
    print(f"  resume: pi --session {shell_quote(path)}")
    if args.all:
        print("  scope=all branches (default is the active branch)")
    if args.msgs:
        wanted = parse_msgs(args.msgs, len(numbered))
        cut_count = 0
        printed = 0
        for number, entry in enumerate(numbered, 1):
            if number not in wanted:
                continue
            role = display_role(entry)
            stamp = parse_iso(entry.get("timestamp"))
            when = stamp.astimezone().strftime("%Y-%m-%d %H:%M") if stamp else "?"
            print(f"\n--- m{number} {sanitize(role)} {when} ---")
            text, was_cut = render_read(entry, args)
            cut_count += was_cut
            print(text)
            printed += 1
        noun = "message" if printed == 1 else "messages"
        print(f"\n# {printed} {noun}; {cut_count} truncated at {args.chars} chars (--chars N to raise)")
        return 0
    limit = args.limit if args.limit and args.limit > 0 else len(numbered)
    ordinals = {id(entry): number for number, entry in enumerate(numbered, 1)}
    shown = 0
    for entry in sequence:
        number = ordinals.get(id(entry))
        if number is None:
            event = event_line(entry) if args.events else ""
            if event:
                print(f"    --- {sanitize(event)}")
            continue
        if shown >= limit:
            break
        role, text = entry_text(entry)
        label = labels.get(entry.get("id"))
        summary = one_line(text, 110) if text else "(empty)"
        if entry.get("type") == "compaction":
            summary = "[compaction] " + summary
        elif entry.get("type") == "branch_summary":
            summary = "[branch] " + summary
        mark = f"  [{sanitize(label)}]" if label else ""
        print(f"m{number:<4} {sanitize(role):<9} {fmt_time(entry.get('timestamp'))}  {summary}{mark}")
        shown += 1
    if len(numbered) > limit:
        print(f"... {len(numbered) - limit} more messages; read with --msgs A-B, or --limit 0 for all")
    return 0


def event_line(entry):
    kind = entry.get("type")
    if kind == "model_change":
        return f"model {entry.get('provider')}/{entry.get('modelId')}"
    if kind == "thinking_level_change":
        return f"thinking {entry.get('thinkingLevel')}"
    if kind == "session_info":
        return f"name {entry.get('name')!r}"
    if kind == "label":
        return f"label {entry.get('label')!r} on {entry.get('targetId')}"
    if kind == "context_edit":
        return f"context edit of {entry.get('targetId')}"
    if kind == "custom":
        return f"custom {entry.get('customType')}"
    if kind in ("session", "message"):
        return ""
    return kind or "?"


def shell_quote(value):
    return "'" + value.replace("'", "'\\''") + "'"


def main():
    parser = argparse.ArgumentParser(
        prog="pi_sessions.py",
        description="Search and traverse pi session history. Put --root before the subcommand.",
    )
    parser.add_argument("--root", help="session root (default: env/settings, else <agent-dir>/sessions)")
    sub = parser.add_subparsers(dest="command", required=True)

    list_parser = sub.add_parser("list", help="recent sessions with name, project, and date")
    list_parser.add_argument("--project", help="substring of the session cwd")
    list_parser.add_argument("--here", action="store_true", help="sessions started in this directory or below")
    list_parser.add_argument("--since", help="30m, 12h, 7d, 2w, or 2026-01-31")
    list_parser.add_argument("--until", help="same forms as --since; date-only includes the whole day")
    list_parser.add_argument("--limit", type=int, default=20, help="0 = all (default 20)")
    list_parser.add_argument("--paths", action="store_true", help="print full session file paths")

    search_parser = sub.add_parser("search", help="find matching messages across sessions")
    search_parser.add_argument("query", help='words (all must match); "quoted phrase" for exact text')
    search_parser.add_argument("--session", help="search only one session (id prefix, filename, or path)")
    search_parser.add_argument("--role", choices=["user", "assistant", "tool", "summary", "custom"], help="only this role")
    search_parser.add_argument("--project", help="substring of the session cwd")
    search_parser.add_argument("--here", action="store_true", help="sessions started in this directory or below")
    search_parser.add_argument("--since", help="30m, 12h, 7d, 2w, or 2026-01-31")
    search_parser.add_argument("--until", help="same forms as --since; date-only includes the whole day")
    search_parser.add_argument("--limit", type=int, default=8, help="sessions to show, 0 = all (default 8)")
    search_parser.add_argument("--hits", type=int, default=2, help="hits per session (default 2)")
    search_parser.add_argument("--chars", type=int, default=160, help="snippet width (default 160)")
    search_parser.add_argument("--all", action="store_true", help="include abandoned branches")

    show_parser = sub.add_parser("show", help="outline a session, or read a message range")
    show_parser.add_argument("ref", help="session id prefix, filename, or path")
    show_parser.add_argument("--msgs", help="read a range: 12, 12-18, 12-, -18, 1,3,5-7")
    show_parser.add_argument("--chars", type=int, default=2500, help="chars per message (default 2500)")
    show_parser.add_argument("--tools", action="store_true", help="show tool calls and tool result content")
    show_parser.add_argument("--thinking", action="store_true", help="show thinking blocks")
    show_parser.add_argument("--limit", type=int, default=150, help="outline lines, 0 = all (default 150)")
    show_parser.add_argument("--all", action="store_true", help="include abandoned branches")
    show_parser.add_argument("--events", action="store_true", help="mark model/thinking/name/label/custom entries")

    args = parser.parse_args()
    root = expand(args.root) if args.root else session_root()

    if getattr(args, "since", None):
        args.since_ts = parse_time_arg(args.since)
    if getattr(args, "until", None):
        args.until_ts = parse_time_arg(args.until, end=True)

    if args.command == "list":
        return cmd_list(args, root)
    if args.command == "search":
        return cmd_search(args, root)
    return cmd_show(args, root)


if __name__ == "__main__":
    sys.exit(main())
