// Opt-in smoke test: uses the real Gentle Shell CLI but only a temporary, synthetic account store.
// No model requests, browser logins or existing user credentials are used.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "gentle-accounts-rpc-smoke-"));
const agent = join(tmp, "agent");
const profiles = join(agent, "profiles");
mkdirSync(profiles, { recursive: true });
mkdirSync(join(tmp, "config"));
const write = (file, data) => writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
const fake = (name) => ({ ["fixture-" + name]: { type: "oauth", access: "fixture-" + name, refresh: "fixture-" + name, expires: Date.now() + 3600_000 } });
for (const name of ["work", "personal"]) {
  mkdirSync(join(profiles, name), { recursive: true });
  write(join(profiles, name, "auth.json"), fake(name));
}
const fakeOauth = (name) => ({type:"oauth",access:"fixture-"+name, refresh:"fixture-"+name, expires:Date.now()+3600_000});
for (const [name, provider] of [["work-gpt","openai"],["work-claude","anthropic"]]) {
  mkdirSync(join(profiles,name),{recursive:true}); write(join(profiles,name,"auth.json"),{[provider]:fakeOauth(name)});
}
writeFileSync(join(profiles, "current"), "work\n");
write(join(agent, "auth.json"), fake("work"));
write(join(agent, "settings.json"), { packages: [resolve(repo)] });
const baseline = readFileSync(join(agent, "auth.json"), "utf8");
const entry = join(repo, "bin", "gentle-accounts-gpui.mjs");
const keep = ["PATH", "Path", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "SYSTEMDRIVE", "HOMEDRIVE", "HOMEPATH"];
const env = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
Object.assign(env, { HOME: tmp, USERPROFILE: tmp, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  GENTLE_PI_CONFIG_HOME: join(tmp, "config"), GENTLE_SHELL_NO_AUTO_SETUP: "1", GENTLE_SHELL_INTERACTIVE_HOST: "1" });

