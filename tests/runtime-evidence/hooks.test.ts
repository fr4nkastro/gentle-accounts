import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";

// Only auth.json paths are virtual. All profile/current/marker operations use the real filesystem.
const real = { ...fs };
const auth = new Map<string, string>();
let root = "";
let agentDir = "";
const credential = (p: unknown) => typeof p === "string" && /[\\/]auth\.json(?:\.|$)/.test(p);
const safe = (p: string) => { if (!p.startsWith(root + sep)) throw new Error("out-of-fixture credential access"); };
const virtualFs = {
  existsSync(p: any) { if (!credential(p)) return real.existsSync(p); safe(p); return auth.has(p); },
  readFileSync(p: any, opts: any) { if (!credential(p)) return real.readFileSync(p, opts); safe(p); if (!auth.has(p)) throw new Error("missing virtual auth"); return auth.get(p)!; },
  writeFileSync(p: any, data: any, opts: any) { if (!credential(p)) return real.writeFileSync(p, data, opts); safe(p); if (opts?.flag === "wx" && auth.has(p)) throw Object.assign(new Error("exists"), { code: "EEXIST" }); auth.set(p, String(data)); },
  renameSync(a: any, b: any) { if (!credential(a) && !credential(b)) return real.renameSync(a, b); safe(a); safe(b); if (!auth.has(a)) throw new Error("missing virtual temp"); auth.set(b, auth.get(a)!); auth.delete(a); },
  lstatSync(p: any, ...args: any[]) { if (!credential(p)) return (real.lstatSync as any)(p, ...args); safe(p); if (!auth.has(p)) throw new Error("missing virtual auth"); return { isSymbolicLink: () => false }; },
};

const { default: plugin } = await import("../../src/index.ts");
const { ProfileStore } = await import("../../src/store.ts");
const { SESSION_MARKER, SESSION_CURRENT } = await import("../../src/session-home.ts");
const { SESSION_ACCOUNT_ENTRY } = await import("../../src/session-binding.ts");

async function withHarness(fn: (h: any) => Promise<void>) {
  Object.assign(fs, virtualFs);
  syncBuiltinESMExports();
  root = real.mkdtempSync(join(tmpdir(), "accounts-hook-evidence-"));
  const shared = join(root, "shared"); agentDir = join(root, "private");
  real.mkdirSync(shared); real.mkdirSync(agentDir);
  const savedEnv = Object.fromEntries(["GENTLE_ACCOUNTS_DESKTOP_SESSION", "CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"].map(key => [key, process.env[key]]));
  process.env.GENTLE_ACCOUNTS_DESKTOP_SESSION = "1";
  process.env.HOME = root; process.env.USERPROFILE = root;
  const store = new ProfileStore(shared, { currentPath: join(agentDir, SESSION_CURRENT) });
  const entries: any[] = [], commands = new Map<string, any>(), hooks = new Map<string, any>(), notes: any[] = [];
  let refreshes = 0, aborts = 0, sessionIdReads = 0, failAppend = false;
  try {
    store.create("wrong"); store.create("selected"); store.setCurrent("wrong");
    real.writeFileSync(join(agentDir, SESSION_MARKER), JSON.stringify({ version: 1, sharedAgentDir: shared, profile: "wrong", pid: process.pid, createdAt: "fictional" }));
    const pi = { on: (name: string, f: any) => hooks.set(name, f), registerCommand: (name: string, c: any) => commands.set(name, c), appendEntry: (customType: string, data: any) => { if (failAppend) throw new Error("fixture persistence failure"); entries.push({ type: "custom", customType, data }); } };
    const ctx: any = { mode: "rpc", hasUI: false, isIdle: () => true, model: { provider: "fictional", id: "matching-model" }, sessionManager: { getEntries: () => entries, getSessionId: () => { sessionIdReads++; return "fictional-session"; } }, modelRegistry: { refresh: async () => { refreshes++; } }, ui: { notify: (message: string, type: string) => notes.push({ message, type }) }, abort: () => { aborts++; }, shutdown: () => {} };
    plugin(pi as any, { agentDir: () => agentDir, setInterval: () => ({}), clearInterval: () => {}, runClaudeStatus: async () => { throw new Error("disabled"); } });
    await fn({ store, entries, commands, hooks, ctx, notes, refreshes: () => refreshes, aborts: () => aborts, sessionIdReads: () => sessionIdReads, failPersistence: () => { failAppend = true; }, noAuthFiles: () => [store.authPath("wrong"), store.authPath("selected"), join(agentDir, "auth.json")].every(path => !real.existsSync(path)) });
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const key of Object.keys(virtualFs) as (keyof typeof virtualFs)[]) (fs as any)[key] = real[key];
    syncBuiltinESMExports();
    auth.clear(); real.rmSync(root, { recursive: true, force: true });
  }
}

