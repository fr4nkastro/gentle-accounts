import { test } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileStore } from "../src/store.ts";
import { readAuthFile, writeAuthFile } from "../src/auth-sync.ts";
import { createBundle, prepareBundle, readBundle, listBundles } from "../src/provider-bundle.ts";
import { buildSessionHome, finishSessionHome, resolveContext, liveSessionHomesOn } from "../src/session-home.ts";
import { runDesktopCli, type DesktopLaunchDeps } from "../src/desktop-launch.ts";
import { sessionBundleEntry, sessionAccountEntry, SESSION_ACCOUNT_ENTRY, readSessionBinding } from "../src/session-binding.ts";
import { captureUsage, readUsage } from "../src/usage.ts";

const token = (name: string, expiry = 100) => ({ type: "oauth", access: "fake-" + name, refresh: "fake-refresh-" + name, expires: expiry, accountId: name });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ga-bundle-test-"));
  const agent = join(root, "agent"); mkdirSync(agent);
  const store = new ProfileStore(agent);
  const fixtures = {
    "work-gpt": { openai: token("work-gpt"), anthropic: token("wrong-claude") },
    "work-claude": { anthropic: token("work-claude"), openai: token("wrong-gpt") },
    "personal-gpt": { openai: token("personal-gpt") },
    "personal-claude": { anthropic: token("personal-claude") }
  };
  for (const [name, auth] of Object.entries(fixtures)) { store.create(name); writeAuthFile(store.authPath(name), auth); }
  store.setCurrent("personal-gpt"); writeAuthFile(join(agent, "auth.json"), { ...fixtures["personal-gpt"], google: { type: "api_key", key: "unbound" } });
  const work = { name: "work", openai: "work-gpt", anthropic: "work-claude" };
  const personal = { name: "personal", openai: "personal-gpt", anthropic: "personal-claude" };
  return { root, store, agent, work, personal, fixtures };
}
test("provider combination uses exact source entries, never global or opposite provider", () => {
 const f = fixture(); createBundle(f.store, f.work); createBundle(f.store, f.personal);
 assert.deepEqual(readBundle(f.store, "work"), f.work);
 assert.deepEqual(listBundles(f.store), [f.personal, f.work]);
 assert.throws(() => createBundle(f.store, f.work));
 assert.throws(() => createBundle(f.store, {...f.work, name: "../bad"}));
 assert.deepEqual(prepareBundle(f.store, f.work).auth, { openai: token("work-gpt"), anthropic: token("work-claude") });
});
test("two isolated homes, both provider sources and global profile stay separate", () => {
 const f = fixture(); const baseDir = join(f.root, "homes");
 const a = buildSessionHome({ sharedAgentDir: f.agent, profile: f.work.openai, bundle: f.work, baseDir });
 const b = buildSessionHome({ sharedAgentDir: f.agent, profile: f.personal.openai, bundle: f.personal, baseDir });
 assert.equal(lstatSync(join(a.home, "auth.json")).isSymbolicLink(), false);
 assert.deepEqual(readAuthFile(join(a.home, "auth.json")), { openai: token("work-gpt"), anthropic: token("work-claude") });
 assert.deepEqual(readAuthFile(join(b.home, "auth.json")), { openai: token("personal-gpt"), anthropic: token("personal-claude") });
 assert.equal(resolveContext(a.home).session?.bundle?.bundle.name, "work");
 assert.deepEqual(liveSessionHomesOn("work-claude", f.agent, baseDir, () => true), [a.home]);
 const before = readFileSync(f.store.authPath("personal-gpt"), "utf8");
 writeAuthFile(join(a.home, "auth.json"), { openai: token("work-gpt", 200), anthropic: token("work-claude", 300) });
 assert.equal(finishSessionHome(a.home, { sharedAgentDir: f.agent }), true);
 assert.deepEqual(readAuthFile(f.store.authPath("work-gpt")), { openai: token("work-gpt", 200), anthropic: token("wrong-claude") });
 assert.deepEqual(readAuthFile(f.store.authPath("work-claude")), { anthropic: token("work-claude", 300), openai: token("wrong-gpt") });
 assert.equal(f.store.current(), "personal-gpt");
 assert.equal(readFileSync(f.store.authPath("personal-gpt"), "utf8"), before);
 assert.equal(finishSessionHome(b.home, { sharedAgentDir: f.agent }), true);
});
test("source conflict never overwrites credentials; private home remains for recovery", () => {
 const f = fixture(); const a = buildSessionHome({ sharedAgentDir: f.agent, profile: f.work.openai, bundle: f.work, baseDir: join(f.root, "homes") });
 writeAuthFile(join(a.home, "auth.json"), { openai: token("work-gpt", 200), anthropic: token("work-claude", 300) });
 writeAuthFile(f.store.authPath("work-claude"), { anthropic: token("new-other-login", 500) });
 assert.equal(finishSessionHome(a.home, { sharedAgentDir: f.agent, stderr: () => {} }), false);
 assert.equal(existsSync(a.home), true);
 assert.deepEqual(readAuthFile(f.store.authPath("work-gpt")), f.fixtures["work-gpt"]);
 assert.deepEqual(readAuthFile(f.store.authPath("work-claude")), { anthropic: token("new-other-login", 500) });
});
test("desktop resume restores full provider bundle, not current global; child receives private home and no API key overrides", async () => {
 const f = fixture(); createBundle(f.store, f.work);
 const file = join(f.root, "conversation.jsonl");
 writeFileSync(file, JSON.stringify({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionBundleEntry(f.work) }) + "\n");
 let calls = 0;
 const deps: DesktopLaunchDeps = {
    env: { OPENAI_API_KEY: "override", ANTHROPIC_AUTH_TOKEN: "override" }, platform: process.platform,
    sessionBaseDir: join(f.root, "homes"), stdout: () => {}, stderr: (m) => assert.fail(m), probeHome: () => f.agent,
    spawn: (call) => {
      calls++;
      const home = call.args[1]!.replace(/^"|"$/g, "");
      assert.equal(call.env.OPENAI_API_KEY, undefined); assert.equal(call.env.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.deepEqual(readAuthFile(join(home, "auth.json")), { openai: token("work-gpt"), anthropic: token("work-claude") });
      assert.equal(resolveContext(home).session?.bundle?.bundle.name, "work");
      const child = execFileSync(process.execPath, ["-e", "const a=JSON.parse(require(\'fs\').readFileSync(require(\'path\').join(process.env.PI_CODING_AGENT_DIR,\'auth.json\'))); if(a.openai.accountId!==\'work-gpt\'||a.anthropic.accountId!==\'work-claude\')process.exit(1); console.log(\'inherited\')"], {env:{...call.env, PI_CODING_AGENT_DIR:home, GENTLE_PI_AGENTS_CHILD:"1"},encoding:"utf8"}).trim();
      assert.equal(child,"inherited");
      assert.equal(call.env.CLAUDE_CONFIG_DIR, f.store.claudeConfigEnv("work-claude"));
      return 0;
    }
 };
 assert.equal(await runDesktopCli(["--mode", "rpc", "--session", file], deps), 0);
 assert.equal(calls, 1);
 assert.equal(f.store.current(), "personal-gpt");
 // A later explicit ordinary binding wins. No silent re-selection.
 assert.deepEqual(readSessionBinding([{ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionBundleEntry(f.work) }, { type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionAccountEntry("personal-gpt") }]), sessionAccountEntry("personal-gpt"));
});
test("missing account or credential refuses to launch before any credentials are changed", async () => {
 const f = fixture(); createBundle(f.store, f.work);
 const file = join(f.root, "conversation.jsonl");
 writeFileSync(file, JSON.stringify({ type: "custom", customType: SESSION_ACCOUNT_ENTRY, data: sessionBundleEntry(f.work) }) + "\n");
 writeAuthFile(f.store.authPath("work-claude"), {});
 let calls = 0; const errors: string[] = [];
 assert.equal(await runDesktopCli(["--mode", "rpc", "--session", file], { env: {}, platform: process.platform, sessionBaseDir: join(f.root, "homes"), stdout: () => {}, stderr: m => errors.push(m), probeHome: () => f.agent, spawn: () => ++calls }), 1);
 assert.equal(calls, 0); assert.match(errors.join(" "), /Missing supported OAuth/);
 assert.equal(f.store.current(), "personal-gpt");
});
test("usage is attributed to serving source instead of the global or first provider", () => {
 const f = fixture();
 assert.equal(captureUsage({store:f.store,settingsFile:join(f.agent,"no-settings"),headers:{"anthropic-ratelimit-unified-5h-utilization":"0.6"},servedProvider:"anthropic",profile:f.work.anthropic,now:1000,captureForGuard:true}), true);
 assert.equal(readUsage(f.store,"work-claude")[0]?.windows[0]?.usedPercent,60);
 assert.deepEqual(readUsage(f.store,"work-gpt"),[]);
 assert.deepEqual(readUsage(f.store,"personal-gpt"),[]);
});
