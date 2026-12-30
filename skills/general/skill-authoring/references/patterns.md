# Skill patterns

Use this reference when shaping a skill or deciding what belongs in `SKILL.md`, `references/`, `scripts/`, or `assets/`.

## Minimal template

```markdown
---
name: <folder-name>
description: <What it does>. Use when <specific situations, including indirect ones>.
---

# <Title>

<One or two sentences: the core approach and why it works.>

## Workflow

1. <First action>
2. <Next action>
3. <Validation step>

## Gotchas

- <Environment fact that defies a reasonable assumption>

## Output format

<Short template or a pointer to a template in assets/.>
```

The frontmatter is the only part every client must parse. Keep it valid and portable; see below.

## Portable frontmatter

Required fields:

- `name` — at most 64 characters; lowercase letters, digits, and single hyphens; match the parent folder name.
- `description` — at most 1,024 characters; what the skill does plus when to use it (see `references/descriptions.md`).

Optional portable fields:

- `license` — license name or short reference.
- `compatibility` — at most 500 characters; environment or dependency requirements.
- `metadata` — map of string keys to string values for extra descriptive information.
- `allowed-tools` — space-separated tool list; clients interpret tool names and permission semantics differently.

Keep frontmatter to these fields unless a specific client extension is required. Non-core extensions (for example `disable-model-invocation`) are not portable; other clients may ignore or reject them. The validator warns on unknown fields but accepts `disable-model-invocation` as a known client extension without warning.

## Choose the shape

| Situation | Shape |
|---|---|
| One coherent workflow, comfortably under ~200 lines | Single `SKILL.md` |
| Detail only needed sometimes, or several variants | `references/` with conditional pointers |
| Repeated, fragile, or deterministic logic | `scripts/` |
| Output template or boilerplate to fill | `assets/` |
| Multiple domains or platforms | `references/<variant>.md`, selected from `SKILL.md` |

Keep `SKILL.md` under roughly 500 lines / 5,000 tokens / 20,000 bytes. If it grows, split by task phase or variant. Do not split into `intro.md`, `tips.md`, `notes.md` — that forces the agent to load several files for one job.

## Invocation mode

Default to model-invoked: the description stays in context so the agent can find the skill automatically.

- Use `disable-model-invocation: true` for a skill the human deliberately runs, such as a checklist, audit, or release playbook. It is hidden from automatic selection and adds no description load, but relies on the human remembering `/skill:<name>`. Keep the required `description`.
- Split into separate skills when one part should trigger automatically and another should be explicit-only, or when each part has its own trigger word.
- When user-invoked skills multiply, add a small model-invoked router that maps user intent to the right skill. Keep it a short index; do not add one for only a few skills.
- `disable-model-invocation` is not part of the portable frontmatter core; other clients may ignore it. Check the target client before relying on it.

## Scope

A skill should encapsulate one coherent unit of work, like a function. It should compose with neighboring skills without duplicating them.

- **Too narrow:** a skill for renaming one file type. The agent can already do that.
- **Too broad:** "all data engineering." The description cannot route precisely, and the body becomes a survey.
- **Good:** "query the warehouse and format the result as a report" — one job with a clear trigger and a clear output.

Useful tests:

- Can you say when it triggers in one sentence?
- Does it need another skill's output? Reference that skill by name instead of copying its instructions.
- Would a capable agent get this right without the skill? If yes, the skill may not be worth loading.

## Progressive disclosure

Three levels:

1. **Metadata:** `name` and `description`, always in context.
2. **Instructions:** the `SKILL.md` body, loaded when the skill activates.
3. **Resources:** files loaded or executed only when needed.

Rules that keep disclosure useful:

- Tell the agent *when* to open each file, not just that it exists: "Read `references/<topic>.md` if a request returns a non-2xx status."
- Keep references one level deep from `SKILL.md`. Avoid chains of references that require several reads to find the answer.
- Keep each reference focused. For files over ~300 lines, add a short table of contents.
- Scripts can run without loading their source. Document usage in `SKILL.md`; the agent does not need to read the implementation unless it is debugging.
- If a detail is needed on every run, put it in `SKILL.md`. If it is needed only in a branch, put it in a reference and state the branch condition.

## Writing instructions

### Match specificity to fragility

Give the agent freedom when several approaches are valid. Be prescriptive when order, format, or safety matters.

```markdown
<!-- Flexible: explain the goal and the constraints -->
Review the migration for data loss. Check that every dropped column is
either unused or backed up, and that the rollback path is tested.

<!-- Fragile: exact sequence, no improvisation -->
Run exactly this sequence:

    python scripts/migrate.py --verify --backup
    python scripts/migrate.py --apply

Do not reorder the steps or add flags.
```

### Explain why

Reasoning-based instructions survive context changes better than unexplained rules.

```markdown
<!-- Brittle -->
ALWAYS use UTC.

<!-- Better -->
Store timestamps in UTC. The reporting service assumes UTC and will
silently shift local timestamps by the server's offset.
```

Reserve MUST/NEVER for genuine invariants or destructive operations.

### Discipline skills

For behavior-enforcement skills (ordering rules, safety habits, style constraints), the agent often knows the rule and talks itself out of it. Match the exact failure you observed, and make the moment of temptation visible. Absolute rules are appropriate when the action is unsafe or fragile; still explain why when possible.

```markdown
## Red flags

- "This change is too small for tests." Write the failing test first.
- "I'll update the docs later." Update them in the same change.

| Rationalization | What to do instead |
|---|---|
| "This is a simple cleanup, no review needed." | Run the review before finishing. |
| "I'll check the output after the next change." | Check the output now; fix it before continuing. |
```

- **Failure-form matching:** quote the rationalization or behavior from a real transcript, not a generic warning.
- **Red flags:** list the thoughts or shortcuts that appear right before a violation, with the required action.
- **Rationalization table:** pair each common excuse with a short rebuttal and replacement action.
- **Pressure test:** check the rule under time, simplicity, or sunk-cost pressure; see `references/testing.md` for pressure-test design.

Do not add rationalization tables to ordinary workflow skills; they become noise the agent skips.

### Prune and frame instructions

Apply these checks to every sentence you draft:

- **No-op test:** ask what behavior changes if the sentence is removed, relative to the model's default. If nothing changes, delete the whole sentence; do not trim words. When unsure, run the document and compare.
- **Delete cached facts:** do not restate what the agent can cheaply inspect (file listings, command help, current values). Point to the environment or command instead.
- **Prompt the desired behavior:** describe what to do rather than what to avoid; prohibitions can drag the forbidden behavior into context. Keep a prohibition only as a hard guardrail or a discipline rule that cannot be stated positively.
- **End each step on a done-condition:** make it checkable, such as "all tests pass" or "the output has three sections." Vague bounds invite premature completion. Hide later steps only across a real context boundary.

```markdown
<!-- Before: prohibitions and vague bounds -->
Do not write vague assertions. Avoid making the report too long. Make sure everything is accurate.

<!-- After: positive actions and checkable bounds -->
For each assertion, name the observable output it checks. Use the three-section report template. Before finishing, re-read each number against the source CSV.
```

### Provide a default, not a menu

```markdown
<!-- Too many equal options -->
You can use pypdf, pdfplumber, PyMuPDF, or pdf2image.

<!-- Clear default with an escape hatch -->
Use pdfplumber for text extraction. For scanned pages that need OCR,
use pdf2image with pytesseract instead.
```

### Use one strong example

One complete, runnable example beats five fragments. Show the input, the command, and the expected output. If the skill supports multiple languages or platforms, put each variant in its own reference file instead of stacking examples in `SKILL.md`.

### Add gotchas

The highest-value section in many skills is a short list of environment facts that defy reasonable assumptions:

