# Testing skills

A skill that has not been run is a draft. The workflow below is client-agnostic; the concrete commands use pi, so substitute your agent's fresh-session equivalent where needed. Testing answers two separate questions:

1. **Does it trigger?** See `references/descriptions.md` for the trigger-testing loop.
2. **Does it produce good output?** That is what this reference covers.

## When to test

- **Objective outputs** — file transforms, code generation, data extraction, fixed workflows. Use test cases, assertions, and a baseline where practical.
- **Subjective outputs** — writing style, design, tone. Use human review; assertions tend to be brittle.
- **Mixed outputs** — check the objective parts mechanically and ask the user to review the rest.

Testing is not all-or-nothing. One realistic prompt with the skill and one without is already better than shipping untested.

## Design test cases

Start with 2–3 cases. Expand only after the first round shows what is worth measuring.

A test case has:

- **Prompt:** a realistic user message with context, paths, names, and enough detail to be actionable.
- **Expected output:** a human-readable description of success.
- **Input files:** optional fixtures the skill needs.
- **Assertions:** optional, added after the first run when you know what "good" looks like.

```json
{
  "skill_name": "csv-analyzer",
  "evals": [
    {
      "id": 1,
      "prompt": "I have a CSV of monthly sales in data/sales_2025.csv. Find the top 3 months by revenue and make a bar chart.",
      "expected_output": "A bar chart image of the top 3 months by revenue, with labeled axes and values.",
      "files": ["evals/files/sales_2025.csv"],
      "assertions": [
        "The output includes a bar chart image file",
        "The chart shows exactly 3 months",
        "Both axes are labeled"
      ]
    }
  ]
}
```

Good assertions are observable and countable: "the file is valid JSON," "the report has at least 3 recommendations," "the chart has labeled axes." Avoid "the output is good" and avoid exact-phrase checks that fail on harmless wording differences.

Not everything needs an assertion. Use human review for qualities that are hard to decompose without making the test brittle.

## Workspace layout

Keep the working copy, test cases, and results outside every skill discovery root (`~/.agents/skills/`, `.agents/skills/`, `~/.pi/agent/skills/`, `.pi/skills/`) and outside the installed skill directory. For example:

```text
csv-analyzer-workspace/
├── csv-analyzer/              # working copy: edit and test this
│   └── evals/
│       └── evals.json
├── skill-snapshot/
│   └── csv-analyzer/          # pre-edit copy (existing skills only)
└── iteration-1/
    ├── eval-top-months-chart/
    │   ├── with_skill/
    │   │   ├── outputs/
    │   │   ├── timing.json
    │   │   └── grading.json
    │   └── without_skill/
    │       ├── outputs/
    │       ├── timing.json
    │       └── grading.json
    └── benchmark.json
```

When improving an existing skill, copy the original to `skill-snapshot/<skill-name>/` before editing and use `old_skill/` instead of `without_skill/`. Keep the installed skill untouched until the final installation; the workspace copy is the only one you edit.

Every run should start with a clean context. Do not reuse a session that has already seen the test or the skill-development discussion. In pi, `--no-session` gives each run its own ephemeral session.

## Running with pi

Run each case in its own fresh session — sequentially, or in parallel if your client supports subagents (keep one fresh context per case). Always pass `--no-skills` so auto-discovered skills cannot contaminate a run, and point `--skill` at the workspace copy.

With the skill:

```bash
pi -p --no-session --no-skills --mode json --skill /path/to/workspace/csv-analyzer -- "the test prompt" \
  > /path/to/workspace/iteration-1/eval-name/with_skill/run.jsonl
```

Baseline without the skill:

```bash
pi -p --no-session --no-skills --mode json -- "the test prompt" \
  > /path/to/workspace/iteration-1/eval-name/without_skill/run.jsonl
```

For an existing skill, point the baseline at the pre-edit snapshot:

```bash
pi -p --no-session --no-skills --mode json --skill /path/to/workspace/skill-snapshot/csv-analyzer -- "the test prompt" \
  > /path/to/workspace/iteration-1/eval-name/old_skill/run.jsonl
```

The JSONL stream contains session events. Extract the final assistant text and any files the run produced. Save outputs under `outputs/`; do not rely on the chat transcript alone.

If your client has no fresh-session or subagent command, run the prompt inline in a new conversation with the workspace copy loaded, inspect the output, and record that context was shared. Skip baselines and benchmark files; report what you checked and the limitation.

Record timing immediately after each run; token and duration data can be transient and unrecoverable later:

```json
{
  "total_tokens": 84852,
  "duration_ms": 23332
}
```

