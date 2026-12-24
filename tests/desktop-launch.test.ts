import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileStore } from "../src/store.ts";
import { switchProfile, readAuthFile, writeAuthFile } from "../src/auth-sync.ts";
import { resolveContext, SESSION_CURRENT } from "../src/session-home.ts";
import { DESKTOP_REQUIRES_SELECTION_ENV, DESKTOP_SESSION_ENV, SESSION_DIR_ENV, sharedSessionDir, isDesktopRpcLaunch, parseReportedHome, readAccountFromSessionFile, runDesktopCli, splitHomeFlags, type DesktopLaunchDeps } from "../src/desktop-launch.ts";
import { SESSION_ACCOUNT_ENTRY, readSessionAccount, sessionAccountEntry } from "../src/session-binding.ts";
import type { SpawnCall } from "../src/cli.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "gentle-accounts-desktop-"));
  const agent = join(root, "agent");
  mkdirSync(agent);
  const store = new ProfileStore(agent);
  for (const name of ["work", "personal", "claude"]) store.create(name);
  store.setCurrent("work");
  const mocks = {
    work: { openai: { type: "oauth", access: "fake-work", refresh: "fake-work", expires: 100 } },
    personal: { openai: { type: "oauth", access: "fake-personal", refresh: "fake-personal", expires: 200 } },
    claude: { anthropic: { type: "oauth", access: "fake-claude", refresh: "fake-claude", expires: 300 } },
  };
  for (const [name, auth] of Object.entries(mocks)) writeAuthFile(store.authPath(name), auth);
  const live = join(agent, "auth.json");
  writeAuthFile(live, mocks.work);
  const errors: string[] = [];
  const calls: SpawnCall[] = [];
  const deps: DesktopLaunchDeps = {
    env: {}, platform: "linux", sessionBaseDir: join(root, "homes"),
    stdout: () => {}, stderr: (s) => errors.push(s),
    probeHome: () => agent,
    spawn: (call) => { calls.push(call); return 0; },
  };
  return { root, agent, store, live, mocks, deps, errors, calls };
}

test("only RPC starts use a private account home; GPUI version/management probes pass through", async () => {
  const f = fixture();
  f.deps.probeHome = () => { throw new Error("unexpected home probe"); };
  assert.equal(isDesktopRpcLaunch(["--version"]), false);
  assert.equal(isDesktopRpcLaunch(["--mode=rpc"]), true);
  assert.equal(isDesktopRpcLaunch(["--mode", "rpc", "--help"]), false);
  assert.equal(await runDesktopCli(["--link", "--version"], f.deps), 0);
  assert.deepEqual(f.calls[0]?.args, ["--link", "--version"]);
  assert.equal(f.calls[0]?.env[DESKTOP_SESSION_ENV], undefined);
});

test("home selectors are consumed for the real-home probe, not forwarded to private home and malformed combinations fail", () => {
  assert.deepEqual(splitHomeFlags(["--home", "/fake home", "--mode", "rpc"]), {
    homeFlags: ["--home", "/fake home"], forwarded: ["--mode", "rpc"],
  });
  assert.throws(() => splitHomeFlags(["--link", "--isolated"]), /conflicting/);
  assert.throws(() => splitHomeFlags(["--home", "--mode", "rpc"]), /needs a path/);
  const f = fixture();
  assert.equal(parseReportedHome("gentle-shell 5.4.0\npi 1.10.0\nhome link " + f.agent + "\n"), f.agent);
  assert.throws(() => parseReportedHome("home link relative-path"), /refusing/);
});

