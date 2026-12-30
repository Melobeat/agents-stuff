# Test design

Read this when choosing where a test goes, what it asserts, or how to handle doubles.

## Choose the seam

Test at the lowest seam that still exercises real behavior through a public boundary: a module's exported API, an HTTP/service handler, a CLI command, or a component's visible output. Tests that call private helpers or assert private fields break when the implementation is refactored, even when behavior is unchanged.

If behavior is hard to reach through a public boundary, that is design feedback: shrink the unit or move the boundary so it is observable. Do not mock around a design problem, and do not add test-only hooks to production code.

## Assert behavior, not implementation

- Assert observable outcomes: return values, state visible to callers, persisted data, emitted events, rendered output, or error types/messages that are part of the contract.
- Assert on interactions only when the interaction itself is the contract (e.g., "sends the confirmation email once", "calls the payment gateway with idempotency key X"). Otherwise assert state.
- Name tests for the behavior: `returns_404_when_order_missing`, not `test_find_order_2`. A failure should tell a reader what requirement broke.
- Prefer concrete examples and hand-computed literals. Never compute the expected value with the same logic as the production code — that test is always true.
- Keep one behavior per test. Multiple assertions are fine when they describe one outcome; split run-on tests that assert after each operation.
- DAMP over DRY in tests: a little duplication in setup keeps each test readable in isolation.
- Avoid change detectors (asserting exact log wording, private structure, or constants that do not affect the contract) unless the user asked for them.

## Test levels

Use the smallest test that gives real confidence:

- **Unit / sociable tests** for domain logic and rules. Use real collaborators when cheap; this catches integration mistakes that isolated mocks hide.
- **Integration / boundary tests** around databases, HTTP, filesystems, and framework wiring.
- **End-to-end tests** for a few critical journeys only. Prefer the repo's existing mix over inventing a new pyramid.

When a high-level test exposes a bug, first reproduce it with a lower-level test, then fix it and keep both. Use the package's existing test directories, naming, and frameworks rather than introducing a new runner.

## Test doubles and mocking

Default to real objects. Introduce a double only at an external or nondeterministic boundary — network, third-party service, clock, random, filesystem, email, payment, or database when a real one is slow or shared.

- Prefer a **fake** at a clean boundary (in-memory repository, stub HTTP server) over per-test mocks of owned types.
- Use a **stub** when a call only needs to return a value; use a **spy/mock** only when the interaction is the contract you are verifying.
- Mock types you own sparingly and never mock values or data classes.
- Do not assert that a mock was called unless the call is a required behavior. Assert on the real outcome instead.
- Make mocked responses match the real structure and failure modes; a mock that always succeeds hides error handling. Learn the real method's side effects before replacing it.
- If the mock setup is longer than the behavior under test, switch to an integration test with the real component.
- In a short note or comment, state which boundary justifies each new mock or fake. Reviewers should not have to guess.

## Deterministic tests

Tests must pass reliably alone, in any order, and in parallel unless the repo documents otherwise.

- No fixed sleeps or default timeouts; wait on the condition or use the runner's async helpers.
- Seed random data and pin the clock and timezone where behavior depends on them.
- Use unique temporary paths/data per run and clean up; do not depend on shared mutable state or leftover fixtures.
- Sort or compare unordered collections as sets where ordering is not part of the contract.
- Avoid dependence on real network services; stub/fake them at the boundary.

## Property-based tests

Use them where an invariant is cheaper to state than enumerating examples — pure transforms, parsers/serializers, business rules, state machines:

- Round-trip (encode → decode), idempotence, invariants that hold for all valid inputs, or comparison against a simple model.
- Keep concrete example tests for intent and edge cases; properties complement them, not replace them.
- Keep every discovered failing input as a regression example test.

Do not add a property-testing dependency for a handful of fixed cases unless the project already uses one.

## Anti-patterns

| Smell | Better |
|---|---|
| Test mirrors the implementation's steps | Assert the observable result; one action call |
| Expected value recomputed by the same code | Hand-computed literal, fixture, or independent oracle |
| Assertions on mock call order | Assert final state; assert calls only when the call is the contract |
| Tests only pass with a mocked repository | Fake or integration test with the real boundary |
| Snapshot of a large private structure | Assert the fields that matter to the contract |
| Coverage % as the goal | One test per behavior that matters; delete tests with no unique value |
