# Verification and evidence

Read this when the red output is ambiguous, the baseline suite is already failing, or you are preparing the final report.

## What counts as a valid red

A valid red run means: the test compiled or loaded, the test body ran, and **your intended assertion failed**. The failure output should show the expected vs actual behavior you wrote the test for.

| Output | Red? | What to do |
|---|---|---|
| `assert x.has_access == True` failing with expected/actual values | Yes | Proceed to GREEN |
| Test runner summary `1 failed` with an assertion error in the target test | Yes | Proceed to GREEN |
| `ModuleNotFoundError`, `ImportError`, syntax error, missing fixture | No | Fix test setup, rerun |
| Test collection error, `0 tests collected`, build failed | No | Fix configuration/compilation, rerun |
| Timeout, network error, unrelated environment failure | No | Fix the environment; do not treat as red |
| New test passes on first run | Not red | Behavior already exists or test is wrong; reconcile |

Non-zero exit codes are not enough: compile errors, collection failures, and setup errors also exit non-zero. Read the runner's summary line and failure block. Typical assertion failures:

- pytest: `FAILED tests/test_x.py::test_y - AssertionError: assert ...`
- Jest / Vitest: `● ... Expected: ... Received: ...` with `Tests: 1 failed`
- Go: `--- FAIL: TestX (0.00s)` then `x_test.go:12: got ..., want ...`
- Cargo: `test x ... FAILED` then `assertion ... failed`
- ExUnit: `1) test ... (ModuleTest)` with `Assertion with == failed`
- JUnit / Gradle: `FAILED` with `org.opentest4j.AssertionFailedError`

## Pre-existing failures

Run the baseline before editing. If the affected package is already red, record the failing tests and keep them separate from your own:

- Choose a targeted test command for your cycle that isolates the behavior you are changing.
- If a pre-existing failure blocks the cycle, report it instead of hiding it.
- In the final report, name pre-existing failures explicitly; never imply the suite was green when it was not.

## Evidence to report

Keep a short log as you work, then report it at the end. Quote exact commands and the runner's own failure/pass lines; do not paraphrase them as "tests pass".

```text
RED   returns_404_when_order_missing
      pytest tests/test_orders.py::test_missing -q
      FAILED ... AssertionError: assert 200 == 404
GREEN returns_404_when_order_missing
      pytest tests/test_orders.py::test_missing -q
      1 passed
FULL  pytest -q
      42 passed, 0 failed (baseline had 0 failures)
```

- Each cycle: test name, exact command, the red failure line, the green result.
- Before claiming done: the full suite command and its summary, plus any pre-existing failures.
- Run the suite again after the last edit. Rerunning with no intervening change proves nothing.
- For a bug fix, state that the reproduction test failed before the fix and passed after it.

If the repository documents a different full-suite policy (for example affected-package tests before commit, full suite in CI), follow the repo and report exactly what you ran and what was deferred.

## Optional fresh-context verifier

Default to checking your own work in the same context. When the harness supports fresh-context subagents and the task is large or risky, a verifier in a fresh context can check the work without inheriting your assumptions:

- Give the verifier the requirement, the repo location, and the commands — not your implementation reasoning.
- Have it read the tests and prefer checking the actual test output over trusting your summary.
- The verifier reports findings and must not edit tests.
- Do not require subagents; this is an optional extra check, not a substitute for running the tests yourself.

## When blocked

Stop and report rather than forcing a green:

- Two failed attempts at the same failure: summarize what you tried and the actual output.
- The spec contradicts the tests (or a requirement cannot be satisfied without changing existing tests): name the conflicting test and requirement and ask for a decision.
- A test cannot be written at any reasonable seam without invasive mocks: explain the design obstacle and propose the smallest seam change.