test("two simultaneous desktop tabs have private account state and changing one never changes the other or global account", async () => {
  const f = fixture();
  const original = readFileSync(f.live, "utf8");
  let readyA!: (call: SpawnCall) => void;
  let readyB!: (call: SpawnCall) => void;
  let exitA!: () => void;
  let exitB!: () => void;
  const aStarted = new Promise<SpawnCall>((resolve) => { readyA = resolve; });
  const bStarted = new Promise<SpawnCall>((resolve) => { readyB = resolve; });
  const a = runDesktopCli(["--mode", "rpc"], {
    ...f.deps, spawn: (call) => new Promise<number>((resolve) => { exitA = () => resolve(0); readyA(call); }),
  });
  const aCall = await aStarted;
  f.store.setStartup("personal");
  const b = runDesktopCli(["--mode", "rpc"], {
    ...f.deps, spawn: (call) => new Promise<number>((resolve) => { exitB = () => resolve(0); readyB(call); }),
  });
  const bCall = await bStarted;
  try {
    assert.equal(aCall.env[DESKTOP_SESSION_ENV], "1");
    assert.equal(bCall.env[DESKTOP_SESSION_ENV], "1");
    assert.equal(aCall.env[SESSION_DIR_ENV], sharedSessionDir(f.agent, process.cwd()));
    assert.equal(bCall.env[SESSION_DIR_ENV], aCall.env[SESSION_DIR_ENV]);
    const homeA = aCall.args[1]!;
    const homeB = bCall.args[1]!;
    assert.notEqual(homeA, homeB);
    const aCtx = resolveContext(homeA);
    const bCtx = resolveContext(homeB);
    assert.equal(aCtx.store.current(), "work");
    assert.equal(bCtx.store.current(), "personal");
    const bBefore = readFileSync(bCtx.liveAuthPath, "utf8");
    switchProfile({ store: aCtx.store, liveAuthPath: aCtx.liveAuthPath, env: {}, to: "claude" });
    assert.equal(aCtx.store.current(), "claude");
    assert.equal(bCtx.store.current(), "personal");
    assert.equal(readFileSync(bCtx.liveAuthPath, "utf8"), bBefore);
    assert.deepEqual(readAuthFile(aCtx.liveAuthPath), f.mocks.claude);
    assert.equal(f.store.current(), "work");
    assert.equal(readFileSync(f.live, "utf8"), original);
  } finally { exitA(); exitB(); await Promise.all([a, b]); }
});

test("saved account wins over new-session default on resume; unbound old conversations require explicit selection", async () => {
  const f = fixture();
  const chat = join(f.root, "conversation.jsonl");
  f.store.setStartup("work");
  writeFileSync(chat, JSON.stringify({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionAccountEntry("personal") }) + "\n");
  const seen: string[] = [];
  f.deps.spawn = (call) => {
    seen.push(readFileSync(join(call.args[1]!, SESSION_CURRENT), "utf8").trim());
    return 0;
  };
  assert.equal(await runDesktopCli(["--session", chat, "--mode", "rpc"], f.deps), 0);
  assert.deepEqual(seen, ["personal"]);
  writeFileSync(chat, JSON.stringify({ type: "message", message: "synthetic" }) + "\n");
  f.deps.spawn = (call) => {
    assert.equal(call.env[DESKTOP_REQUIRES_SELECTION_ENV], "1");
    return 0;
  };
  assert.equal(await runDesktopCli(["--session", chat, "--mode", "rpc"], f.deps), 0);
  assert.equal(f.store.current(), "work");
});

test("invalid session binding never falls back to a different account", async () => {
  const f = fixture();
  const path = join(f.root, "bad.jsonl");
  writeFileSync(path, JSON.stringify({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: { version: 1, profile: "../bad" } }) + "\n");
  await assert.rejects(readAccountFromSessionFile(path), /Invalid saved session account/);
  assert.equal(await runDesktopCli(["--session", path, "--mode", "rpc"], f.deps), 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.current(), "work");
  assert.equal(readSessionAccount([
    { type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionAccountEntry("work") },
    { type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionAccountEntry("personal") },
  ]), "personal");
});

test("custom session history location remains authoritative; default path never points into temporary homes", async () => {
  const f = fixture();
  let observed: SpawnCall | undefined;
  f.deps.spawn = (call) => { observed = call; return 0; };
  f.deps.cwd = f.root;
  assert.equal(await runDesktopCli(["--mode", "rpc"], f.deps), 0);
  assert.equal(observed?.env[SESSION_DIR_ENV], sharedSessionDir(f.agent, f.root));
  f.deps.env[SESSION_DIR_ENV] = join(f.root, "custom");
  assert.equal(await runDesktopCli(["--mode", "rpc"], f.deps), 0);
  assert.equal(observed?.env[SESSION_DIR_ENV], f.deps.env[SESSION_DIR_ENV]);
  delete f.deps.env[SESSION_DIR_ENV];
  assert.equal(await runDesktopCli(["--mode", "rpc", "--session-dir", join(f.root, "explicit")], f.deps), 0);
  assert.equal(observed?.env[SESSION_DIR_ENV], undefined);
});
