// Agora idle-status tests: the plugin polls the local agorad v4 marks view
// (task.list) and, for idle sessions only, publishes "agora" (this session
// dispatched tasks still in flight) or "agora-blocked" (one of them is
// blocked), resolving row ownership through the session.list bindings.
// Covers ownership (including unbound/inactive principals), active-state
// membership, precedence, transitions, degradation (401/404/garbage/
// timeout/missing config), binding caching, reload restoration, late
// responses after cleanup, malformed rows, and the request shape.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setup } from "../../plugins/tui.js";
import { makeContext, lastValue, callCount, calls, sleep, waitUntil, board, boardReady } from "../helpers/context-stub.mjs";

process.env.TMUX_PANE = "%9"; // fixed fixture pane; overrides the host tmux pane
const KEY = (suffix) => `TMUX_OPENCODE_TUI_${process.pid}_${suffix}`;
const LOG = process.env.FAKE_TMUX_LOG;
const fresh = () => fs.writeFileSync(LOG, "");

const b = board();
await boardReady(); // stub board listening + config visible before any setup()

// Marks-view row and session-binding row builders.
const row = (owner_principal_id, state) => ({ owner_principal_id, state });
const tasks = (rows) => rows.map((r, i) => ({ id: `ag-${i}`, ...r }));
const bind = (pairs) => pairs.map(([principal_id, session_id]) => ({ principal_id, session_id, active: true }));
const sessionCalls = () => b.requests.filter((r) => r.url === "/api/v4/session/list").length;
// One marks poll cycle is 2s; budgets account for it.
const seeStates = (expected, ms = 8000) =>
  waitUntil(() => lastValue(KEY("STATES")) === expected, ms, `STATES → ${expected}`);

const boot = async (t, opts = { tabs: [{ sessionID: "ses_a" }, { sessionID: "ses_b" }] }) => {
  b.sessions = bind([["pr_a", "ses_a"], ["pr_b", "ses_b"]]); // default bindings; tests may override after boot
  b.sessionMode = null;
  b.pages = null;
  fresh();
  const ctx = makeContext(opts);
  const cleanup = setup(ctx.context);
  t.after(() => cleanup());
  await waitUntil(() => lastValue(KEY("STATES")) !== undefined, 3000, "initial publish");
  return { ...ctx, cleanup };
};

test("ownership: markers land only on sessions with a bound principal; blocked wins over active; inactive and unbound owners stay unmarked", async (t) => {
  await boot(t, { tabs: [{ sessionID: "ses_a" }, { sessionID: "ses_b" }, { sessionID: "ses_c" }] });
  b.sessions = [
    ...bind([["pr_a", "ses_a"], ["pr_b", "ses_b"]]),
    { principal_id: "pr_off", session_id: "ses_c", active: false }, // inactive binding: dropped
  ];
  b.tasks = tasks([
    row("pr_a", "running"), // active…
    row("pr_a", "blocked"), // …plus blocked on the same owner → blocked wins
    row("pr_b", "todo"), // active only
    row("pr_off", "blocked"), // only an inactive binding: no marker
    row("pr_other", "dispatched"), // no binding at all (root-owned): no marker
  ]);
  await seeStates("agora-blocked agora idle");
});

test("each active task state (todo/dispatched/running/done/verify_failed/reopened) marks its owner's idle session; terminal does not", async (t) => {
  const ids = ["ses_t1", "ses_t2", "ses_t3", "ses_t4", "ses_t5", "ses_t6", "ses_u"];
  await boot(t, { tabs: ids.map((sessionID) => ({ sessionID })) });
  b.sessions = bind([["pr_t1", "ses_t1"], ["pr_t2", "ses_t2"], ["pr_t3", "ses_t3"], ["pr_t4", "ses_t4"], ["pr_t5", "ses_t5"], ["pr_t6", "ses_t6"]]);
  b.tasks = tasks([
    row("pr_t1", "todo"),
    row("pr_t2", "dispatched"),
    row("pr_t3", "running"),
    row("pr_t4", "done"),
    row("pr_t5", "verify_failed"),
    row("pr_t6", "reopened"),
    row("pr_u", "merged"), // terminal: no marker
  ]);
  await seeStates("agora agora agora agora agora agora idle");
});

test("terminal states, malformed task rows and a non-array items payload are all ignored", async (t) => {
  await boot(t);
  b.tasks = tasks([row("pr_a", "merged"), row("pr_b", "closed"), row("pr_b", "cancelled")]);
  await seeStates("idle idle");
  b.tasks = [
    null, // null row
    row("pr_b", "dispatched"), // valid row among the malformed ones
    { state: "running" }, // no owner
    { owner_principal_id: "pr_a" }, // no state
    "row", // not even an object
  ];
  await seeStates("idle agora");
  b.tasks = "not-an-array"; // items payload itself malformed → read degrades
  await seeStates("idle idle");
});

