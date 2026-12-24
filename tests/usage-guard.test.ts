import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import gentleProfiles from "../src/index.ts";
import { quotaGuardHit, UNKNOWN_RESET_MAX_AGE_MS } from "../src/usage-guard.ts";
import { readUsage, type UsageSnapshot } from "../src/usage.ts";
import { getQuotaGuard, setQuotaGuard, setUsageBox, settingsPath, setShowEmail, getShowEmail } from "../src/settings.ts";
import { ProfileStore } from "../src/store.ts";
import { buildSessionHome, resolveContext } from "../src/session-home.ts";
import { DESKTOP_SESSION_ENV } from "../src/desktop-launch.ts";

const now = 1700000000000;
const snapshot = (usedPercent: number, resetAt: number | null = now + 10000, provider = "openai", fetchedAt = now): UsageSnapshot => ({ provider, fetchedAt, windows: [{ label: "5h", usedPercent, resetAt }] });

test("guard only pauses on the selected provider at or above an enabled threshold", () => {
  assert.equal(quotaGuardHit([snapshot(79.9)], "openai", 80, now), undefined);
  assert.equal(quotaGuardHit([snapshot(80)], "openai", 80, now)?.window.usedPercent, 80);
  assert.equal(quotaGuardHit([snapshot(93, now+1,"anthropic")], "openai", 80, now), undefined);
  assert.equal(quotaGuardHit([snapshot(99)], "openai", null, now), undefined);
  assert.equal(quotaGuardHit([snapshot(99)], undefined, 80, now), undefined);
  assert.equal(quotaGuardHit([snapshot(99)], "openai", 0, now), undefined);
  assert.equal(quotaGuardHit([snapshot(99,now)], "openai", 80, now), undefined);
  assert.equal(quotaGuardHit([snapshot(99, now+5, "openai", now+1)], "openai", 80, now), undefined);
  assert.equal(quotaGuardHit([snapshot(99, null, "openai", now-UNKNOWN_RESET_MAX_AGE_MS)], "openai", 80, now), undefined);
  assert.ok(quotaGuardHit([snapshot(99, null, "openai", now-1000)], "openai", 80, now));
  assert.equal(quotaGuardHit([snapshot(99,now+1,"openai",now-1000), snapshot(30)], "openai", 80, now), undefined);
  const mixed = snapshot(85); mixed.windows.push({ label: "week", usedPercent: 96, resetAt: now+20000 });
  assert.equal(quotaGuardHit([mixed], "openai", 80, now)?.window.label, "week");
});

test("guard setting is opt-in and preserves unrelated settings", () => {
  const root = mkdtempSync(join(tmpdir(), "ga-guard-settings-"));
  try { const file = settingsPath(root); assert.equal(getQuotaGuard(file), null); setShowEmail(file, true); setQuotaGuard(file, 85); assert.equal(getQuotaGuard(file), 85); assert.equal(getShowEmail(file), true); assert.throws(() => setQuotaGuard(file, 101)); setQuotaGuard(file, null); assert.equal(getQuotaGuard(file), null); }
  finally { rmSync(root, { recursive: true, force: true }); }
});

