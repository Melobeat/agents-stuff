---
name: skill-authoring
description: Create, audit, validate, and improve Agent Skills (SKILL.md folders) — turn a workflow or conversation into a skill, write one from scratch, review or fix an existing skill, make a skill trigger more reliably, or test a skill's output. Use when the user mentions skills, SKILL.md, frontmatter, skill descriptions, or trigger testing, or when the same instructions, conventions, or scripts keep being repeated across sessions, even if they do not say "skill." Do not use for one-off project conventions (use AGENTS.md), new executable integrations (use an extension), or a short prompt template.
---

# Skill authoring

A skill is a folder containing `SKILL.md` plus optional `references/`, `scripts/`, and `assets/`. It teaches an agent something it would not reliably know on its own: a workflow, project conventions, gotchas, or a tested tool. Good skills are grounded in real work, lean, and tested against realistic prompts — not generic advice.

## Core stance

- **Add only what the agent lacks.** If a capable model would get it right without the instruction, cut it.
- **Ground it in real expertise.** Use actual commands, schemas, failure modes, and corrections, not "best practices."
- **One coherent job.** Narrow enough to trigger precisely, broad enough to be useful on its own.
- **Progressive disclosure.** `SKILL.md` carries the workflow; details live in files the agent opens only when needed.
- **Explain why.** Reasoning beats MUST lists for judgment calls; be prescriptive only where the task is fragile.
- **Test with real prompts.** A skill that has not been run on realistic input is a draft.

## When a skill is the right tool

Create one when the knowledge is reusable, non-obvious, and too large for a prompt. Prefer something else when:

- The task is one-off, or the context is specific to one project — put it in `AGENTS.md`.
- A linter, formatter, test, or script can enforce the rule mechanically.
- The behavior needs a new executable integration point; that is an extension, not a skill.
- A short prompt template would do. Do not add a folder and metadata for one paragraph.

If the user asks for a skill but a simpler artifact would work, say so and propose the simpler option.

## Workflow

Track progress with this checklist:

- [ ] 1. Locate the skill and read existing material
- [ ] 2. Capture intent and constraints
- [ ] 3. Research similar skills and primary sources
- [ ] 4. Choose the shape and name
- [ ] 5. Get outline approval, then draft
- [ ] 6. Validate and fix
- [ ] 7. Test with realistic prompts
- [ ] 8. Iterate based on evidence
- [ ] 9. Install and report

### 1. Locate the skill

- **New skill:** choose the final install location. Personal skills usually go in `~/.agents/skills/<name>/`; project skills in `.agents/skills/<name>/`. Draft and test in a workspace copy outside every discovery root (for example `<name>-workspace/<name>/`), then copy it into place at the end. Ask if the location is unclear.
- **Existing skill:** read `SKILL.md` and every file it references before changing anything. Preserve its name unless the user asks for a rename. Keep the installed skill untouched: copy it to a workspace outside every discovery root (for example `<name>-workspace/<name>/`) and edit/test that copy. Save the original as `<name>-workspace/skill-snapshot/<name>/` if you need an old-version baseline later.
- **"Turn this into a skill":** mine the conversation first. Extract the steps that worked, corrections the user made, input/output formats, commands, and edge cases. Ask only for gaps.

### 2. Capture intent

Ask only what you cannot infer. Keep it to 3–5 high-value questions:

- What should the agent be able to do after loading this skill?
- What user requests or situations should trigger it? What should *not*?
- What does good output look like — format, constraints, examples?
- What does the agent need that it cannot infer: commands, paths, APIs, conventions, gotchas?
- Is there existing material (docs, runbooks, transcripts, code) to ground this in?

If the user is exploring, propose a scope and ask them to react instead of interrogating them.

### 3. Research

- Look for similar skills and official documentation. Check local skill collections, GitHub, and agentskills.io when relevant.
- Read project artifacts: README, configs, scripts, runbooks, recent diffs, issue comments.
- Prefer primary sources and real examples over generic blog advice.
- Summarize what you found and how it changes the design. Do not dump research into the skill.

### 4. Choose the shape

- **Name:** lowercase letters, digits, hyphens; at most 64 characters; match the folder name; no leading, trailing, or consecutive hyphens.
- **Single file:** when the whole skill fits comfortably (roughly under 200 lines) and needs no scripts.
- **`references/`:** when detail is large or only needed sometimes. Tell the agent *when* to read each file.
- **`scripts/`:** when logic is repeated, fragile, or needs deterministic output. Test the script directly.
- **`assets/`:** templates or output files the agent copies or fills.
- Keep `SKILL.md` under roughly 500 lines / 5,000 tokens / 20,000 bytes. Split by task phase or variant (for example, one reference per cloud provider), not by arbitrary topic.

### 5. Get outline approval, then draft

Before writing files, show a one-screen outline and wait for the user's OK:

```text
Name:
Description:
Files:
Workflow (5–8 steps):
Test prompts (2–3):
```

**Description:** what it does + when to use it, under 1,024 characters. Put all "when to use" information here. Read `references/descriptions.md` for the formula, examples, and trigger testing.

**Body:**

- Start with the shortest path to a correct result.
- Use imperative steps. Explain *why* where judgment matters.
- Include one strong example rather than several weak ones.
- Add a `## Gotchas` section for environment facts that defy reasonable assumptions.
- Add a validation step: a script, checklist, or reference to check work before finishing.
- Reference bundled files with relative paths and a condition for opening them.
- Prefer a default over a menu; mention alternatives as escape hatches.
- Use exact commands where order or format is fragile.

