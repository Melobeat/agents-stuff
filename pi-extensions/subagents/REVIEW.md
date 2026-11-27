# subagents review

> **Historical record.** Most findings below were fixed after this review: fork
> projection, project trust, child built-ins, compaction-safe result detection,
> prompt expansion, resume/`send` semantics, the bash writer lock, and direct
> `isError` returns. See `README.md` for current behavior. The startup timeout
> and completion-retention gaps were fixed in the follow-up implementation
> below. MCP process lifetime for children that can reach MCP tools remains an
> operational cost, not a correctness gap.

Implementation follow-up: the open items above were implemented together with
reusable agent definitions, child-initiated questions, stall detection, and
opt-in nesting. Startup is now covered by a timeout and the parent abort
signal, completion notifications are retained and retried, combined output has
its own budget, writers acquire a concurrency slot before the write lock, fork
keeps assistant text when it drops an unpaired call, failed fork resumes keep
the previous report, and child usage/model selection is documented and tested.
See `README.md` for current behavior and `tests/` for coverage.

Scope: `~/.pi/agent/extensions/subagents/` (`index.ts`, `manager.ts`, `child.ts`, `config.ts`, `prompts.ts`, `ui.ts`, `format.ts`, `validate.ts`, `types.ts`, `tests/`).
Review method: full source read, pi extension/SDK/session docs and type declarations, local tests. No files were changed.

Verification: `node --test tests/*.test.ts` passes 22/22. The tests cover pure formatting, prompts, and validation only; `manager.ts` and `child.ts` are untested.

## Summary

The queue, concurrency, abort, timeout, background-notification, and tool-validation design is strong. The highest-value fixes are:

1. `fork: true` builds structurally invalid and incomplete context.
2. Child sessions bypass the parent’s project-trust decision.
3. Children inherit tool names they cannot load (`codemode`, `tool_search`, MCP).
4. Auto-compaction can corrupt result detection.
5. Resume/steer messages can execute commands or expand templates.

## High

### 1. `fork` produces structurally invalid and incomplete context

Where: `manager.ts:399-406`, `child.ts:36-38`, `child.ts:46-50`

Three problems in one path:

- **Dangling tool call.** The fork snapshot is taken inside the `subagent` tool call. The parent transcript likely ends with the assistant message containing the in-flight `subagent` tool call and no matching tool result. That unpaired call is copied into the child.
- **Dropped context.** `buildContextEntries()` returns compaction, `custom_message`, `branch_summary`, and `context_edit` entries alongside messages. Filtering to `entry.type === "message"` drops all of them. A fork of a compacted session loses pre-compaction history, and a redaction/context edit is not applied.
- **Wrong system prompt.** `systemPromptOverride` reuses `run.parentSystemPrompt`, which advertises the parent’s tools (including `subagent`) and the `<subagents>` policy while the child has a filtered tool set. The prompt and executable tools disagree.

Fix:

- Derive the fork from `ctx.sessionManager.buildSessionContext().messages`; this applies compaction and context edits.
- Drop `role === "system"` messages.
- Drop trailing assistant messages whose tool calls have no matching tool results, and orphan trailing tool results.
- Use `appendSystemPromptOverride` for the child brief so the child’s prompt is built from its real tool set.
- Add tests for a fork taken during a tool call, a compacted parent, and a parent with context edits.

### 2. Child sessions bypass the parent’s project-trust decision

Where: `child.ts:30-43`

`createChildSession()` constructs a new `DefaultResourceLoader` and `SettingsManager` with the default `projectTrusted = true`, then calls `loader.reload()` without `resolveProjectTrust`. An untrusted checkout can load project settings, project extensions, and packages in the child even when the parent refused them. That is an in-process path to execute repo-controlled code.

Fix:

- Create the child settings manager with `SettingsManager.create(run.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() })`, or share the parent’s manager.
- Pass `resolveProjectTrust` to `loader.reload()`.
- Consider a config that limits which user/project extensions load in children at all.

### 3. Children inherit tool names they cannot load

Where: `child.ts:52-73`, `validate.ts:34-42`

`resolveTools()` copies names from `pi.getActiveTools()`, but child sessions load file-based extensions only. The CLI built-ins `codemode`, `tool_search`, and MCP are not loaded because the child’s `DefaultResourceLoader` receives no built-in `extensionFactories`.

In this session `codemode` is active, so a `worker` inherits `codemode`. The child then only appends a warning:

```
Tools unavailable in child session: codemode
```

The model may try to use a tool that does not exist.

Fix:

- Either add `createCodemodeExtension()`, `createToolSearchExtension()`, and `createMcpExtension()` to the child loader, or filter unsupported tools and fail the spec early with a clear message.
- Add a config switch for which built-ins and extensions children may load.
- Add a test that resolves a parent tool list containing an unavailable tool and asserts the intended behavior.

## Medium

### 4. Auto-compaction can turn a successful run into “Child produced no assistant response”

Where: `manager.ts:605-626`

`startIndex = session.messages.length` is captured before `prompt()`. If the child auto-compacts during the run, `session.messages` is rebuilt from the projection and can shrink below `startIndex`. Then:

- `slice(startIndex)` is empty
- `lastAssistant()` returns `undefined`
- the run is marked `failed` with “Child produced no assistant response”
- `run.summary.output` is overwritten with `""`

Fix:

- Use `session.getLastAssistantText()`, or derive the result from the `message_end`/`turn_end` events already handled in `handleChildEvent()`.
- Do not derive completion from a pre-run array index.
- Add a test that simulates a shrinking message array.

### 5. Resume/steer messages can execute extension commands or expand templates

Where: `manager.ts:612`, `manager.ts:840`

