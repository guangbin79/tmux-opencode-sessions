# TUI test determinism: drain the previous write chain, fence the agora home

> Project knowledge for tmux-opencode-sessions. Captured 2026-12-18 (ag-f69aaab3e0ab).

## A test's cleanup that writes must hand back its write chain

- `plugins/tui.js` serializes every tmux write onto one promise chain
  (`writes`): a publish is four sequential fake-tmux spawns
  (PANE→SESSIONS→STATES→refresh-client), and cleanup only APPENDS three
  unsets to the same chain before returning `undefined`. `t.after()` then
  ends the test while the tail is still in flight, and the next test's
  `fresh()` truncates the log AFTER the tail lands — the previous test's
  lines appear inside the next test's measurement window.
- Measured弹道 (temporary in-file probe, since removed): the "writes only
  when the snapshot changes" test failed `4 !== 1` in 5/17 instrumented
  runs — its baseline was exactly ONE `-g` line, which only the previous
  test's residual STATES can produce (this test's own serial publish lands
  PANE+SESSIONS before STATES, so a clean baseline is ≥3). Traces from
  passing runs show the previous chain's `refresh-client` + three `-gu`
  lines landing t+3..13ms after the next test's `fresh()`.
- Fix: cleanup returns the `writes` promise (pure additive — production
  callers ignore it), and node:test awaits a promise returned by a `t.after`
  hook, so every queued write — publish or unset — is on disk before the
  next test starts (residue-drained). No sleeps, no retries: the drain is
  structural, because the chain is the single serializer of all writes.
- Rule: any test double that records asynchronously must be fully drained
  at cleanup — return the chain, await it in the hook. A "settle delay"
  (~250ms) only narrows the window; it does not close it.

## The agora home chain is fenced twice, not assumed away

- The context stub already claims `AGORA_HOME` synchronously in `board()`,
  but only for tests that go through `makeContext`. Any future test bypassing
  the stub resolves the production chain (`$AGORA_HOME` → first non-empty
  line of `~/.agora-home` → `~/.agents-agora-plaza`) — the real plaza holds
  root credentials.
- Fence 1 (process level): `tests/run-all.sh` gives every tui node run a
  throwaway `AGORA_HOME` under /tmp/opencode, so even a bypassing test
  resolves the chain into a temp dir.
- Fence 2 (invariant assertion): `board()` asserts
  `process.env.AGORA_HOME === home` under the stub's own temp dir — a lost
  claim (a future edit dropping the overwrite, an env leak) fails the test
  loudly instead of silently pointing at the real plaza.

## Determinism proof (2026-12-18, HEAD after fix)

- `tests/tui/lifecycle.test.mjs` 20 consecutive runs: 20/20 pass.
- `bash tests/run-all.sh` 20 consecutive runs: 20/20 pass.
- Before the fix the same code failed 1/14 (0267370) and 3/14 (9db00d6) in
  the dispatcher's measurement — the gate-passing run had just not jittered.

代码指纹: writes, plugins/tui.js
代码指纹: runTmux, plugins/tui.js
代码指纹: board, tests/helpers/context-stub.mjs
代码指纹: readAgoraConfig, plugins/tui.js
代码指纹: fresh, tests/tui/lifecycle.test.mjs