test("bundle list preserves verified proof and clear requires reopen", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  await h.commands.get("gentle-accounts").handler("bundle list", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
  await h.commands.get("gentle-accounts").handler("bundle clear selected", h.ctx);
  assert.equal(h.entries.at(-1).data.profile, "selected");
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("bundle use invalidates proof until reopen", async () => withHarness(async h => {
  const oauth = { type: "oauth", access: "fixture", refresh: "fixture", expires: 123 };
  auth.set(h.store.authPath("wrong"), JSON.stringify({ anthropic: oauth }));
  auth.set(h.store.authPath("selected"), JSON.stringify({ openai: oauth }));
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  await h.commands.get("gentle-accounts").handler("bundle create sample selected wrong", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
  await h.commands.get("gentle-accounts").handler("bundle use sample", h.ctx);
  assert.equal(h.entries.at(-1).data.bundle.name, "sample");
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("expect rejects usage, idle and non-private contexts without writing", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  const count = h.entries.length;
  await h.commands.get("gentle-accounts-expect").handler("verify extra", h.ctx);
  assert.match(h.notes.at(-1).message, /^Usage:/);
  h.ctx.isIdle = () => false;
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  assert.match(h.notes.at(-1).message, /idle isolated/);
  h.ctx.isIdle = () => true;
  delete process.env.GENTLE_ACCOUNTS_DESKTOP_SESSION;
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  assert.match(h.notes.at(-1).message, /idle isolated/);
  assert.equal(h.entries.length, count);
}));

test("a forged current and binding followed by a noop cannot manufacture proof", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  h.store.setCurrent("selected");
  h.entries.push({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: { version: 1, profile: "selected" } });
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("failed switch refresh cannot be recovered by a noop, but a real switch can recover", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional selected", h.ctx);
  h.ctx.modelRegistry.refresh = async () => { throw new Error("refresh failed"); };
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  assert.equal(h.store.current(), "selected");
  assert.equal(h.notes.at(-1).type, "error");
  h.ctx.modelRegistry.refresh = async () => {};
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts").handler("wrong", h.ctx);
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("metadata changed during switch refresh cannot become application provenance", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  h.ctx.modelRegistry.refresh = async () => { h.store.setCurrent("wrong"); };
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  h.entries.push({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: { version: 1, profile: "wrong" } });
  h.ctx.modelRegistry.refresh = async () => {};
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("unprotected context without a session manager is not blocked", async () => withHarness(async h => {
  delete h.ctx.sessionManager;
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
}));

test("metadata-only account changes cannot manufacture application proof", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  h.store.setCurrent("selected");
  h.entries.push({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: { version: 1, profile: "selected" } });
  await h.commands.get("gentle-accounts-expect").handler("set fictional selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("known protected session fails closed if entries disappear or become unavailable", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  const saved = h.entries.splice(1);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  h.entries.push(...saved);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  delete h.ctx.sessionManager.getEntries;
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
}));

test("failed account switch invalidates proof and explicit correction recovers", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  await h.commands.get("gentle-accounts").handler("nonexistent", h.ctx);
  assert.equal(h.store.current(), "wrong");
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  h.ctx.model = { provider: "other", id: "matching-model" };
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
  assert.match(h.notes.at(-1).message, /expected provider=fictional, account=wrong; observed provider=other, account=wrong/);
  h.ctx.model = { provider: "fictional", id: "matching-model" };
  await h.commands.get("gentle-accounts").handler("wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
}));

test("invalid set invalidates prior proof", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set INVALID wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set INVALID wrong", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("a deliberate new set recovers an interrupted older marker", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  h.entries.push({ type: "custom", customType: "gentle-accounts:expect-marker/v1", data: { version: 1, sessionId: "fictional-session", revision: "malformed" } });
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("deleted latest expectation remains protected across resume", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  const index = h.entries.findIndex((e: any) => e.customType === "gentle-accounts:expect/v1");
  h.entries.splice(index, 1);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.hooks.get("session_start")({ reason: "resume" }, h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
}));

test("notification failure cannot bypass a blocked request", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional selected", h.ctx);
  h.ctx.ui.notify = () => { throw new Error("notification unavailable"); };
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("partial write cannot reuse older expectation and malformed markers fail closed", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.entries.push({ type: "custom", customType: "gentle-accounts:expect-marker/v1", data: { version: 1, sessionId: "fictional-session", revision: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" } });
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  h.entries.at(-1).data.revision = "malformed";
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
}));

test("failed expectation save does not block a different unprotected conversation", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  h.failPersistence();
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  const originalDir = agentDir;
  const neighborDir = join(root, "neighbor-private");
  real.mkdirSync(neighborDir);
  const neighborStore = new ProfileStore(h.store.agentDir, { currentPath: join(neighborDir, SESSION_CURRENT) });
  neighborStore.setCurrent("selected");
  real.writeFileSync(join(neighborDir, SESSION_MARKER), JSON.stringify({ version: 1, sharedAgentDir: h.store.agentDir, profile: "selected", pid: process.pid, createdAt: "fictional" }));
  const neighbor = { ...h.ctx, sessionManager: { getEntries: () => [], getSessionId: () => "neighbor" } };
  agentDir = neighborDir;
  h.hooks.get("before_provider_request")({}, neighbor);
  assert.equal(h.aborts(), 0);
  assert.equal(neighborStore.current(), "selected");
  agentDir = originalDir;
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  assert.equal(h.store.current(), "wrong");
}));

test("model selection racing refresh invalidates verification", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  h.ctx.modelRegistry.refresh = async () => { h.hooks.get("model_select")({}, h.ctx); };
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("unprotected legacy context without getEntries is not blocked", async () => withHarness(async h => {
  delete h.ctx.sessionManager.getEntries;
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
}));

test("explicit expectation blocks wrong account until switched and verified", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional selected", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("guard detects provider, model, binding and session changes and requires fresh verification", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
  h.ctx.model = { provider: "other", id: "matching-model" };
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  assert.match(h.notes.at(-1).message, /expected provider=fictional, account=wrong; observed provider=other, account=wrong/);
  h.ctx.model = { provider: "fictional", id: "matching-model" };
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("model_select")({}, h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 3);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.ctx.sessionManager.getSessionId = () => "another-session";
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 4);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.entries.push({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: { version: 1, profile: "selected" } });
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 5);
  assert.equal(h.store.current(), "wrong");
  assert.equal(h.noAuthFiles(), true);
}));

test("protected resume and shutdown require new proof; failed persistence fails closed", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  await h.hooks.get("session_start")({ reason: "resume" }, h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("session_shutdown")({}, h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
  h.failPersistence();
  await h.commands.get("gentle-accounts-expect").handler("set fictional selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 3);
  assert.equal(h.store.current(), "wrong");
}));

test("failed refresh and missing private marker or binding fail closed", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  h.ctx.modelRegistry.refresh = async () => { throw new Error("fixture refresh failure"); };
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  h.ctx.modelRegistry.refresh = async () => {};
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  const marker = join(agentDir, SESSION_MARKER);
  const saved = real.readFileSync(marker, "utf8");
  real.writeFileSync(marker, "invalid");
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
  real.writeFileSync(marker, saved);
  h.entries.splice(0, 1);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 3);
  assert.equal(h.store.current(), "wrong");
}));

