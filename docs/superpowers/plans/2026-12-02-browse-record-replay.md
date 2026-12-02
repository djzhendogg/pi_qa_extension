# Browse record/replay implementation plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task. Track steps below.

**Goal:** Record complete Browse calls during QA and replay them without an LLM.

**Architecture:** A versioned append-only JSONL journal records starts, results and a final QA report. A separate runner validates the entire journal before sending calls through Browse's stdio MCP interface. Target checks and logical tab mapping belong at this boundary, independently of confidence evidence.

**Tech Stack:** TypeScript, Node >=22.19, Pi 1.5.2, Browse MCP, node:test.

**Spec:** ../specs/2026-12-02-browse-record-replay.md

## Global constraints

- One original Browse call is one replay unit; execute blocks retain their scope, returns and errors.
- Preserve full arguments and results independently of the compact browse_trace.
- No LLM, retries, environment reset, inferred pauses or business verdicts in replay.
- Compare only isError; exit 0 for matching statuses, 1 for differences, 2 for incomplete execution.
- Never silently execute stale refs or old physical tab IDs.
- Preserve pre-existing workspace changes; implement in the current checkout.

## Review focus

- Invalid or truncated journals must fail before any browser action.
- A transport disconnect after submission must not look like a returned Browse error.
- Logical tabs first observed rather than opened must receive fresh tabs.
- Ambiguous, missing, or unidentifiable targets must stop without an action.
- Arbitrary execute code may compute targets; unsupported refs/explicit physical tab access must fail closed.

### Task 1: Recording boundary

Files: src/qa-trajectory.ts, src/qa-extension.ts, src/qa-browse-trace.ts, test/qa-extension.test.ts.

- [x] Add integration tests for complete arguments, paired errors and recovery, excluded service calls and final observations; run and observe failure.
- [x] Add synchronous journal starts before execution, results keyed by toolCallId, logical tab aliases and an idempotent final report after confidence settles.
- [x] Run recording integration tests and typecheck.

### Task 2: Replay and public CLI

Files: src/qa-replay.ts, src/browse-transport.ts, src/qa-replay-cli.ts, bin/qa-replay.mjs, package.json, test/qa-replay.test.ts, test/fixtures/browse-mcp.mjs.

- [x] Add public-process tests for statuses 0/1/2, recovery, separate JS blocks, remapped tabs, unsupported refs, corrupt files and disconnects; observe failure.
- [x] Implement strict journal validation, replay reporting and a newline JSON-RPC client for browse mcp. Make the executable and extra arguments configurable without a shell.
- [x] Implement semantic target preflight for direct actions and runtime locator checks within each execute block; retain full original code in the journal and report.
- [x] Run CLI tests and typecheck.

### Task 3: End-to-end verification and documentation

Files: README.md, test/qa-extension.test.ts, test/qa-replay.test.ts.

- [x] Replay a real Pi fixture recording through the public CLI; verify complete results and observations.
- [x] Exercise waits, literal URLs and freshly computed IDs through the Browse boundary.
- [x] Document CLI invocation, format, comparison semantics and supported target addressing.
- [x] Run npm test, npm run typecheck and npm pack --dry-run. Attempt native Browse smoke checks; disclose any unavailable browser connection.
- [x] Obtain an independent final review and resolve important findings.

## Execution record

- Implemented in the supplied checkout, preserving the existing package version/files settings and other user changes. No commit, merge or publication was requested.
- Recording integration tests observed RED for the absent trajectory, then GREEN for full JS, returned errors, recovery, service-call exclusion and final observations. The real Pi fixture recording also passes through the public CLI.
- Public CLI tests observed RED then GREEN for status-only comparison, missing/ambiguous targets, old refs, tab addressing, incomplete journals, response loss, direct drag/keyboard contracts and JS expression/directive/scope preservation.
- Independent review identified computed-tab bypasses, Page shorthand ambiguity, weak target identity and premature stopping after a returned tab-opening error. Each received a failing regression test and a fix. Additional checks protect the input journal from the report path and distinguish unavailable tools from lost responses.
- Native Browse `0.1.6-dev.335`: MCP initialization, tools/list and status succeeded. Original and guarded JS returned false, 99, 42 and 7 identically; original and strict-mode exceptions retained error status. The public CLI replayed three separate native blocks with exit 0 and matching statuses.
- Native status reported `connected: false`, `pairingState: not-seen`. Live locator, iframe and tab checks remain unverified until a browser is paired; mocked tools do not establish this compatibility.
- Deferred minor from review: the conservative static JS check also rejects business identifiers named `ref`. This is documented in README.
- Package dry-run includes the replay executable and all source modules. Runtime dependencies include tsx and TypeScript for loading and parsing recorded JavaScript.