```markdown
## Gotchas

- The `users` table uses soft deletes. Add `WHERE deleted_at IS NULL`
  or deactivated accounts will appear in results.
- The user ID is `user_id` in the database, `uid` in auth, and
  `accountId` in billing. They are the same value.
- `/health` returns 200 while the web server is up even if the database
  is down. Use `/ready` for full service health.
```

Keep gotchas in `SKILL.md` where the agent reads them before acting. When you correct an agent mistake during testing, add the correction here.

### Add a validation loop

Instruct the agent to check its work and fix issues before finishing:

```markdown
## Editing workflow

1. Make the edits.
2. Run `python scripts/validate.py output/`.
3. If validation fails, read the error, fix the cause, and run it again.
4. Only finish when validation passes.
```

For batch or destructive work, use plan → validate → execute:

```markdown
1. Extract the current state to `plan.json`.
2. Write the intended changes to `changes.json`.
3. Run `python scripts/validate_changes.py plan.json changes.json`.
4. Fix and re-validate until clean.
5. Apply with `python scripts/apply_changes.py changes.json`.
```

The validation step is the important part: it checks the plan against a source of truth and gives the agent enough information to self-correct.

### Use checklists for dependent steps

A checklist helps when steps have gates or dependencies. Do not add one for a two-step task; it becomes noise.

```markdown
- [ ] 1. Inspect the form and list its fields
- [ ] 2. Map values to fields
- [ ] 3. Validate the mapping
- [ ] 4. Fill the form
- [ ] 5. Verify the output
```

### Provide output templates

When the agent must produce a specific structure, show the structure. Agents pattern-match against concrete templates more reliably than against prose descriptions.

Short templates can live inline. Longer or conditional templates belong in `assets/` with a pointer from `SKILL.md`.

## Script design

Bundle a script when the agent would otherwise reimplement the same logic, or when correctness matters more than flexibility.

- **Self-contained:** declare dependencies inline where the ecosystem supports it, or document the requirement in `compatibility` and `--help`.
- **Non-interactive:** never block on a TTY prompt. Accept flags, environment variables, or stdin; fail with guidance if required input is missing.
- **Helpful `--help`:** include a one-line purpose, arguments, options, examples, and exit codes.
- **Structured output:** write JSON, CSV, or TSV to stdout; send progress and warnings to stderr.
- **Actionable errors:** say what was wrong, what was expected, and what to try next.
- **Idempotent:** prefer "create if missing" over "create and fail on duplicate."
- **Safe by default:** support `--dry-run` for destructive or stateful operations; require explicit confirmation flags where appropriate.
- **Bounded output:** default to a summary or a reasonable limit; support `--output` or pagination for large results.
- **Meaningful exit codes:** distinguish usage errors, missing input, and runtime failures; document them in `--help`.
- **Invoke through the interpreter:** `python3 scripts/<script>.py`, `bash scripts/<script>.sh`, `node scripts/<script>.js`. Do not rely on executable bits.

Test the script directly before documenting it. If it needs a fixture, put the fixture in `assets/` or document how to create it.

## Anti-patterns

| Anti-pattern | Better |
|---|---|
| "Handle errors appropriately" | Name the errors, the expected behavior, and the recovery step |
| Explaining what a PDF, HTTP, or a migration is | Start with what the agent would not know |
| "Helps with X" description | What it does + when to use it + near-miss boundaries |
| One skill covering twenty domains | Split by domain or use variant references |
| A reference dump with no when-to-read guidance | Conditional pointers from `SKILL.md` |
| A script that prompts for input | Flags, environment variables, or stdin |
| Undeclared dependency | `compatibility`, `--help`, or an inline dependency block |
| Absolute paths to bundled files | Paths relative to the skill directory |

## Quality gate

Before calling a skill done, run the workflow checklist in `SKILL.md`; the validator and realistic test prompts are the final gates.