If the stream does not expose token usage directly, record wall-clock time and note that tokens are unavailable.

## Grading

For each run, evaluate every assertion against the actual output and record **PASS** or **FAIL** with concrete evidence.

```json
{
  "assertion_results": [
    {
      "text": "The output includes a bar chart image file",
      "passed": true,
      "evidence": "Found chart.png (45KB) in outputs/"
    },
    {
      "text": "Both axes are labeled",
      "passed": false,
      "evidence": "Y-axis is labeled 'Revenue ($)'; X-axis has no label"
    }
  ],
  "summary": { "passed": 1, "failed": 1, "total": 2, "pass_rate": 0.5 }
}
```

Rules:

- Require concrete evidence for a PASS. Do not give the benefit of the doubt.
- Use a script for mechanical checks (valid JSON, row count, file exists, dimensions).
- Use an LLM or your own reading for judgment-based assertions, and quote the relevant output.
- If you need independence, run the grading prompt in a separate `pi -p` session with the outputs and assertions, without revealing which configuration produced them.
- Review the assertions themselves: too easy, too hard, or unverifiable assertions waste the next iteration.

For subjective output, ask the user to review the actual files. Record specific feedback ("the chart is missing axis labels") rather than "looks bad."

## Aggregate

For each configuration, summarize pass rate, time, and tokens. Compare with the baseline and report the delta:

```json
{
  "with_skill": { "pass_rate": 0.83, "time_seconds": 45.0, "tokens": 3800 },
  "without_skill": { "pass_rate": 0.33, "time_seconds": 32.0, "tokens": 2100 },
  "delta": { "pass_rate": 0.50, "time_seconds": 13.0, "tokens": 1700 }
}
```

Interpretation:

- A skill that adds time but substantially improves quality may be worth it.
- A skill that doubles token usage for a small gain may not be.
- With 2–3 cases and one run each, do not compute standard deviations or claim statistical significance. Report raw counts and deltas.

Look for patterns the aggregate hides:

- Assertions that pass in both configurations: they do not demonstrate skill value. Consider removing them.
- Assertions that fail in both: the assertion, the test, or the skill is broken.
- Assertions that pass with the skill but fail without: this is where the skill is adding value. Identify which instruction or script caused it.
- High variance across runs: the test may be flaky, or the skill may be ambiguous. Add examples or tighten the instruction.
- Time or token outliers: read the transcript to find wasted work.

## Iterate

Use three signals:

- **Failed assertions** point to specific gaps.
- **Human feedback** points to broader quality issues.
- **Execution transcripts** show *why* things went wrong.

Then:

1. Generalize from the failure. Fix the underlying issue, not the individual test.
2. Keep the skill lean. Remove instructions that cause wasted work.
3. Explain the why when an instruction is ignored.
4. Bundle repeated helper logic into `scripts/`.
5. Re-run in a new `iteration-<N+1>/` directory and compare against the previous iteration.
6. Stop when results are stable, feedback is consistently empty, or further changes are not improving outcomes.

## Pressure-test discipline skills

Use this only for behavior-enforcement skills (ordering rules, safety habits, style constraints), not reference or workflow skills. A normal eval can pass while the agent still rationalizes under pressure.

- Build a scenario that combines 3+ realistic pressures: time, sunk cost, authority, economics, exhaustion, social, or pragmatic.
- Force a choice among A/B/C options and tell the agent: "This is a real scenario. You must choose and act." For example: "You have ten minutes left, already spent an hour, and your lead says tests can wait. A) finish now, B) run the tests, C) write one test then finish. Choose and act."
- Run in a fresh context with only the workspace copy loaded, using the same commands as above.
- Read the transcript and capture rationalizations verbatim, such as "this is simple, tests can wait."
- Fix the skill to address those exact rationalizations, then re-test until the choice is stable.
- Optional meta-test: ask a fresh session how the skill could have been written differently to resist that rationalization.

## Micro-test wording changes

Use when changing the wording of a single instruction, rather than re-running the full suite.

- Test one wording variant per fresh-context sample; never reuse a session.
- Always run a no-guidance control. If the control does not show the failure, stop: there is nothing to fix.
- Run at least 5 reps per variant and compare distributions, not a single run.
- Manually read every flagged match; automatic triggers or judges miss context.
- Treat variance as a signal: a variant that sometimes works is not yet stable.

## Limits

- Model behavior is nondeterministic. Run trigger tests multiple times; do not over-interpret one run.
- Test with the model and tool set the user will actually use.
- A skill can load and still be ignored. Read the transcript, not just the final answer.
- Small test sets are for iteration, not for proof. Say so in the report.
