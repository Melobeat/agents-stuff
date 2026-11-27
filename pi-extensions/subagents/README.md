# Subagents for pi

Model-authored subagents with isolated context, plus reusable markdown agent
definitions. The main model invents a bounded role or picks a saved definition,
gives each child a tool budget, and runs it foreground or in the background.

## Install

This is a local extension. Put `index.ts` in its own directory under
`~/.pi/agent/extensions/` (or a project's `.pi/extensions/`) and keep the other
files alongside it. Pi discovers it automatically; restart pi or run `/reload`
after changing the extension or its config.

## What the model sees

Root sessions get two tools:

- `subagent` — spawn one or more tasks. Each task has an inline spec:
  `agent` or `template`, `task`, required `context`, `access`, `tools`,
  `model`, `thinking`, `fork`, and `background`.
- `subagent_control` — `list`, `wait`, `send`, `cancel`, `answer`, or `agents`
  (root only: list bundled templates and loaded definitions).

A child session also gets `ask_parent`; a child whose definition has an
`agents` allowlist and is below `maxDepth` gets scoped `subagent` and
`subagent_control` tools for its own direct children. The root's delegation
policy is injected into the system prompt while `subagent` is active.

### Templates

| Template | Access | May spawn | Use |
|---|---|---|---|
| `scout` | read | — | Map code, trace data flow, return paths and symbols. |
| `worker` | write | `scout`, `reviewer` | Implement a bounded change and validate it. |
| `reviewer` | read | — | Review correctness, security, regressions, and tests. |
| `oracle` | read | — | Challenge assumptions and provide a second opinion. |

Templates are built-in presets, not pinned models. Definitions with the same
name override a template.

## Reusable agent definitions

Markdown files in:

- `~/.pi/agent/agents/*.md` (user)
- the nearest `<cwd>/.pi/agents/*.md` (project, only when the project is trusted)

Project definitions replace user definitions with the same name. A definition
with the name of a built-in template replaces that template.

```markdown
---
name: researcher
description: Web research with sources
model: opencode/deepseek-v4.1-flash
thinking: low
tools: read, grep, find, web_search
access: read
agents: scout, reviewer
---

You are a researcher. Return a short, sourced brief. Distinguish primary
sources from summaries, and list what you could not verify.
```

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Slug used by `agent: "name"`. Authoritative over the filename. |
| `description` | no | Routing hint; defaults to `Custom agent <name>`. |
| `tools` | no | Tool allowlist. Omitted means every parent tool (implies `access: write`); an explicit empty list means no tools (implies `access: read`). |
| `access` | no | `read` or `write`. Inferred from `tools` when omitted. |
| `model` | no | `provider/model` or a bare model id. Must be available to the parent session and allowed by `allowedModels`. |
| `thinking` | no | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `agents` | no | Names this agent may spawn. Empty/omitted means no nesting. `subagent_agents` is accepted as an alias. |

The body is the role prompt. Inline `role` is appended to it. Unknown keys,
invalid values, and unreadable files produce warnings and skip only that field
or file. Definitions are parsed with pi's YAML frontmatter parser, so quoted
values and YAML flow/block lists work. A definition's `tools` list is
authoritative: task `access` controls whether writes are allowed and whether the
run is serialized, but it does not expand the list. A task-level `tools` list
replaces it. A blank `tools:` key is treated like an omitted list.

## Examples

```json
{
  "tasks": [
    {
      "name": "auth-scout",
      "agent": "scout",
      "task": "Map the authentication flow. Return entry points, files, and risks.",
      "context": "Start at src/auth. The parent is preparing an OAuth refactor. Do not edit files.",
      "access": "read"
    },
    {
      "name": "test-review",
      "agent": "reviewer",
      "task": "Review the current diff for missing tests and regressions.",
      "context": "The diff is in the working tree. Focus on behavior changes.",
      "thinking": "low",
      "background": true
    }
  ]
}
```

A model-authored role still works and needs no files:

```json
{
  "tasks": [
    {
      "name": "api-check",
      "role": "You are an API compatibility reviewer.",
      "task": "Check the public routes for breaking changes.",
      "context": "Compare against the last release. Return findings with file:line."
    }
  ]
}
```

Foreground tasks block and return their reports. Background tasks return a
handle; the parent receives a completion message when they finish, and can use
`subagent_control({ action: "wait", id })` or `send` to continue the session.

## Child-initiated questions

A child can call `ask_parent({ question })` when it is genuinely blocked. The
run moves to `waiting`, the root receives a `subagent-question` message, and
the child pauses until the root answers:

```
subagent_control({ action: "answer", id: "<child-id>", message: "<answer>" })
```

`send` to a waiting child answers the question instead of steering. A question
times out after `questionTimeoutMs` (default 10 minutes) and the child receives
the timeout as a tool error. A stale answer notification is idempotent: if the
run already completed, `answer` reports that instead of failing.

A foreground child's question pauses the parent's `subagent` tool call, so the
root model cannot answer until that call returns. Answer it from `/subagents`,
or run agents that may need clarification in the background. A nested child's
question is routed to the root orchestrator rather than a blocked intermediate
parent; if the root is itself blocked in the outer foreground call, answer from
`/subagents`. Questions are data, not commands: prompt-template expansion is
disabled.

## Nesting

Nesting is opt-in per definition, not per model-authored role:

- Root tasks are depth 1; a child of a child is depth 2. `maxDepth` defaults to
  2 and is capped at 4.
- A child gets `subagent` and `subagent_control` only when its definition has a
  non-empty `agents` allowlist and `depth < maxDepth`.
- It may spawn only names in that allowlist. A child cannot request the
  orchestration tools explicitly in `tools`.
- A child's control tool can operate only on its own direct children.
- Nested background completions notify the immediate parent child; if that
  session is gone, they fall back to the root.
- Child questions always go to the root.

The built-in `worker` template may spawn `scout` and `reviewer`. A custom
`researcher` can allow `scout`, and so on.

## Rules the extension enforces

- Children cannot ask the user. They can ask the orchestrator with `ask_parent`.
- Child tools must be a subset of the parent's active tools, minus orchestration
  tools.
- `access: "read"` cannot include `edit` or `write`.
- Write-capable agents must run foreground. Background runs can opt into
  `bash`, but `edit`/`write` are rejected.
- A child that lists `bash` or `powershell` holds the same writer lock as
  `edit`/`write`, because shell commands can mutate files. Shell-capable
  children run one at a time with other writers.
- A writer takes the writer lock before a concurrency slot, so a writer waiting
  for the lock does not hold a slot. When no slot is free, a nested foreground
  run shares its blocked ancestor's concurrency slot: the ancestor is blocked in
  the spawn tool, so the descendant cannot deadlock against it. A background
  nested run never borrows a slot, and a background writer still waits for the
  lock, because its parent can finish first. Cancelling a writer that is waiting
  for the lock removes it from the queue.
- `fork: true` copies the parent's projected context after compaction and
  context edits, subject to `forkMaxTokens` (default 100k). It drops system
  messages, unpaired tool calls, and orphaned tool results, but keeps the
  assistant text that accompanied an in-flight call. A child's own system
  prompt is still built from its real tool set. Fresh context plus a written
  `context` brief is cheaper and usually better.
- A fork child's result is only ever text the child produced. If it never
  replies, the run reports `(no output)` rather than falling back to the last
  message in the copied parent transcript. A failed resume keeps the previous
  report rather than erasing it.
- Every run has a step budget (`maxTurns`, default 80), a wall-clock budget
  (`maxDurationMs`, default 15m), and a startup budget (`startupTimeoutMs`,
  default 30s). At about 80% of a budget the child is told to stop
  investigating and write its report; at 100% it is stopped with status
  `limit`, `timeout`, or `failed`. Startup time is covered by the startup
  timeout and the parent abort signal, and a late session is disposed.
- A run with no child events for `stallAfterMs` (default 2m) is marked
  `stalled` in the list, widget, and viewer. A pending question suppresses the
  stall state.
- Completed sessions stay addressable in memory, capped by `retainedSessions`.
  Nothing survives pi exit. Completion notifications that cannot be delivered
  are retained and retried with backoff, including across an uncollected-session
  eviction; a delivery failure does not discard the completion.
- A completion message wakes the parent with a new turn. Runs collected by
  `subagent_control wait` do not wake it. Cancelled runs do not notify. A resume
  started from `/subagents` also reports completion.
- `subagent_control send` on a completed run waits for the resumed run and
  returns its final status, so failures are not silent. That resume does not
  also send a completion message; a resume started from `/subagents` still does.
  Sends to a running child queue at its next turn boundary.
- Child usage is shown in the result details and UI, but it is not added to the
  parent session's token/cost totals.

## Model and thinking selection

Every child inherits the parent's model and thinking level unless the task or
its definition sets one. `model` accepts `provider/model` or a bare id, and is
resolved through the parent session's model registry. If the parent has scoped
models (`--models` / `enabledModels`), an override must be inside that set; the
scope is copied into child sessions so nested overrides honor it too. If
`allowedModels` in `subagents.json` is non-empty, the override must match one of
its glob patterns (`provider/*`, `*sonnet*`, a bare id, ...).

A model without configured credentials fails that task with a clear error
instead of silently falling back to the parent model. Definitions can pin a
cheap model for scouts and a stronger one for workers.

## UI

- A small live widget above the editor shows active and recently finished runs,
  including waiting and stalled states.
- `/subagents` opens a list; select a run to view its transcript.
  - `m` message a running child, answer a waiting child, or resume a completed
    one.
  - `x` stop a queued, running, or waiting child.
  - `Esc` (the configured `tui.select.cancel` key) closes the viewer; scroll
    keys follow the injected keybinding configuration.
- Foreground runs also stream into the tool result; expand with the normal tool
  expansion key. Reports in a parallel result share `maxCombinedChars` fairly,
  so later tasks keep a header and a truncated report instead of disappearing.
- Statuses are `queued`, `running`, `waiting`, `completed`, `failed`,
  `aborted`, `cancelled`, `timeout`, and `limit`. `limit` means the model-step
  budget ran out; the report may be incomplete.

## Config

Optional user config at `~/.pi/agent/subagents.json`:

```json
{
  "maxConcurrent": 4,
  "maxTasksPerCall": 8,
  "maxTurns": 80,
  "maxDurationMs": 900000,
  "forkMaxTokens": 100000,
  "retainedSessions": 20,
  "maxOutputChars": 30000,
  "maxCompletionChars": 8000,
  "maxCombinedChars": 120000,
  "maxDepth": 2,
  "stallAfterMs": 120000,
  "questionTimeoutMs": 600000,
  "startupTimeoutMs": 30000,
  "allowedModels": []
}
```

Values outside the supported ranges are clamped, non-numeric values fall back
to the default, and unknown keys are ignored. Every adjustment produces a
warning shown once at session start, so a typo is not silent. Ranges:
`maxConcurrent` 1-32, `maxTasksPerCall` 1-64, `maxTurns` 1-500,
`maxDurationMs` 1000-7200000, `forkMaxTokens` 1000-2000000,
`retainedSessions` 1-200, `maxOutputChars` 1000-1000000,
`maxCompletionChars` 200-100000, `maxCombinedChars` 1000-2000000,
`maxDepth` 1-4, `stallAfterMs` 10000-3600000,
`questionTimeoutMs` 10000-3600000, `startupTimeoutMs` 1000-300000.
`allowedModels` must be an array of strings; an empty array allows every model
available to the parent.

## Limitations

- No worktree or filesystem isolation: all children share the parent process and
  working directory. `access` and `tools` are presets, not a sandbox.
- No disk persistence: child sessions are in-memory and die with pi. A retained
  session can be resumed only while the parent process stays alive.
- Nesting stops at `maxDepth` (default 2). A nested child cannot ask its
  immediate parent directly; questions go to the root orchestrator.
- A waiting question holds its concurrency slot until answered or timed out.
- A nested completion queued into a parent child that is then evicted can be
  lost even though the queue retries failed deliveries; the root copy is only
  used when the parent session is already gone.
- `maxCombinedChars` is a target, not a hard cap: a tiny value still keeps a
  short report snippet per task instead of dropping bodies, so a result with
  many diagnostics can exceed it slightly.
- Child token/cost usage is displayed but not folded into the parent session's
  totals.

## Security notes

- `access` is a **tool preset, not a sandbox**. `bash` can write; it is only
  included when explicitly listed in `tools` or inherited by a write preset.
  Shell-capable children are serialized with writers, but a shell command can
  still do anything the parent process can.
- Project agent definitions are repo-controlled prompts. They load only when
  the parent session trusts the project. An untrusted project does not load
  project definitions, settings, extensions, or packages.
- Child sessions inherit the parent's project-trust decision.
- Children load the CLI's built-in `codemode` and `tool_search` extensions, so
  inherited tool names work. MCP servers connect only when the child can reach
  MCP tools (it has `codemode`, `tool_search`, or an explicit `mcp__*` tool).
  Each connected server is a process that lives as long as the retained
  session, so a read-only scout does not start one.
- Project-local extensions and context files load in the child through pi's
  normal resource loader when the project is trusted. The subagents extension
  itself is filtered out of children to prevent recursion; the child-scoped
  tool factory is kept because it is inline.
- Child sessions run in-process with in-memory session managers. They share the
  parent process and working directory.
- All children inherit the parent's model and thinking level unless overridden.
  `allowedModels` is the cost-control boundary.
- Children resolve providers through pi's normal auth/model configuration. A
  provider registered only at runtime by another extension may not be available
  to the child.

## Operational notes

- Codemode allows at most two workers **per pi process**, shared by the parent
  and every in-process child (`PI_CODEMODE_MAX_WORKERS` raises it). A write
  preset inherits `codemode`, so several concurrent workers can exhaust the
  pool; scripts wait up to 60 seconds and then fail. Raise the limit or lower
  `maxConcurrent` if that happens. Each worker may use up to 256 MB.
- In-process background runs die with the pi process. They are not durable: a
  process restart, or an OS that suspends and kills a backgrounded process,
  loses them. Keep long jobs in the foreground.
- A foreground child that asks a question blocks the parent's tool call. Use
  `/subagents` to answer, or run agents that may need clarification in the
  background.

## Tests

Pure unit tests:

```bash
cd pi-extensions/subagents   # from the repo root
npm test
# or: node --import ./tests/pi-modules.ts --test tests/*.test.ts
```

End-to-end foreground smoke test (uses your configured model, fails after
`PI_SMOKE_TIMEOUT` seconds, default 180):

```bash
./tests/smoke-foreground.sh
```

## Acknowledgements

The background completion and steering surface follows the lineage of pi's
bundled subagent example and the HazAT/amosblomqvist interactive-subagent
extensions. The reusable markdown definition format is compatible with pi's
bundled example. Nothing here is copied verbatim; the in-process queue,
budgets, fork projection, questions, and nesting are local designs.
