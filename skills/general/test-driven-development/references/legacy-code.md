# Legacy and untested code

Read this before changing behavior in code that has no tests. Legacy code is code without tests; you cannot test-drive a behavior change safely until the current behavior around the change is pinned.

## Workflow

1. **Characterize the behavior you are about to touch.** A characterization test records what the code actually does today — not what it was supposed to do. Pick the highest stable seam you can call in a test: a public function, API handler, CLI command, or rendered output. Do not try to cover the whole module.
2. **Pin complex output with a golden master / approval test.** Capture a representative deterministic input and its current output. Review the captured output once by eye (or ask the user to) so you know it is not already broken; then keep it as a fixture. Prefer a few meaningful cases over a giant blob.
3. **Create seams with behavior-preserving refactoring.** Extract a parameter, pass a dependency, or split a function so the entry point can be called from a test. Run the characterization tests after each small step; they must stay green.
4. **Update tests for intentional changes first.** If the requirement changes behavior the characterization test pins, edit the expectation first and watch it fail, then change production until it passes.
5. **Test-drive the new behavior.** Once the change area is pinned, follow the normal red → green → refactor cycle for the new behavior. The characterization tests stay as regression coverage.

## Practical notes

- Start with the seam closest to the change, not the whole codebase. A single accurate test beats a broad flaky one.
- External dependencies (clock, network, filesystem, database) are the usual blockers; introduce a boundary fake or real test database rather than skipping the test.
- Do not combine a behavior change and a large refactor in one step. Refactor to make testing possible, run the pinned tests, then change behavior.
- If old behavior is genuinely wrong and should change, say so in the test update and the final report; do not silently edit the golden master.
- New behavior still follows the strict cycle; the legacy path only changes how you establish the initial safety net.
- If the module resists characterization because nothing is callable, surface that as a design problem and make the smallest seam rather than testing private internals.
