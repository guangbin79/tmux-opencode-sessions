// Stub driver utilities for TUI plugin tests.
// The stub context mimics the OpenCode TUI plugin context surface this
// plugin uses: ui.tabs.enabled/list, ui.router.current, data.session.status,
// data.listen. Tests observe behavior through the fake tmux log.
import fs from "node:fs";
import http from "node:http";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// In-memory agorad v4 stub: an isolated HTTP server on 127.0.0.1 plus a
// temp AGORA_HOME pointing at it, so no test ever reaches the real local
// agorad. Serves the v4 marks view (task.list) and the session bindings
// (session.list); 404s every other path. Empty marks by default; tests
// mutate `tasks` (rows {id, state, owner_principal_id}), `sessions`
// (bindings {principal_id, session_id, active}), `mode`
// ("ok" | "401" | "404" | "garbage"), `sessionMode` (overrides mode for
// session.list only), `pages` (array of task-page arrays: task.list serves
// one page per request until the chain ends) and `delayMs` (>= the plugin
// timeout simulates a timeout), and inspect recorded requests.
const STUB_TOKEN = "stub-root-token";
let boardState = null;
const tmpBase = () => {
  try {
    fs.mkdirSync("/tmp/opencode", { recursive: true });
    return "/tmp/opencode";
  } catch {
    return os.tmpdir();
  }
};

export const board = () => {
  if (boardState) {
    // Re-assert on every call: mid-process AGORA_HOME mutations (env leaks)
    // happen after the first claim, and board() runs before every setup().
    assert.ok(
      process.env.AGORA_HOME === boardState.home,
      "AGORA_HOME must be the stub's own temp dir, not any real directory",
    );
    return boardState;
  }
  const home = fs.mkdtempSync(path.join(tmpBase(), "agora-stub-"));
  const state = {
    home,
    tokenFile: path.join(home, "bootstrap", "root", "credential.token"),
    tasks: [],
    sessions: [
      { principal_id: "pr_a", session_id: "ses_a", active: true },
      { principal_id: "pr_b", session_id: "ses_b", active: true },
    ],
    mode: "ok",
    sessionMode: null, // when set, overrides `mode` for session.list only
    pages: null, // when set (array of task-page arrays), task.list serves one page per request; the last page ends the token chain
    delayMs: 0,
    requests: [],
  };
  // Claim AGORA_HOME synchronously: even the plugin's very first poll must
  // resolve here, never to the developer's real agora home.
  process.env.AGORA_HOME = home;
  // Runtime guard for the isolation invariant: AGORA_HOME must be the
  // stub's own temp dir, not any real directory — a lost claim (a future
  // edit dropping the overwrite, or an env leak) fails the test loudly
  // instead of silently pointing at the developer's agora home.
  assert.ok(
    process.env.AGORA_HOME === home &&
      home.startsWith(tmpBase()) &&
      path.basename(home).startsWith("agora-stub-"),
    "AGORA_HOME must be the stub's own temp dir, not any real directory",
  );
  const reply = (res, status, payload) => {
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(payload);
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      state.requests.push({
        method: req.method,
        url: req.url,
        body,
        authorization: req.headers.authorization,
        sessionHeader: req.headers["x-agora-session-id"] ?? null,
      });
      if (req.url !== "/api/v4/task/list" && req.url !== "/api/v4/session/list") {
        reply(res, 404, JSON.stringify({ error: { code: "not_found", message: "stub: no such face" }, meta: {} }));
        return;
      }
      const respond = () => {
        try {
          const failMode = (kind) => (kind === "session" && state.sessionMode) || state.mode;
          const kind = req.url === "/api/v4/session/list" ? "session" : "task";
          if (failMode(kind) === "401" || failMode(kind) === "404") {
            reply(res, Number(failMode(kind)), JSON.stringify({ error: { code: "denied", message: "stub failure" }, meta: {} }));
          } else if (failMode(kind) === "garbage") {
            reply(res, 200, "not-json{");
          } else {
            let result;
            if (kind === "session") {
              result = { items: state.sessions, next_page_token: null };
            } else if (state.pages) {
              // Paged mode: one page per request, token chain ends at the last.
              const page = state.pages.shift() ?? [];
              result = { items: page, next_page_token: state.pages.length ? `p${state.pages.length}` : null };
            } else {
              result = { items: state.tasks, next_page_token: null };
            }
            reply(res, 200, JSON.stringify({ result, meta: {} }));
          }
        } catch {
          /* the client may have aborted (timeout) before our delayed reply */
        }
      };
      if (state.delayMs) setTimeout(respond, state.delayMs).unref();
      else respond();
    });
  });
  server.unref(); // a listening stub must not keep the test process alive
  state.ready = new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      fs.mkdirSync(path.join(home, ".agora"), { recursive: true });
      fs.mkdirSync(path.join(home, "bootstrap", "root"), { recursive: true });
      // agorad v4 F380 artifact shapes (service.json exactly seven keys,
      // root.json exactly five), as agorad client_v4.py discover() reads them.
      fs.writeFileSync(
        path.join(home, ".agora", "service.json"),
        JSON.stringify({
          backend: "v4",
          api_version: 4,
          url: `http://127.0.0.1:${port}`,
          port,
          pid: process.pid,
          version: "4.0.0",
          started_at_ms: Date.now(),
        }),
      );
      fs.writeFileSync(
        path.join(home, ".agora", "root.json"),
        JSON.stringify({
          version: 1,
          principal_id: "pr-stub-root",
          session_id: "ses-stub-root",
          role: "root",
          token_file: "bootstrap/root/credential.token",
        }),
      );
      fs.writeFileSync(state.tokenFile, `${STUB_TOKEN}\n`);
      resolve();
    }),
  );
  boardState = state;
  return state;
};