test("bundle expectation verifies the explicit provider source, not private current", async () => withHarness(async h => {
  const bundle = { name: "fictional-bundle", openai: "selected", anthropic: "wrong" };
  real.writeFileSync(join(agentDir, SESSION_MARKER), JSON.stringify({ version: 1, sharedAgentDir: h.store.agentDir, profile: "wrong", pid: process.pid, createdAt: "fictional", bundle: { bundle, initial: { openai: "a".repeat(64), anthropic: "b".repeat(64) } } }));
  h.ctx.model = { provider: "openai", id: "matching-model" };
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("set openai selected", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
  assert.equal(h.store.current(), "wrong");
  h.ctx.model = { provider: "anthropic", id: "matching-model" };
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  assert.equal(h.noAuthFiles(), true);
}));

test("real plugin selects a private account and persists only a profile binding", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  assert.equal(h.store.current(), "wrong");
  assert.deepEqual(h.entries.at(-1), { type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: { version: 1, profile: "wrong" } });
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  assert.equal(h.store.current(), "selected");
  assert.deepEqual(h.entries.at(-1), { type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: { version: 1, profile: "selected" } });
  assert.equal(h.refreshes(), 1);
  assert.equal(h.noAuthFiles(), true);
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  assert.equal(h.store.current(), "selected");
  assert.equal(h.refreshes(), 1);
  const reads = h.sessionIdReads();
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
  assert.equal(h.sessionIdReads(), reads);
}));

