---
name: test-driven-development
description: "Enforce test-driven development for feature work and bug fixes: small verified failing tests, minimal passing code, refactoring, and no implementation before a failing test. Use when implementing any feature, bug fix, behavior-changing refactor, or test-first task — including adding tests for a function, reproducing a bug, or being asked for TDD/red-green-refactor — even when the user does not mention tests. Do not use for throwaway prototypes/spikes unless asked, docs, configuration or dependency upgrades, generated code, or trivial mechanical edits already covered by tests."
---

# Test-driven development

Build every behavior in small red → green → refactor cycles. A test you watched fail for the intended reason is the only proof it constrains the behavior; small verified steps keep feedback immediate and the design honest.

## Before the first cycle

1. Find the exact test command for the package you are touching. Read the nearest `AGENTS.md`, `CLAUDE.md`, `README`, `CONTRIBUTING`, CI config, and manifest; prefer checked-in wrappers (`./gradlew`, `./mvnw`, `make test`). Do not assume `npm test` or a root command works in a monorepo.
2. Run a baseline for the affected package and record any pre-existing failures, so they stay separate from failures you cause. If the package has no tests yet, continue — read `references/legacy-code.md` first if you are changing existing behavior.
3. Write a short test list from the request: 3–7 one-line behaviors, including edge cases and the bug being fixed. Update it when you discover another case. Work one item per cycle.

## The cycle

One behavior per cycle, in this order. No production code is written until the new test has been run and observed failing for the intended reason.

### 1. RED — write one failing test

- Pick one test-list item and the lowest seam that exercises it as real behavior — usually a public interface, not a private helper. Read `references/test-design.md` if the seam, test level, or doubles are unclear.
- Before writing the test body, name the production change that would make it fail. If no plausible production change breaks it, the test constrains nothing.
- Derive expected values independently (hand-computed literal, fixture, or spec) — never recompute them the way the code under test computes them.
- Add one small test using the project's runner and conventions. Not a table of every case.
- Run the targeted test (or the smallest set containing it) and confirm an assertion failure for the intended behavior — not an import error, syntax error, missing fixture, or broken setup. Fix setup and rerun until the failure is the one you meant to test.
- If the new API does not exist yet, a one-line stub (for example `return input`) is acceptable test scaffolding so the test can run and fail on its assertion. The stub must contain no real behavior; add behavior only after you have seen the red.
- A new test that passes on the first run is wrong or the behavior already exists. Reconcile with the test list; do not add production code to justify a test that already passed.

### 2. GREEN — make that one test pass

- Write the least production code that passes the new test. Return a constant and generalize (Fake It), type the obvious implementation, or add a second example only when the abstraction is unclear (Triangulation).
- Run the targeted test and confirm it passes. Do not modify existing tests, skip tests, or relax assertions to get green.
- If the implementation grows far beyond what the test describes, split the behavior and go back to the test list.
- For a bug fix, the reproduction test must fail on the current code first, through the real failing path — not a mocked stand-in for the failure. Keep it as a regression test.

### 3. REFACTOR — clean up without changing behavior

- Remove duplication and improve names introduced by this cycle, in production and test code. Do not mix in unrelated cleanup or behavior changes.
- Rerun the targeted tests after each small refactor; finish green. Broad design work belongs outside the cycle.
- Check off the test-list item and start the next cycle at RED. Do not write all tests first: each test earns its place by driving and verifying one slice.

## Guardrails

- Existing tests are contracts. Never weaken, delete, skip, or rewrite an existing test to get green.
- If requirements genuinely change an existing expectation, update that test first, watch it fail for the new expectation, then change production. Keep the test change in the diff.
- After two failed attempts at the same failure, or if the spec contradicts the tests, stop and report the conflict with evidence. Do not edit tests or force a pass.
- Before claiming done, run the full suite for the package/project (or the repo's documented equivalent) and report the result. If the suite was already red, name which failures pre-date your change.
- Never report tests as passing without running them after the last edit. Rerunning an unchanged command adds no confidence; an intervening edit does.
- Default to one context following this cycle. If the harness supports fresh-context subagents and the task is large or risky, an optional independent verifier may check the tests and implementation; it must not edit tests.

## Red flags

- About to edit production code before the new test has failed.
- Adding a test after the code and calling it TDD.
- First run of a new test passes.
- Editing, skipping, or weakening a test to get green.
- Mocking a type you own or asserting on mock calls instead of observable behavior.
- Running only the focused test and claiming done.
- "Should pass", "probably works", or reporting success without fresh output.

| Rationalization | What to do instead |
|---|---|
| "This change is too small/obvious for a test." | Name the production change that would break it. If none exists, do not write the production code. |
| "I'll add tests after the implementation works." | Tests written after pass immediately and encode current behavior, bugs included. Revert the production code and start at RED. |
| "I already wrote the code — I'll just match a test to it." | Revert the production change, write the test, watch it fail, then reimplement. |
| "The test is hard to write; I'll skip it." | Hard-to-test is design feedback. Move the seam or test at a public boundary; read `references/test-design.md`. |
| "I'll tweak this failing test so the suite is green." | Fix production or report a spec/test conflict. Existing tests change only when requirements change, test-first. |
| "I'll mock the repository/service to keep it simple." | Use the real object or a boundary fake unless it is external or nondeterministic; justify each double. |
| "The import error counts as red." | Fix test setup and rerun until the intended assertion fails. |
| "The full suite takes too long; focused tests are enough." | Focused tests guide the cycle; run the full suite (or documented equivalent) before claiming done and report what you ran. |

## When not to use

- Throwaway prototypes or spikes — only when the user explicitly agrees to skip tests; keep the prototype out of the production path.
- Docs, config, generated code, or mechanical edits already fully covered by existing tests.
- Everything else that changes behavior is in scope. "Not enough time" and "the change is small" are not exceptions.

## Finish checklist

- [ ] Every new behavior has a test that was first observed failing for the intended reason.
- [ ] Each test names the break it detects; no assertion recomputes the expected value from the code under test.
- [ ] Production diff is the minimum needed for the behaviors; no test was weakened, skipped, or deleted.
- [ ] Targeted tests pass after the last edit; full suite (or documented equivalent) was run and pre-existing failures are named.
- [ ] Refactoring left the slice cleaner and tests still green.
- [ ] If blocked twice or the spec conflicts with tests, the conflict was reported instead of forced.
- [ ] Final report includes the red/green evidence and the full-suite result.

## Final report

Show the evidence, not a claim:

- For each new test: its name, the exact test command, the failing assertion line you saw on the red run, and the green result.
- The full-suite command and summary, plus any pre-existing failures (or say the baseline was green).
- Any conflict you could not resolve.

`references/verification.md` has the format and runner-specific red verdicts.

## References

- `references/test-design.md` — seams, behavior-level tests, test levels, doubles and mocking, determinism, property-based tests. Read when deciding where or how to test.
- `references/legacy-code.md` — characterization and golden-master tests, seams, bringing TDD into untested code. Read when changing existing behavior that has no tests.
- `references/verification.md` — runner-specific red verdicts, evidence format, pre-existing failures, optional fresh-context verifier. Read when red output is ambiguous.