test("non-idle precedence: running/done/needs-input keep their letters despite active/blocked tasks; markers return once idle again", async (t) => {
  const { emit } = await boot(t);
  emit("session.execution.started", { sessionID: "ses_a" });
  emit("session.execution.succeeded", { sessionID: "ses_b" });
  await waitUntil(() => lastValue(KEY("STATES")) === "running done");
  b.tasks = tasks([row("pr_a", "blocked"), row("pr_b", "running")]);
  await sleep(4500); // ≥1 full poll cycle (marks + bindings read) applies the view while both are busy
  assert.equal(lastValue(KEY("STATES")), "running done");
  emit("permission.asked", { sessionID: "ses_a" });
  await waitUntil(() => lastValue(KEY("STATES")) === "needs-input done");
  await sleep(4500);
  assert.equal(lastValue(KEY("STATES")), "needs-input done");
  emit("session.execution.interrupted", { sessionID: "ses_a" }); // back to idle
  emit("session.viewed", { sessionID: "ses_b" }); // done → idle
  await seeStates("agora-blocked agora");
});

test("marks transitions: active→agora, terminal→plain idle, blocked→agora-blocked", async (t) => {
  await boot(t, { tabs: [{ sessionID: "ses_a" }] });
  b.tasks = tasks([row("pr_a", "dispatched")]);
  await seeStates("agora");
  b.tasks = tasks([row("pr_a", "merged")]);
  await seeStates("idle");
  b.tasks = tasks([row("pr_a", "blocked")]);
  await seeStates("agora-blocked");
});

test("read failures (401, 404, malformed body, timeout, missing config) clear markers to plain idle; running stays running", async (t) => {
  const { emit } = await boot(t);
  emit("session.execution.started", { sessionID: "ses_b" });
  t.after(() => {
    process.env.AGORA_HOME = b.home;
    b.tasks = [];
    b.sessions = bind([["pr_a", "ses_a"], ["pr_b", "ses_b"]]);
    b.mode = "ok";
    b.delayMs = 0;
  });
  const marked = () => {
    b.mode = "ok";
    b.delayMs = 0;
    b.tasks = tasks([row("pr_a", "todo")]);
  };
  marked();
  await seeStates("agora running");
  b.mode = "401";
  await seeStates("idle running");

  marked();
  await seeStates("agora running");
  b.mode = "404";
  await seeStates("idle running");

  marked();
  await seeStates("agora running");
  b.mode = "garbage";
  await seeStates("idle running");

  marked();
  await seeStates("agora running");
  b.delayMs = 1500; // slower than the 1s request timeout → abort
  await seeStates("idle running");

  marked();
  await seeStates("agora running");
  process.env.AGORA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "agora-empty-")); // no .agora at all
  await seeStates("idle running");
  process.env.AGORA_HOME = b.home;
});

test("bindings are cached across ticks and refreshed when a poll meets an unseen principal", async (t) => {
  await boot(t);
  b.tasks = tasks([row("pr_a", "dispatched")]);
  await seeStates("agora idle");
  const baseCalls = sessionCalls(); // the boot poll refreshed the (initially stale) bindings
  b.tasks = tasks([row("pr_a", "todo")]);
  await sleep(4500); // ≥2 ticks with the same owners: served from cache
  assert.equal(sessionCalls(), baseCalls, "cached bindings are not re-fetched within the TTL");
  b.sessions = bind([["pr_a", "ses_a"], ["pr_b", "ses_b"], ["pr_new", "ses_b"]]);
  b.tasks = tasks([row("pr_a", "todo"), row("pr_new", "running")]);
  await waitUntil(() => sessionCalls() > baseCalls, 6000, "unseen principal refreshes bindings");
  await seeStates("agora agora");
});

test("an unbound owner is remembered as seen: no session.list refresh loop", async (t) => {
  await boot(t, { tabs: [{ sessionID: "ses_a" }] });
  b.tasks = tasks([row("pr_ghost", "dispatched")]); // no binding anywhere
  await sleep(6500); // ≥3 ticks: every refresh this payload can trigger has landed
  const anchored = sessionCalls();
  b.tasks = tasks([row("pr_ghost", "todo")]);
  await sleep(4500); // ≥2 ticks after that: the null mapping must stick
  assert.equal(sessionCalls(), anchored, "unseen-once owner is not re-resolved every tick");
  await seeStates("idle");
});

test("pagination: a two-page marks chain is followed and both pages' owners get marked", async (t) => {
  await boot(t);
  b.pages = [tasks([row("pr_a", "running")]), tasks([row("pr_b", "running")])];
  await seeStates("agora agora");
  const tokened = b.requests.filter((r) => r.url === "/api/v4/task/list" && JSON.parse(r.body).params.page_token);
  assert.equal(tokened.length, 1, "exactly one page_token follow-up request");
  assert.deepEqual(Object.keys(JSON.parse(tokened[0].body)), ["request_id", "params"]);
  const tokenedIdx = b.requests.findIndex((r) => r.url === "/api/v4/task/list" && JSON.parse(r.body).params.page_token);
  await waitUntil(
    () =>
      b.requests.some(
        (r, i) => i > tokenedIdx && r.url === "/api/v4/task/list" && !("page_token" in JSON.parse(r.body).params),
      ),
    6000,
    "after the chain ends, a later tick starts from page one again",
  );
});

