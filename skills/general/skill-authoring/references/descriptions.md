# Writing and tuning descriptions

The `description` field is usually the only part of a skill the agent sees before deciding whether to load it, so it carries the triggering burden: if it does not convey when the skill is useful, the body may never be read. Some clients hide descriptions in their initial skill list (Codex CLI since 0.176.0 shows only names and locations by default), so the skill name must carry task meaning too — prefer `write-release-notes` over `release`.

The commands below use pi. The loop is client-agnostic; substitute your agent's fresh-session command where needed.

## What a description must do

- Say **what the skill does** and **when to use it**.
- Match **user intent**, not the skill's internal implementation.
- Include concrete nouns, verbs, file types, and synonyms a user might type.
- Cover indirect cases: the user may not name the domain or the tool.
- State boundaries for likely near-misses.
- Stay within the length limit.
- Avoid summarizing the workflow; an agent may follow the summary instead of reading the body.

A useful shape:

```text
<What it does>. Use when <situations, intents, keywords, indirect cases>.
<Optional: boundaries, what it does not do, or when another skill is better>.
```

## Treat the description as a pointer

The description does not contain the skill; it routes the agent to it. Its wording, not its length, decides whether a task reaches the body.

- Front-load the strongest trigger: the noun, verb, file type, or symptom a user is most likely to type.
- Give each distinct branch of work one trigger phrase. Synonyms that rename the same branch are that branch written twice — pick the word users actually say.
- Describe the user's intent or symptom, not the skill's internal structure or a feature list.
- Keep one clause for what the skill does, then spend the space on when to use it. Major clients and specs expect both.
- Do not summarize the workflow; an agent may follow the summary instead of reading the body.
- Do not repeat identity or instructions the body already carries. A task-bearing name is a second pointer for clients that hide descriptions.

## Examples

Weak:

```yaml
description: Helps with PDFs.
```

Better:

```yaml
description: Extract text and tables from PDFs, fill PDF forms, and merge multiple PDFs. Use when the user mentions PDFs, forms, document extraction, or scanned documents, or needs to pull data out of a PDF, even if they do not say "PDF." Do not use for creating PDFs from scratch.
```

Weak:

```yaml
description: A skill for working with CSV files.
```

Better:

```yaml
description: Analyze CSV and tabular data — compute summary statistics, add derived columns, clean messy rows, and generate charts. Use when the user has a CSV, TSV, or Excel file and wants to explore, transform, or visualize it, even if they describe the task as "fixing my spreadsheet" or "making sense of this data" without naming CSV.
```

The better descriptions widen the trigger contexts while narrowing the capability to what the skill actually does.

## Build a trigger test set

A description is a routing rule, so test it like one. Create 15–20 realistic queries: 8–10 that should trigger the skill and 8–10 that should not.

```json
[
  {
    "query": "my manager sent me Q4 sales final v2.xlsx in downloads and wants a profit margin column; revenue is C and costs are D",
    "should_trigger": true
  },
  {
    "query": "update the formulas in my Excel budget spreadsheet",
    "should_trigger": false
  }
]
```

### Positive queries

Vary the phrasing and the amount of context:

- Formal and casual; abbreviations and occasional typos.
- Some name the domain directly; others describe the need without naming it.
- Terse prompts and context-heavy prompts with file paths, column names, and backstory.
- Single-step tasks and multi-step workflows where the skill is one part.
- Cases where another skill or tool is adjacent, but this skill should win.

The most useful positives are not obvious keyword matches. They are cases where the skill would help but the connection is not spelled out.

### Negative queries

The valuable negatives are near-misses: queries that share keywords or concepts with the skill but need a different capability.

For a CSV analysis skill:

- Weak negative: "Write a fibonacci function." It tests nothing.
- Strong negative: "I need to update the formulas in my Excel budget spreadsheet." It shares spreadsheet concepts but needs editing, not analysis.
- Strong negative: "Write a Python script that reads a CSV and uploads each row to Postgres." It involves CSV, but the job is database ETL.

Do not make negatives obviously irrelevant. They should create real ambiguity.

## Run the test

Use a fresh context for every query so previous runs do not influence the result.

### With pi

Always load the workspace copy explicitly and disable discovery so installed or neighboring skills cannot compete:

```bash
pi -p --no-session --no-skills --mode json --skill /path/to/workspace/<skill-name> -- "the query" > run.jsonl
```

The JSONL stream contains session events. A skill activation typically appears as a `tool_execution_start` event with `toolName` `"read"` and an `args.path` ending in `<skill-name>/SKILL.md`. Check the stream for that read, or inspect the transcript if the skill uses another mechanism.

Use the same model the user will use. Trigger behavior varies across models.

For a batch check, use the bundled script with the same workspace copy:

```bash
python3 scripts/check_trigger.py queries.json --skill /path/to/workspace/<skill-name> --runs 3
```

It runs each query in a fresh `pi -p` session with only the target skill loaded, detects whether the session read `SKILL.md`, and reports per-query trigger rates. Use `--dry-run` first to inspect the commands, and `--json` for a machine-readable summary. Each run is a full model call, so start with a small query set. By default the script omits `--thinking` so pi uses its configured level; pass `--thinking <level>` (for example `off`) to override it. A failed run fails its query rather than being skipped. Queries cannot start with `@` because pi treats that as a file argument.

Run each query 3 times and compute a trigger rate. A should-trigger query passes when its rate is at least the threshold (default 0.5); a should-not-trigger query passes when its rate is below it. Simple, one-step requests may not trigger any skill because the agent can handle them directly; prefer substantive prompts.

### Without automation

Run the query in a fresh session, then check whether the agent read `SKILL.md` or followed the skill's distinctive steps. Record the result manually. This is slower but sufficient for a first pass.

## Optimize the description

1. **Split the set** into train (~60%) and validation (~40%), keeping a proportional mix of positives and negatives. Keep the split fixed across iterations.
2. **Evaluate** the current description on both sets.
3. **Use only train failures** to guide changes. Keep validation results out of the revision step.
4. **Revise generally:**
   - Positives fail: broaden the scope, add indirect contexts or synonyms, or clarify the value.
   - Negatives fail: add boundaries, state what the skill does not do, or distinguish it from the adjacent capability.
   - Do not add exact keywords from failed queries. Find the general category they represent.
   - If incremental edits stall, try a structurally different description.
5. **Check the length** after every revision. Descriptions tend to grow past the length limit.
6. **Repeat** until the train set passes or improvement stops. About five iterations is usually enough.
7. **Select by validation pass rate**, not by which revision came last. An earlier description may generalize better.
8. **Sanity-check** with 5–10 fresh queries that were never part of the optimization set.

## Checklist

- [ ] What the skill does and when to use it are both present.
- [ ] Indirect triggers and synonyms are included.
- [ ] Near-miss boundaries are stated where ambiguity is likely.
- [ ] The strongest trigger is front-loaded; each distinct branch has one trigger phrase.
- [ ] The skill name carries task meaning for clients that hide descriptions.
- [ ] The description is within the length limit.
- [ ] It does not summarize the workflow in a way that replaces reading the body.
- [ ] It was tested on realistic queries, including near-misses.
- [ ] Revisions generalize; they are not keyword patches for individual failures.
- [ ] The final choice is based on held-out validation results.