### 6. Validate and fix

From this skill's directory, run:

```bash
python3 scripts/validate_skill.py <path-to-skill>
```

Resolve errors. Warnings are judgment calls; fix structural ones (broken links, overlong body) unless there is a reason not to. Re-run until clean or the remaining warnings are understood. The validator checks Markdown links, reference definitions, and inline code paths; raw HTML `href`/`src` attributes are not scanned. Use `--json` for machine-readable output and `--strict` to fail on warnings.

If the official `skills-ref` CLI is available, `skills-ref validate <path-to-skill>` is an optional cross-check; the bundled validator covers the same portable checks offline.

Before sharing, check the skill for secrets, tokens, and personal paths. Audit bundled scripts, dependencies, network calls, and instructions; it should do what its description says and nothing surprising.

### 7. Test with realistic prompts

Pick 2–3 prompts a real user would type, including one edge case. For each:

- Run it in a fresh context with only the workspace copy loaded. Pass `--no-skills` so auto-discovered skills cannot interfere, and `--skill <workspace-copy>` for the copy you are testing.
- Check whether the skill loaded and whether the output met the success criteria.
- If quality is subjective, ask the user to review the output instead of inventing assertions.

A quick pi run:

```bash
pi -p --no-session --no-skills --mode json --skill <workspace-copy> -- "the realistic prompt"
```

For objective skills, compare with and without the skill when cheap. Keep results in `<skill-name>-workspace/iteration-N/`. Do not build a full benchmark unless the user wants one. Read `references/testing.md` when you need the detailed recipe, eval schema, or grading guidance.

### 8. Iterate based on evidence

Fix the skill, not the test:

- **Missing trigger:** broaden or clarify the description, and add indirect contexts.
- **False trigger:** add boundaries and near-miss exclusions.
- **Wrong steps:** simplify, add a gotcha, or read the transcript to find where the agent went astray.
- **Ignored instruction:** make it more specific or explain why it matters.
- **Same helper written repeatedly:** bundle it in `scripts/`.
- **Agent wastes time:** remove instructions that do not apply to the current task.

Cut instructions that are not pulling their weight. Generalize from failures; do not add keywords from individual prompts. Re-run the tests after changes.

### 9. Install and report

- Copy the tested skill from the workspace to its final install path, replacing any old installed version only now.
- Confirm the final path and that `SKILL.md` is discoverable.
- Tell the user how to invoke it (`/skill:<name>`) and that `/reload` picks up edits in an active session.
- Report: path, description, files created, validation status, what was tested, and known gaps.
- For project skills, mention that project trust may be required. If the project keeps an `AGENTS.md`, add a one-line pointer naming the skill and when to use it.

## Improving or auditing an existing skill

1. Read the whole skill and every file it references.
2. Run the validator and note errors and warnings.
3. Check the description against real user prompts; look for under- and over-triggering.
4. Check the body for generic filler, duplicated references, stale paths, undocumented scripts, missing gotchas, overlong sections, and instructions the agent cannot act on.
5. Check bundled files for secrets, tokens, and personal paths; audit scripts, dependencies, network calls, and instructions.
6. Present findings as a short prioritized list before editing: must-fix / should-fix / optional.
7. Ask whether to apply edits or only report. Preserve the name and existing behavior unless asked. Work in a workspace copy outside every discovery root; keep the installed skill untouched until re-validation and re-testing pass.
8. Re-validate and re-test the workspace copy after edits, then install it over the old version.

## Description tuning

When the skill exists but does not trigger reliably, read `references/descriptions.md`. Build 15–20 realistic queries, including near-misses, then run them in fresh sessions. For a batch check, use the bundled script:

```bash
python3 scripts/check_trigger.py queries.json --skill <workspace-copy> --runs 3
```

Revise generally. Do not stuff in keywords from failed queries. Keep the description within the length limit.

## Gotchas

- **Generic skills fail.** If the body could have been written without the user's context, it probably is not worth loading.
- **The description is the routing signal.** A perfect body with a vague description never activates.
- **Do not duplicate.** If a reference file repeats `SKILL.md`, cut one copy.
- **Do not over-prescribe.** Long MUST lists make agents brittle; explain the reason and give a default.
- **Scripts must be non-interactive.** No prompts, no TTY assumptions. Accept flags, environment variables, or stdin; support `--help`; send diagnostics to stderr.
- **Do not overfit.** Two test prompts are examples, not the target population.
- **Do not ship an untested skill.** At minimum, load it and try one realistic prompt.
- **Name/folder mismatch** breaks portability even when pi tolerates it.
- **Project-specific facts** belong in the skill only when they are part of the reusable workflow; otherwise put them in `AGENTS.md`.
- **Do not edit installed skills in place.** A skill inside a discovery directory can be loaded half-edited and contaminate baseline runs; edit and test a workspace copy outside discovery roots.
- **Skills are executable instructions.** Treat unfamiliar or project skills like code: review them before trusting them. In some clients, metadata such as `allowed-tools` grants broad permissions; keep bundled scripts, dependencies, and network calls explicit.

## References

- `references/patterns.md` — template, scoping, instruction patterns, script design, and anti-patterns. Read before drafting a non-trivial skill.
- `references/descriptions.md` — description formula and trigger-testing loop. Read when writing or tuning the description.
- `references/testing.md` — pi test recipes, eval schema, and grading. Read when output quality needs verification.