test("a bindings-only failure degrades the whole tick even though task.list is fine", async (t) => {
  await boot(t);
  b.tasks = tasks([row("pr_a", "dispatched")]);
  await seeStates("agora idle");
  b.sessions = bind([["pr_a", "ses_a"], ["pr_b", "ses_b"], ["pr_new", "ses_b"]]);
  b.tasks = tasks([row("pr_a", "dispatched"), row("pr_new", "running")]);
  b.sessionMode = "404"; // unseen principal forces a refresh; the read fails
  await seeStates("idle idle");
  b.sessionMode = null;
  await seeStates("agora agora");
});

test("reload restores markers from the current marks, not from event history", async (t) => {
  b.tasks = tasks([row("pr_a", "running")]);
  const first = makeContext({ tabs: [{ sessionID: "ses_a" }, { sessionID: "ses_b" }] });
  const stop1 = setup(first.context);
  await seeStates("agora idle");
  stop1();
  const unsets = callCount(/^set-environment -gu /); // baseline: earlier tests' cleanups also unset
  await waitUntil(() => callCount(/^set-environment -gu /) >= unsets + 3, 3000, "stop1 unsets all three");
  fresh(); // only the new instance's writes are visible from here on
  const second = makeContext({ tabs: [{ sessionID: "ses_a" }, { sessionID: "ses_b" }] });
  const stop2 = setup(second.context);
  t.after(() => stop2());
  await seeStates("agora idle"); // fresh instance, zero events: the marks view is the only source
  b.tasks = [];
  await seeStates("idle idle");
});

test("a marks response resolving after cleanup never republishes the removed keys", async (t) => {
  b.tasks = tasks([row("pr_a", "todo")]);
  b.delayMs = 900; // the response outlives the cleanup below
  t.after(() => {
    b.delayMs = 0;
    b.tasks = [];
  });
  fresh(); // only this instance's writes are visible from here on
  const ctx = makeContext({ tabs: [{ sessionID: "ses_a" }, { sessionID: "ses_b" }] });
  const reqs = b.requests.length;
  const cleanup = setup(ctx.context);
  t.after(() => cleanup());
  await waitUntil(
    () => b.requests.length > reqs && lastValue(KEY("STATES")) === "idle idle",
    3000,
    "this instance's initial publish and board request",
  );
  cleanup();
  await sleep(250); // every queued chain (mine and the previous test's tail) settles
  const settled = calls();
  assert.deepStrictEqual(
    settled.slice(-3).map((l) => l.split(" ")[2]),
    [`${KEY("PANE")}`, `${KEY("SESSIONS")}`, `${KEY("STATES")}`],
    "cleanup unsets are the last writes",
  );
  await sleep(1900); // the delayed responses (marks + bindings) land well after cleanup
  assert.deepStrictEqual(calls(), settled); // nothing at all: no republish
});

test("request shape: POST api/v4/task.list marks envelope with the Bearer root token and no session header; token re-read from token_file each poll", async (t) => {
  await boot(t, { tabs: [{ sessionID: "ses_a" }] });
  await waitUntil(() => sessionCalls() > 0, 3000, "bindings read happened");
  const marks = b.requests.find((r) => r.url === "/api/v4/task/list");
  assert.equal(marks.method, "POST");
  const envelope = JSON.parse(marks.body);
  assert.deepEqual(Object.keys(envelope).sort(), ["params", "request_id"]); // reads carry no operation_id
  assert.equal(typeof envelope.request_id, "string");
  assert.notEqual(envelope.request_id, "");
  assert.deepEqual(envelope.params, { view: "marks", limit: 50 });
  assert.equal(marks.authorization, "Bearer stub-root-token");
  assert.equal(marks.sessionHeader, null); // root calls send no X-Agora-Session-Id
  const sess = b.requests.find((r) => r.url === "/api/v4/session/list");
  assert.deepEqual(JSON.parse(sess.body).params, {});
  assert.equal(sess.authorization, "Bearer stub-root-token");
  // The bearer lives wherever root.json's token_file points, re-read per poll.
  fs.writeFileSync(b.tokenFile, "stub-rotated-token\n");
  t.after(() => fs.writeFileSync(b.tokenFile, "stub-root-token\n"));
  const seen = b.requests.length;
  await waitUntil(
    () => b.requests.some((r, i) => i >= seen && r.authorization === "Bearer stub-rotated-token"),
    6000,
    "next poll re-reads the token",
  );
});