function launch(extra = []) {
  const ch = spawn(process.execPath, [entry, "--home", agent, "--mode", "rpc", "--no-mcp", "--no-skills", "--no-context-files", ...extra], {
    env, cwd: repo, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let counter = 0, stderr = "";
  const observed = [];
  const pending = new Map();
  const lines = createInterface({ input: ch.stdout });
  ch.stderr.on("data", (b) => { stderr = (stderr + b.toString()).slice(-4000); });
  lines.on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      if (observed.length < 12) observed.push({ type: msg.type, id: msg.id, command: msg.command });
      const resolve = pending.get(msg.id);
      if (msg.type === "response" && resolve) { pending.delete(msg.id); resolve(msg); }
    } catch {}
  });
  const rpc = (type, params = {}) => new Promise((resolve, reject) => {
    const id = "check-" + ++counter;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("RPC timeout " + type + ": " + stderr + " observed=" + JSON.stringify(observed) + " exit=" + ch.exitCode)); }, 65000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    ch.stdin.write(JSON.stringify({ id, type, ...params }) + "\n");
  });
  const close = async () => {
    ch.stdin.end();
    if (ch.exitCode === null) {
      const timer = setTimeout(() => ch.kill(), 10000);
      await once(ch, "close"); clearTimeout(timer);
    }
    lines.close();
  };
  return { ch, rpc, close };
}
function homes() {
  // Windows uses a plain base name; POSIX includes the OS uid.
  const base = join(tmp, typeof process.getuid === "function" ? "gentle-accounts-" + process.getuid() : "gentle-accounts");
  return readdirSync(base).map((dir) => join(base, dir));
}
const a = launch(["--no-session"]);
let b, resumed, mixed;
try {
  const commands = await a.rpc("get_commands");
  assert.equal(commands.success, true, JSON.stringify(commands));
  assert.ok(commands.data.commands.some((c) => c.name === "gentle-accounts"));
  const homeA = homes()[0];
  assert.equal(readFileSync(join(homeA, ".gentle-accounts-current"), "utf8").trim(), "work");
  writeFileSync(join(profiles, "startup"), "personal\n");
  b = launch(["--no-session"]);
  const cmdsB = await b.rpc("get_commands");
  assert.equal(cmdsB.success, true);
  assert.ok(cmdsB.data.commands.some((c) => c.name === "gentle-accounts"));
  const homeB = homes().find((path) => path !== homeA);
  assert.ok(homeB);
  assert.equal(readFileSync(join(homeB, ".gentle-accounts-current"), "utf8").trim(), "personal");
  const beforeB = readFileSync(join(homeB, "auth.json"), "utf8");
  const switched = await a.rpc("prompt", { message: "/gentle-accounts personal" });
  assert.equal(switched.success, true, JSON.stringify(switched));
  // The command's persistence completes asynchronously with respect to the RPC acknowledgement.
  for (let i = 0; i < 40 && readFileSync(join(homeA, ".gentle-accounts-current"), "utf8").trim() !== "personal"; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(readFileSync(join(homeA, ".gentle-accounts-current"), "utf8").trim(), "personal");
  assert.equal(readFileSync(join(homeB, "auth.json"), "utf8"), beforeB);
  assert.equal(readFileSync(join(agent, "auth.json"), "utf8"), baseline);
  assert.equal(readFileSync(join(profiles, "current"), "utf8").trim(), "work");
  console.log("PASS: two live GPUI-compatible RPC processes loaded the plugin; switching A preserved B and the shared account.");
  writeFileSync(join(profiles, "startup"), "work\n");
  const conversation = join(tmp, "synthetic-resume.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(conversation, [
    { type: "session", version: 3, id: randomUUID(), timestamp, cwd: repo },
    { type: "custom", id: "fixture-account", parentId: null, timestamp, customType: "gentle-accounts:session-account/v1", data: { version: 1, profile: "personal" } },
  ].map(JSON.stringify).join("\n") + "\n");
  resumed = launch(["--session", conversation]);
  const cmdsResumed = await resumed.rpc("get_commands");
  assert.equal(cmdsResumed.success, true);
  const homeResumed = homes().find((path) => path !== homeA && path !== homeB);
  assert.ok(homeResumed);
  assert.equal(readFileSync(join(homeResumed, ".gentle-accounts-current"), "utf8").trim(), "personal");
  assert.equal(readFileSync(join(profiles, "current"), "utf8").trim(), "work");
  console.log("PASS: real RPC resumed a synthetic chat on its saved personal account despite the work default.");
  const created = await resumed.rpc("prompt",{message:"/gentle-accounts bundle create work-both work-gpt work-claude"});
  assert.equal(created.success,true);
  const definition = join(profiles,".provider-bundles","work-both.json");
  for(let i=0;i<60;i++){try{readFileSync(definition);break;}catch{await new Promise(r=>setTimeout(r,100));}}
  assert.deepEqual(JSON.parse(readFileSync(definition,"utf8")), {name:"work-both",openai:"work-gpt",anthropic:"work-claude"});
  const selected = await resumed.rpc("prompt",{message:"/gentle-accounts bundle use work-both"});
  assert.equal(selected.success,true);
  for(let i=0;i<60&&!readFileSync(conversation,"utf8").includes('"version":2');i++) await new Promise(r=>setTimeout(r,100));
  assert.ok(readFileSync(conversation,"utf8").includes('"version":2'), "bundle binding was not persisted");
  // Prior home still has the old account. No in-place credential change.
  assert.equal(readFileSync(join(homeResumed,".gentle-accounts-current"),"utf8").trim(),"personal");
  await resumed.close(); resumed = undefined;
  mixed=launch(["--session",conversation]);
  assert.equal((await mixed.rpc("get_commands")).success,true);
  const homeMixed = homes().find(path=>path!==homeA&&path!==homeB);
  assert.ok(homeMixed);
  const mixedAuth=JSON.parse(readFileSync(join(homeMixed,"auth.json"),"utf8"));
  assert.deepEqual(Object.keys(mixedAuth).sort(),["anthropic","openai"]);
  assert.equal(mixedAuth.openai.access,"fixture-work-gpt");
  assert.equal(mixedAuth.anthropic.access,"fixture-work-claude");
  assert.equal(readFileSync(join(agent,"auth.json"),"utf8"),baseline);
  const marker=JSON.parse(readFileSync(join(homeMixed,".gentle-accounts-session.json"),"utf8"));
  assert.equal(marker.bundle.bundle.name,"work-both");
  console.log("PASS: real RPC creates, binds and reopens the mixed bundle; both accounts are present and the other tab/global auth remain unchanged.");
} finally {
  await Promise.all([a.close(), b?.close(), resumed?.close(), mixed?.close()]);
}
