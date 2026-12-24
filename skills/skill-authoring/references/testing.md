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

Keep results outside the skill directory, in a sibling workspace:

```text
csv-analyzer/
└── evals/
    └── evals.json

csv-analyzer-workspace/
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

When improving an existing skill, snapshot it before editing and use `old_skill/` instead of `without_skill/`:

```bash
cp -r /path/to/skill /path/to/workspace/iteration-1/skill-snapshot
```

Every run should start with a clean context. Do not reuse a session that has already seen the test or the skill-development discussion. In pi, `--no-session` gives each run its own ephemeral session.

## Running with pi

Pi has no subagents. Run cases sequentially in fresh print-mode sessions, or run a few in parallel if rate limits allow.

With the skill:

```bash
pi -p --no-session --mode json --skill /path/to/skill "the test prompt" \
  > /path/to/workspace/iteration-1/eval-name/with_skill/run.jsonl
```

If the skill is already auto-discovered, you can omit `--skill`. To avoid other skills competing, add `--no-skills` and load only the target.

Baseline without the skill:

```bash
pi -p --no-session --mode json "the test prompt" \
  > /path/to/workspace/iteration-1/eval-name/without_skill/run.jsonl
```

For an existing skill, point the baseline at the snapshot:

```bash
pi -p --no-session --mode json --skill /path/to/workspace/iteration-1/skill-snapshot "the test prompt" \
  > /path/to/workspace/iteration-1/eval-name/old_skill/run.jsonl
```

The JSONL stream contains session events. Extract the final assistant text and any files the run produced. Save outputs under `outputs/`; do not rely on the chat transcript alone.

Record timing when available:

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

## Limits

- Model behavior is nondeterministic. Run trigger tests multiple times; do not over-interpret one run.
- Test with the model and tool set the user will actually use.
- A skill can load and still be ignored. Read the transcript, not just the final answer.
- Small test sets are for iteration, not for proof. Say so in the report.