// Exercise the same registered events and slash command as the GPUI RPC extension; no model calls.
test("isolated session pauses, exposes explicit choice, does not resend or disturb another session", async () => {
  const root = mkdtempSync(join(tmpdir(), "ga-guard-integration-"));
  const keys = ["PI_CODING_AGENT_DIR", DESKTOP_SESSION_ENV, "GENTLE_PI_AGENTS_CHILD", "CLAUDE_CONFIG_DIR"];
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    const shared = join(root, "agent"); const s = new ProfileStore(shared); s.create("work"); s.create("personal"); s.setCurrent("work");
    const expiration = Date.now()+3600000; const auth = (x: string) => JSON.stringify({ openai: {type:"oauth", access:"fixture-"+x, refresh:"fixture-"+x, expires:expiration} });
    writeFileSync(join(s.profileDir("work"),"auth.json"),auth("work")); writeFileSync(join(s.profileDir("personal"),"auth.json"),auth("personal"));
    writeFileSync(join(shared,"auth.json"),auth("work")); writeFileSync(join(shared,"settings.json"),"{}");
    mkdirSync(join(root,"a")); mkdirSync(join(root,"b"));
    const a = buildSessionHome({sharedAgentDir:shared,profile:"work",baseDir:join(root,"a")});
    const b = buildSessionHome({sharedAgentDir:shared,profile:"personal",baseDir:join(root,"b")});
    process.env.PI_CODING_AGENT_DIR = a.home; process.env[DESKTOP_SESSION_ENV] = "1"; delete process.env.GENTLE_PI_AGENTS_CHILD;
    const events = new Map<string,(event:any,ctx:any)=>any>(); const commands = new Map<string,any>(); const entries: any[] = [];
    gentleProfiles({on:(name:string,fn:any)=>events.set(name,fn), registerCommand:(n:string,c:any)=>commands.set(n,c), appendEntry:(type:string,data:any)=>entries.push({type,data})} as unknown as ExtensionAPI, { runClaudeStatus:async()=>"", setInterval:()=>({unref(){}}), clearInterval:()=>{} });
    let aborts=0, picked: string | undefined, idle = true, dialogs=0; const notes: string[] = [];
    const ctx = {mode:"rpc", hasUI:true, isIdle:()=>idle, model:{provider:"openai"}, modelRegistry:{refresh:async()=>{}}, sessionManager:{getEntries:()=>[]}, abort:()=>aborts++, ui:{notify:(m:string)=>notes.push(m),select:async (_title:string, rows:string[])=>{ dialogs++; assert.ok(rows.includes("personal")); return picked; },setStatus:()=>{}}};
    const command = commands.get("gentle-accounts").handler;
    await command("usage guard 80",ctx); assert.equal(getQuotaGuard(settingsPath(shared)),80);
    await command("usage guard 0",ctx); assert.equal(getQuotaGuard(settingsPath(shared)),80);
    setUsageBox(settingsPath(shared), false); // cosmetics do not disable an explicitly enabled guard
    await events.get("after_provider_response")!({headers:{"x-codex-primary-used-percent":"85","x-codex-primary-window-minutes":"300","x-codex-primary-reset-at":String(Math.floor(Date.now()/1000)+3600)}},ctx);
    assert.equal(aborts,0); assert.equal(readUsage(s,"work")[0].windows[0].usedPercent,85); assert.equal(readUsage(s,"personal").length,0);
    await events.get("before_provider_request")!({},ctx); assert.equal(aborts,1);
    assert.deepEqual(await events.get("input")!({text:"private prompt",source:"extension"},ctx),{action:"handled"}); assert.equal(dialogs,0);
    // A human opening a blocked request can choose Wait/cancel. No automatic account change.
    assert.deepEqual(await events.get("input")!({text:"private prompt",source:"rpc"},ctx),{action:"handled"}); assert.equal(dialogs,1); assert.equal(resolveContext(a.home).store.current(),"work");
    idle=false; picked="personal"; await events.get("input")!({text:"queued prompt",source:"rpc"},ctx); assert.equal(dialogs,1); idle=true;
    assert.deepEqual(await events.get("input")!({text:"private prompt",source:"rpc"},ctx),{action:"handled"}); assert.equal(dialogs,2);
    assert.equal(resolveContext(a.home).store.current(),"personal"); assert.equal(resolveContext(b.home).store.current(),"personal"); assert.equal(s.current(),"work"); assert.equal(readFileSync(join(shared,"auth.json"),"utf8"),auth("work"));
    assert.ok(entries.some((x)=>x.data.profile==="personal")); assert.equal(await events.get("input")!({text:"new prompt",source:"rpc"},ctx),undefined);
    assert.ok(notes.some((x)=>/85%/.test(x))); assert.ok(notes.every((x)=>!x.includes("private prompt")&&!x.includes("fixture-")));
    await command("usage guard off",ctx); assert.equal(getQuotaGuard(settingsPath(shared)),null);
    // A bare shared RPC cannot offer a cross-tab switch even with a stored guard preference.
    process.env.PI_CODING_AGENT_DIR=shared; setQuotaGuard(settingsPath(shared),80); assert.equal(await events.get("input")!({text:"hello",source:"rpc"},ctx),undefined); assert.equal(s.current(),"work");
  } finally { for(const k of keys) { if(previous[k]===undefined) delete process.env[k]; else process.env[k]=previous[k]; } rmSync(root,{recursive:true,force:true}); }
});
