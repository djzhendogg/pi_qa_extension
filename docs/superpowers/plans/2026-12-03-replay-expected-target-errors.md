# Expected target errors in replay

**Goal:** Continue after each missing-target failure that matches that call's recorded error; stop on unexpected target failures.

**Architecture:** Keep the full journal. Normalize Browse missing-selector errors by category and selector, ignoring elapsed time. Record this metadata with results. Apply the same comparison to direct action preflights and guards within execute. Expected errors inside execute remain catchable; unexpected guard failures remain fatal even if caught by user code.

**Spec:** Approved design in the chat, 2026-12-03.

**Constraints:** No retry of actions, selector rewriting, blanket isError skipping, or skipping whole execute blocks. Preserve exit codes, checkpoint boundaries and truthful submission/response reporting. Only positively recognized missing-selector errors qualify; other errors retain existing behavior.

### Task 1: Expected missing-target errors

- [x] Add regression tests for repeated failed selectors followed by success, mismatched category/selector, original success, and newly available targets.
- [x] Add execute tests for prior side effects, caught expected errors and fatal unexpected errors.
- [x] Run tests and observe failures before implementation.
- [x] Implement shared normalization, journal metadata, preflight comparison and execute guard handling.
- [x] Verify replay tests, full suite and typecheck; review diff and document contract.

**Review focus:** malformed error text must not authorize skipping; selectors containing quotes must survive normalization; batch fill/drag may partially mutate state and must not be skipped wholesale; unmatched execute failures remain fatal; expected failures must still produce checkpoint screenshots.

## Review and validation

- Regression tests first reproduced the original early stop, then passed with the implementation.
- Review identified native target disappearance after a successful count, message-based catch behavior, malformed timing suffixes and exact selector identity. Each issue was reproduced with a failing regression and corrected.
- A checkpoint containing only expected failures now captures the known working tab; its regression was observed failing before the fix.
- `npm run typecheck` passes.
- The first `npm test` run passed 195/196 tests; `stage gates reject pre-plan browser, skipped and duplicate checkpoint IDs in a mixed packet` failed and then passed in isolation. Final `node --import tsx --test --test-concurrency=1 test/*.test.ts` passed 207/207 tests, including that test. Replay and normalization tests separately passed 92/92. `git diff --check` passes.
- Implementation choice: batch fill/drag remain strict, and caught errors in originally successful execute blocks cannot be inferred from the outer journal. Both limits are documented in README.