test("unbound resume accepts explicit current confirmation but cannot create protected provenance", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "resume" }, h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts").handler("wrong", h.ctx);
  assert.equal(h.entries.at(-1).data.profile, "wrong");
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts-expect").handler("set fictional wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  await h.commands.get("gentle-accounts").handler("wrong", h.ctx);
  await h.commands.get("gentle-accounts-expect").handler("verify", h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 2);
}));

test("unbound legacy resume accepts explicit current confirmation without a session id", async () => withHarness(async h => {
  delete h.ctx.sessionManager.getSessionId;
  await h.hooks.get("session_start")({ reason: "resume" }, h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts").handler("wrong", h.ctx);
  assert.equal(h.entries.at(-1).data.profile, "wrong");
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("unbound resume aborts before request until real command selection", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "resume" }, h.ctx);
  assert.equal(h.store.current(), "wrong");
  assert.deepEqual(h.entries, []);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  assert.equal(h.store.current(), "selected");
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
}));

test("a persistence failure blocks a request even after the account switch", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  h.failPersistence();
  await h.commands.get("gentle-accounts").handler("selected", h.ctx);
  assert.equal(h.store.current(), "selected");
  assert.equal(h.entries.at(-1).data.profile, "wrong");
  assert.equal(h.notes.at(-1).type, "error");
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 1);
  assert.equal(h.noAuthFiles(), true);
}));

test("unprotected model changes and shutdown do not arm request guard", async () => withHarness(async h => {
  await h.hooks.get("session_start")({ reason: "new" }, h.ctx);
  assert.equal(h.hooks.has("model_select"), true);
  assert.equal(h.hooks.has("model_change"), false);
  const reads = h.sessionIdReads();
  h.ctx.model = { provider: "fictional", id: "other-model" };
  h.hooks.get("before_provider_request")({}, h.ctx);
  h.hooks.get("session_shutdown")({}, h.ctx);
  h.hooks.get("before_provider_request")({}, h.ctx);
  assert.equal(h.aborts(), 0);
  assert.equal(h.sessionIdReads(), reads);
}));