export const boardReady = () => board().ready;

export const calls = () =>
  fs.readFileSync(process.env.FAKE_TMUX_LOG, "utf8").split("\n").filter(Boolean);

// Latest value written for KEY across set-environment -g KEY VALUE lines.
export const lastValue = (key) => {
  const hit = calls().filter((l) => l.startsWith(`set-environment -g ${key} `)).pop();
  return hit === undefined ? undefined : hit.split(" ").slice(3).join(" ");
};

export const hasUnset = (key) => calls().includes(`set-environment -gu ${key}`);

export const callCount = (re) => calls().filter((l) => re.test(l)).length;

// Wait for pred to become true; a timeout is always a test failure.
export const waitUntil = async (pred, ms = 3000, what = "condition") => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(20);
  }
  if (pred()) return true;
  throw new Error(`waitUntil timeout (${ms}ms): ${what}`);
};

// Build a stub TUI context. `state` is mutable so tests can change tabs,
// tab-enablement, or the router route mid-run (the plugin polls).
export const makeContext = ({
  tabsEnabled = true,
  tabs = [],
  status = {}, // sessionID -> "running" | "idle" (installed contract; busy/retry legacy, both shapes exercised)
  route = { type: "home" },
} = {}) => {
  board(); // isolate this process from the real local agorad before any setup()
  const listeners = [];
  const state = { tabsEnabled, tabs, status, route };
  const context = {
    ui: {
      tabs: {
        enabled: () => state.tabsEnabled,
        list: () => state.tabs.map((t) => ({ ...t })),
      },
      router: { current: () => state.route },
    },
    data: {
      session: { status: (id) => state.status[id] },
      listen: (fn) => {
        listeners.push(fn);
        return () => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
    },
  };
  // Emit a server event the way data.listen delivers it ({details:{type,...}}).
  const emit = (type, data = {}) => {
    for (const fn of [...listeners]) fn({ details: { type, ...data } });
  };
  return { context, state, emit, listeners };
};