`session.prompt()` defaults to `expandPromptTemplates: true`. A `subagent_control send` message beginning with `/` can run a child extension command or be rewritten by a skill/template. `steer()` expands skills/templates and throws for extension commands.

The initial task prompt is wrapped in `<task>...</task>`, so this mainly affects `send`, resume, and steering messages.

Fix:

- Pass `{ expandPromptTemplates: false }` to `prompt()`.
- For steering use `session.sendUserMessage(message, { deliverAs: "steer", expandPromptTemplates: false })`.

### 6. `send` on a completed run is fire-and-forget

Where: `manager.ts:844`

`control("send")` returns `"Resuming..."` before the resumed run starts and before it can fail. `completeRun()` only notifies for background runs, so a foreground resume failure is silent.

Fix:

- Either await the resumed run and return its status/error in `ControlDetails`, or send a completion message for foreground resumes too.
- Guard against two `send` calls racing the same resume. Add a per-run `settled: Promise<void>` or equivalent.

### 7. The writer lock does not cover `bash`

Where: `manager.ts:81-83`, `validate.ts:44-50`

`isWriter()` treats only `access: "write"` or `edit`/`write` tools as serialized writers. A read/background child with explicit `bash` can mutate files concurrently with a writer. The preamble says “keep commands non-mutating,” but that is advice, not enforcement.

This is consistent with the README’s “access is a tool preset, not a sandbox,” but it means the write lock does not actually serialize all writers.

Fix:

- Include `bash`/`powershell` in `isWriter`, or
- Reject background `bash` by default and require an explicit opt-in, or
- Document that `bash` runs bypass the writer lock.

## Low / polish

### 8. `isError` is smuggled through a global `tool_result` handler

Where: `index.ts:154-158`

`spawn()` and `control()` already know when they failed, but return only `details.isError`. The handler patches `isError: true` afterward. This is order-dependent with other extensions’ `tool_result` handlers and hides the failure from the tool result API.

Fix:

- Return `{ content, details, isError: true }` directly from `spawn()`/`control()`.
- Delete the `tool_result` handler.
- Widen the return type to `AgentToolResult<SubagentDetails>`.

### 9. Typed boundaries are erased with `as any`

Where: `child.ts:48`, `child.ts:55-56`, `manager.ts:406`, `index.ts:184`, `index.ts:219`

Use the exported types:

- `parentModel: Model<any> | undefined`
- `parentThinkingLevel: ThinkingLevel`
- `forkMessages: AgentMessage[]` or the exact `appendMessage()` union
- `handleChildEvent(run: Run, event: AgentSessionEvent, ...)`
- `(entry as any).message` → `if (entry.type === "message") entry.message`

This would have surfaced the fork bug through the session-entry discriminant.

### 10. Prompt duplication and pi prompt features

Where: `index.ts:145-151`

The delegation policy is repeated in:

- the tool `description`
- `promptSnippet`
- `promptGuidelines`
- the `<subagents>` system-prompt section

Consolidate to one or two places. Use `event.systemPromptOptions.selectedTools` rather than `pi.getActiveTools()` for the section guard, and namespace the section key to avoid collisions.

### 11. UI and helper polish

- `RunViewer` ignores the injected `keybindings`; use `keybindings.matches()` and `keyHint()` for the footer instead of hardcoded `m`/`x`/`Esc`.
- `formatToolCall()` could use pi’s `formatReadLineRange()` for read ranges.
- `process.env.HOME` → `os.homedir()`.
- `getAllAssistantText()` is unused.
- `truncateChars()` slices code units and can split surrogate pairs; pi’s `truncateHead()` handles lines/bytes.
- `parentThinkingLevel` is typed `string`; use `ThinkingLevel`.
- `formatToolCall()` assumes `args.path`; pi’s read tool now uses `path`, and other tools may use `file_path`. Keep both, but centralize the fallback.

### 12. Test gap

The 22 pure tests are good, but `manager.ts` and `child.ts` have no coverage. Add tests for:

- spawn of multiple tasks with `maxConcurrent`
- queued cancel before start
- cancel while running
- abort propagation from the parent signal
- background completion notification and `wait` collection
- resume after completion
- fork construction during a tool call
- compacted parent fork
- parent project trust
- unavailable child tools
- prompt expansion disabled for resume/steer

## Pi API opportunities

- `defineTool()` plus `Static<typeof schema>` for both tool definitions; removes most `as any`.
- `AgentToolResult.usage` if child token/cost usage should count toward parent totals.
- `buildSessionContext()` for fork; it applies compaction, custom messages, and context edits.
- `SettingsManager` with `projectTrusted` for child sessions.
- `createCodemodeExtension()`, `createToolSearchExtension()`, `createMcpExtension()` for child built-ins.
- `session.getLastAssistantText()` and `AgentSessionEvent` for robust result tracking.
- `session.sendUserMessage(..., { deliverAs: "steer", expandPromptTemplates: false })`.
- `formatReadLineRange()`, `truncateHead()`, `os.homedir()`.
- Injected `keybindings` / `keyHint()` for custom UI.

## Open questions

1. Is child isolation meant to be a security boundary or just a context/tool budget? This determines how aggressively to constrain project extensions and trust.
2. Should children load `codemode`, `tool_search`, MCP, and all user extensions, or a minimal safe toolset?
3. Should child usage count toward the parent session’s token/cost totals? If yes, foreground vs background needs a delta strategy.
4. Should background `bash` remain allowed? If yes, should it participate in the writer lock, or is concurrent mutation acceptable?
5. Is `fork: true` supposed to reproduce the parent’s projected context (compaction, custom messages, redactions), or only the visible transcript? Projected context is the safer default.
6. Should a parent abort also cancel background runs, or is surviving the parent turn intentional? The current behavior is documented; confirm it is desired.
