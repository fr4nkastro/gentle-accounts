import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { PLUGIN_LABEL, type ClaudeStatusRunner } from "./account.ts";
import { createStatusBar, type TimerHandle } from "./status-bar.ts";
import { ProfileStore, MISSING_PROFILE_MESSAGE, SESSION_PROFILE_DELETE_MESSAGE, runStartupCommand, validateProfileName } from "./store.ts";
import { LAUNCH_PROFILE_ENV, applyCurrentProfileEnv, applyStartupProfile, assertProfileReadable, ensureDefaultProfile, switchProfile } from "./auth-sync.ts";
import { migrateToLinkedAuth } from "./auth-migrate.ts";
import { commandName, interfaceLanguage, isDesktopHost, t } from "./i18n.ts";
import { rpcMenuAvailable, runRpcMenu, showRpcUsage } from "./menu/rpc.ts";
import { menuAvailable, runAccountsMenu, showUsageBox, type MenuFlows, type Report } from "./menu/run.ts";
import type { Feedback } from "./menu/view.ts";
import { claudeLoginCommand, loginHint } from "./login.ts";
import { renameProfile } from "./rename.ts";
import { getShowEmail, getUsageBox, getQuotaGuard, setQuotaGuard, runEmailCommand, runUsageCommand, settingsPath } from "./settings.ts";
import { liveSessionHomesOn, resolveContext } from "./session-home.ts";
import { DESKTOP_SESSION_ENV, DESKTOP_REQUIRES_SELECTION_ENV } from "./desktop-launch.ts";
import { readSessionAccount, readSessionBinding, sessionAccountEntry, sessionBundleEntry, SESSION_ACCOUNT_ENTRY } from "./session-binding.ts";
import { bundleSource, createBundle, listBundles, prepareBundle, readBundle, sameBundle } from "./provider-bundle.ts";
import { captureUsage, readUsage, usageGlance } from "./usage.ts";
import { quotaGuardHit, type GuardHit } from "./usage-guard.ts";
import { NATIVE_USAGE_UNAVAILABLE_MESSAGE, openNativeUsage } from "./usage-chain.ts";
import { buildUsageModel, renderUsageBox } from "./usage-view.ts";
import { randomUUID } from "node:crypto";
import { EXPECT_ENTRY, EXPECT_MARKER, expectation, guardSnapshot } from "./session-guard.ts";

/** Same command without the `gentle:` prefix, reachable from the Gentle Shell desktop app. */
export const ACCOUNTS_ALIAS = "gentle-accounts";

/** Set by gentle-pi in the environment of every subagent process it starts. */
const SUBAGENT_ENV = "GENTLE_PI_AGENTS_CHILD";

const USAGE = [
  "/gentle:accounts                 open the accounts menu (picker without the TUI)",
  "/gentle:accounts menu            open the accounts menu",
  "/gentle:accounts <name>          switch to <name>",
  "/gentle:accounts list            list profiles (* marks the active one)",
  "/gentle:accounts current         show the active profile",
  "/gentle:accounts create <name>   create an empty profile",
  "/gentle:accounts delete <name>   delete a profile (asks for confirmation)",
  "/gentle:accounts rename <old> <new>  rename a profile (its logins move with it)",
  "/gentle:accounts login claude    show the command that logs the active profile into Claude Code",
  "/gentle:accounts session [<name>|last]  show, set or clear the profile new sessions start on (alias: startup)",
  "/gentle:accounts email [show|hide]      show or set whether the status bar shows the full email",
  "/gentle:accounts usage [on|off]         open the per-account usage box, or turn it on or off",
  "/gentle:accounts usage all              open the native usage, then the per-account usage box",
  "/gentle:accounts usage guard [1-100|off|choose]  configure the opt-in usage pause or choose a session account",
  "/gentle:accounts bundle create <name> <openai-profile> <anthropic-profile>",
  "/gentle:accounts bundle [list|use <name>|clear <account>]  select for this conversation; reopen to activate",
].join("\n");

const SUBCOMMANDS = ["menu", "list", "current", "create", "delete", "rename", "login", "session", "startup", "email", "usage", "bundle"];

function notify(ctx: ExtensionCommandContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  ctx.ui.notify(message, type);
}

const UNSET_DIR = "(unset: Claude Code default)";

/** Test seams; pi calls the factory with the API only. */
export interface ExtensionDeps {
  agentDir?: () => string;
  runClaudeStatus?: ClaudeStatusRunner;
  setInterval?: (fn: () => void, ms: number) => TimerHandle;
  clearInterval?: (handle: TimerHandle) => void;
}

function displayDir(store: ProfileStore, name: string): string {
  return store.claudeConfigEnv(name) ?? UNSET_DIR;
}

export interface SwitchFlowOptions {
  ctx: ExtensionContext;
  store: ProfileStore;
  liveAuthPath: string;
  target: string;
  report: Report;
  refreshStatus: () => Promise<void>;
  /** True outside a launcher session home: the switch moves the shared profile, so it reaches every other open session. */
  shared?: boolean;
  persistAccount?: (profile: string) => void;
  invalidateGuard?: () => void;
  applicationResult?: (status: "pending" | "switched" | "noop" | "failed") => void;
}

/**
 * The one safe switch of `/gentle:accounts <name>` and the menu: name and existence checks, the idle rule,
 * an atomic readability check, the default-profile guard, the switch, the model registry and status refresh.
 */
export async function switchFlow({ ctx, store: s, liveAuthPath, target, report, refreshStatus, shared, persistAccount, invalidateGuard, applicationResult }: SwitchFlowOptions): Promise<void> {
  invalidateGuard?.();
  const language = interfaceLanguage(); // once per flow: every text of one switch is in the same language
  const invalid = validateProfileName(target);
  if (invalid) return report(invalid, "error");
  if (!s.exists(target)) return report(MISSING_PROFILE_MESSAGE(target), "error");
  if (!ctx.isIdle()) return report(t("waitTurn", {}, language), "warning");
  if (shared && ctx.mode === "rpc") return report(t("isolationRequired", {}, language), "warning");
  try {
    assertProfileReadable(s, target); // atomic: nothing is created if the target is corrupt
    // Never drop a live login that no profile holds yet (same rule as the launcher).
    ensureDefaultProfile({ store: s, liveAuthPath, env: process.env });
    const result = switchProfile({ store: s, liveAuthPath, env: process.env, to: target });
    persistAccount?.(target);
    if (result.status === "noop") { applicationResult?.("noop"); return report(t("alreadyOn", { name: target }, language)); }
    applicationResult?.("pending");
    await ctx.modelRegistry.refresh();
    applicationResult?.("switched");
    report(`${t("switched", { name: target, dir: displayDir(s, target) }, language)}${shared ? `. ${t("sharedSwitch", {}, language)}` : ""}`);
    await refreshStatus();
  } catch (error) {
    applicationResult?.("failed");
    report((error as Error).message, "error");
  }
}

/** `create <name>`: the same messages for the command and the menu. */
export function createFlow(s: ProfileStore, name: string): Feedback {
  try {
    s.create(name);
    return {
      message: t("created", { name, cmd: commandName() }),
      type: "info",
    };
  } catch (error) {
    return { message: (error as Error).message, type: "error" };
  }
}

/** `delete <name>`: refusals, confirmation and removal, shared by the command and the menu. */
export async function deleteFlow(ctx: ExtensionCommandContext, s: ProfileStore, name: string): Promise<Feedback> {
  if (!s.exists(name)) return { message: MISSING_PROFILE_MESSAGE(name), type: "error" };
  if (s.current() === name) return { message: t("deleteActive", { name }), type: "error" };
  if (s.startup() === name) return { message: SESSION_PROFILE_DELETE_MESSAGE(name), type: "error" };
  if (liveSessionHomesOn(name, s.agentDir).length) return { message: t("renameInUse", { name }), type: "error" };
  if (!ctx.hasUI) return { message: t("deleteNeedsUi"), type: "error" };
  const ok = await ctx.ui.confirm(t("deleteTitle"), t("deleteConfirm", { name }));
  if (!ok) return { message: t("deleteCancelled"), type: "info" };
  try {
    s.delete(name);
    return { message: t("deleted", { name }), type: "info" };
  } catch (error) {
    return { message: (error as Error).message, type: "error" };
  }
}

/** `rename <old> <new>`: the same messages for the command and the menu; this process's CLAUDE_CONFIG_DIR follows the folder. */
export function renameFlow(s: ProfileStore, from: string, to: string): Feedback {
  const result = renameProfile(s, from, to, { env: process.env });
  return { message: result.message, type: result.ok ? "info" : "error" };
}

export const COMMAND_FLOWS = {
  create: createFlow,
  remove: deleteFlow,
  rename: renameFlow,
} as const;

export default function gentleProfiles(pi: ExtensionAPI, deps: ExtensionDeps = {}): void {
  // S30: in a launcher session home the profiles stay shared while auth.json and the current profile are private.
  const context = () => resolveContext((deps.agentDir ?? getAgentDir)());
  const store = () => context().store;
  const liveAuthPath = () => context().liveAuthPath;
  const showEmail = () => getShowEmail(settingsPath(context().sharedDir));
  const startTimer = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const stopTimer = deps.clearInterval ?? ((handle: TimerHandle) => clearInterval(handle as ReturnType<typeof setInterval>));

  // The usage after the profile is for the desktop app (its status becomes a tooltip); a terminal keeps the plain status.
  const statusUsage = (s: ProfileStore, profile: string): string | undefined =>
    isDesktopHost() && getUsageBox(settingsPath(context().sharedDir)) ? usageGlance(readUsage(s, profile)) || undefined : undefined;
  const statusBar = createStatusBar({ store, showEmail, usage: statusUsage, runClaudeStatus: deps.runClaudeStatus, startTimer, stopTimer });
  const activeBundle = () => context().session?.bundle;
  const updateStatus: typeof statusBar.update = async (ctx, s) => {
    const b = activeBundle()?.bundle;
    if (b) { ctx.ui?.setStatus?.("gentle-accounts", "gentle-accounts: " + b.name + " · OpenAI=" + b.openai + " · Anthropic=" + b.anthropic); return; }
    await statusBar.update(ctx, s);
  };
  let selectionRequired = false;
  let guardProof: string | undefined;
  let appliedSelection: string | undefined;
  const applicationSnapshot = (ctx: ExtensionContext) => {
    const local = context();
    const sessionId = ctx.sessionManager?.getSessionId?.();
    if (!desktopPrivate() || !sessionId) return undefined;
    const marker = local.session!;
    const bundle = marker.bundle?.bundle;
    return JSON.stringify([sessionId, local.sharedDir, local.liveAuthPath, marker.version, marker.profile, marker.pid, marker.createdAt, marker.childPid, bundle && [bundle.name, bundle.openai, bundle.anthropic], local.store.current()]);
  };
  let guardEpoch = 0;
  const invalidateSessionGuard = () => { guardProof = undefined; guardEpoch++; };
  const guardSaveFailed = new Set<string>();
  const protectedSessions = new Set<string>();
  const rememberProtected = (ctx: ExtensionContext) => {
    const entries = ctx.sessionManager?.getEntries?.();
    if (entries?.some((e: any) => e?.type === "custom" && (e.customType === EXPECT_ENTRY || e.customType === EXPECT_MARKER))) {
      const id = ctx.sessionManager.getSessionId();
      if (id) protectedSessions.add(id);
    }
  };
  const desktopPrivate = () => Boolean(process.env[DESKTOP_SESSION_ENV]) && Boolean(context().session) && !process.env[SUBAGENT_ENV];
  const persistAccount = (profile: string) => {
    invalidateSessionGuard();
    if (!desktopPrivate()) return;
    selectionRequired = true; // persistence failure must not permit a wrong-account request after restart
    pi.appendEntry(SESSION_ACCOUNT_ENTRY, sessionAccountEntry(profile));
    selectionRequired = false;
  };
  const applicationResult = (ctx: ExtensionContext) => {
    let pending: string | undefined;
    return (status: "pending" | "switched" | "noop" | "failed") => {
      if (status === "failed") { appliedSelection = undefined; if (desktopPrivate()) selectionRequired = true; return; }
      const current = applicationSnapshot(ctx);
      if (status === "pending") { pending = current; appliedSelection = undefined; return; }
      if (status === "switched" && current && current === pending) appliedSelection = current;
      else if (!current || current !== appliedSelection) appliedSelection = undefined;
    };
  };
  /** The flows both menus share: the command's own, the switch knowing whether it moves the profile every session shares. */
  const menuFlows = (): MenuFlows => ({
    ...COMMAND_FLOWS,
    switchTo: (c, st, live, target, report) => switchFlow({ ctx: c, store: st, liveAuthPath: live, target, report, refreshStatus: () => updateStatus(c, st), shared: !context().session, persistAccount, invalidateGuard: invalidateSessionGuard, applicationResult: applicationResult(c) }),
  });

  let lastGuardAlert = "";
  let lastHumanInput = false;
  let pickerOpen = false;
  // Never offer a shared RPC switch, or a subagent dialog. The guard itself applies to private launcher homes.
  const guardThreshold = () => context().session ? getQuotaGuard(settingsPath(context().sharedDir)) : null;
  const guardHit = (ctx: ExtensionContext | undefined) => {
    const threshold = guardThreshold();
    if (threshold === null || !ctx?.model?.provider) return;
    const s = store();
    const b = activeBundle()?.bundle;
    const profile = b ? bundleSource(b, ctx.model.provider) : s.current();
    if (!profile) return;
    const hit = quotaGuardHit(readUsage(s, profile), ctx.model.provider, threshold, Date.now());
    return hit ? { profile, hit } : undefined;
  };
  const guardText = (profile: string, hit: GuardHit) => t("guardPaused", {
    name: profile, provider: hit.provider, percent: Math.round(hit.window.usedPercent), threshold: hit.threshold,
    window: hit.window.label, reset: hit.window.resetAt === null ? t("guardResetUnknown") : new Date(hit.window.resetAt).toLocaleString(interfaceLanguage()),
  });
  function alertGuard(ctx: ExtensionContext | undefined, always = false): boolean {
    const blocked = guardHit(ctx);
    if (!blocked) { lastGuardAlert = ""; return false; }
    const { profile, hit } = blocked;
    const key = JSON.stringify([profile, hit.provider, hit.threshold, hit.window.label, hit.window.resetAt]);
    if (ctx && (always || key !== lastGuardAlert)) ctx.ui.notify(guardText(profile, hit), "warning");
    lastGuardAlert = key;
    return true;
  }
  async function chooseAccount(ctx: ExtensionContext): Promise<void> {
    if (activeBundle()) { ctx.ui.notify("Provider bundle is paused; wait for the provider limit to reset.", "warning"); return; }
    if (!context().session || process.env[SUBAGENT_ENV]) { ctx.ui.notify(t("isolationRequired"), "warning"); return; }
    if (!ctx.isIdle() || pickerOpen) { ctx.ui.notify(t("waitTurn"), "warning"); return; }
    if (!ctx.hasUI) { ctx.ui.notify(t("guardChooseCommand"), "info"); return; }
    const s = store();
    const original = s.current();
    // Alphabetical account names only: don't rank, recommend or automatically rotate based on quota.
    const names = s.list().filter((name) => name !== original).sort();
    const wait = t("guardWait");
    if (!names.length) { ctx.ui.notify(t("guardNoOther"), "info"); return; }
    pickerOpen = true;
    try {
      const selected = await ctx.ui.select(t("guardChoose"), [wait, ...names]);
      if (!selected || !names.includes(selected) || s.current() !== original || store().currentPath !== s.currentPath || !context().session) return;
      await switchFlow({ ctx, store: s, liveAuthPath: liveAuthPath(), target: selected, report: (m, type = "info") => ctx.ui.notify(m, type), refreshStatus: () => updateStatus(ctx, s), shared: !context().session, persistAccount, invalidateGuard: invalidateSessionGuard, applicationResult: applicationResult(ctx) });
      if (s.current() === selected) lastGuardAlert = "";
    } catch { ctx.ui.notify(t("guardPickerFailed"), "warning"); }
    finally { pickerOpen = false; }
  }

  pi.on("session_start", async (event, ctx) => {
    const { store: s, session } = context();
    try { rememberProtected(ctx); } catch { /* request guard fails closed for known sessions */ }
    selectionRequired = false;
    appliedSelection = undefined;
    invalidateSessionGuard();
    lastGuardAlert = "";
    lastHumanInput = false;
    const reason = (event as { reason?: string } | undefined)?.reason;
    if (process.env[DESKTOP_SESSION_ENV] && !session && (ctx.mode === "rpc" || process.env[SUBAGENT_ENV])) {
      selectionRequired = true;
      ctx.ui.notify(t("isolationRequired"), "error");
      ctx.shutdown();
      return;
    }
    if (session?.bundle) {
      try {
        const b = session.bundle.bundle;
        if (!process.env[SUBAGENT_ENV]) {
          const saved = readSessionBinding(ctx.sessionManager.getEntries());
          const protectedEntries = ctx.sessionManager.getEntries().some((e: any) => e?.type === "custom" && (e.customType === EXPECT_ENTRY || e.customType === EXPECT_MARKER));
          if (!saved && !protectedEntries && (reason === "new" || reason === "startup" || reason === undefined)) pi.appendEntry(SESSION_ACCOUNT_ENTRY, sessionBundleEntry(b));
          else if (saved?.version !== 2 || !sameBundle(saved.bundle, b)) throw new Error("Mismatched bundle binding");
        }
        await updateStatus(ctx, s);
        appliedSelection = applicationSnapshot(ctx);
      } catch { selectionRequired = true; ctx.ui.notify("Provider bundle could not be restored; reopen with an explicit binding.", "error"); }
      return;
    }
    try {
      if (ensureDefaultProfile({ store: s, liveAuthPath: liveAuthPath(), env: process.env }) === null) {
        applyCurrentProfileEnv(s, process.env);
      }
      // S4: once, the regular credentials file becomes a link to the current profile's file. A session home never does it:
      // its file is already a link built by the launcher and the shared file is not its to change.
      if (!session && migrateToLinkedAuth({ store: s, liveAuthPath: liveAuthPath() }).status === "migrated") {
        ctx.ui.notify(`Each profile now keeps its own logins: the credentials file is linked to profile "${s.current()}".`, "info");
      }
    } catch (error) {
      // Never let a private desktop session fall through with unverified auth.
      if (process.env[DESKTOP_SESSION_ENV] && session) {
        selectionRequired = true;
        ctx.ui.notify(t("restoreFailed"), "error");
      } else ctx.ui.notify(`${PLUGIN_LABEL}: ${(error as Error).message}`, "error");
      return;
    }
    try {
      // An explicit `gentle-accounts <name>` launch already switched: it wins over the startup profile.
      // Only the process start applies it: /new, /resume, /fork and /reload keep a profile the user switched to by hand.
      // A session home (S30) never applies it: the launcher already chose the profile of that session.
      // A gentle-pi subagent is a fresh process too, but it must keep the profile its parent switched to: it inherited that env.
      if (!session && ctx.mode !== "rpc" && !process.env[LAUNCH_PROFILE_ENV] && !process.env[SUBAGENT_ENV] && (reason === undefined || reason === "startup")) {
        // The env of the last used profile is already applied; a switch replaces it (set or delete).
        const started = applyStartupProfile({ store: s, liveAuthPath: liveAuthPath(), env: process.env });
        if (started.status === "switched") ctx.ui.notify(`Started on profile "${started.to}" (session profile).`, "info");
        if (started.status === "missing") {
          ctx.ui.notify(`Session profile "${started.to}" does not exist; starting on the last used profile.`, "warning");
        }
      }
    } catch (error) {
      // A corrupt startup profile leaves everything as it was; the session keeps the last used one.
      ctx.ui.notify(`${PLUGIN_LABEL}: ${(error as Error).message}`, "error");
    }
    if (desktopPrivate()) {
      try {
        const saved = readSessionAccount(ctx.sessionManager.getEntries());
        const current = s.current();
        if (saved) {
          if (!s.exists(saved)) throw new Error("missing account");
          if (saved !== current) {
            assertProfileReadable(s, saved);
            switchProfile({ store: s, liveAuthPath: liveAuthPath(), env: process.env, to: saved });
            await ctx.modelRegistry.refresh();
          }
        } else if (ctx.sessionManager.getEntries().some((e: any) => e?.type === "custom" && (e.customType === EXPECT_ENTRY || e.customType === EXPECT_MARKER)) || (process.env[DESKTOP_REQUIRES_SELECTION_ENV] && reason !== "new") || reason === "resume" || reason === "fork") {
          selectionRequired = true;
          ctx.ui.notify(t("selectionRequired"), "warning");
        } else if (current) persistAccount(current);
        else throw new Error("missing account");
      } catch {
        selectionRequired = true;
        ctx.ui.notify(t("restoreFailed"), "error");
      }
    }
    if (desktopPrivate() && !selectionRequired) appliedSelection = applicationSnapshot(ctx);
    statusBar.start();
    await updateStatus(ctx, s);
  });

  pi.on("input", async (event, ctx) => {
    if (/^\/gentle[-:]accounts(?:-expect)?(?:\s|$)/.test(event.text)) return;
    if (activeBundle() && /^\/(?:login|logout)(?:\s|$)/.test(event.text)) { ctx.ui.notify("Manage logins in the individual account profile, outside a bundle.", "warning"); return { action: "handled" as const }; }
    if (selectionRequired) {
      ctx.ui.notify(t("selectionRequired"), "warning");
      return { action: "handled" as const };
    }
    lastHumanInput = event.source === "interactive" || event.source === "rpc";
    if (event.text.startsWith("/")) return; // management/model commands remain available; provider hook still checks.
    if (!alertGuard(ctx, true)) return;
    if (lastHumanInput && ctx.isIdle() && !process.env[SUBAGENT_ENV]) await chooseAccount(ctx);
    // Never forward the original message or attachments to a newly selected account automatically.
    ctx.ui.notify(t("guardNoReplay"), "info");
    return { action: "handled" as const };
  });
  const invalidBundleProvider = (ctx: ExtensionContext) => {
    const b = activeBundle();
    if (!b) return false;
    if (ctx.model?.provider && Object.hasOwn(b.initial, ctx.model.provider)) return false;
    ctx.ui.notify("Provider not bound to this session bundle: " + (ctx.model?.provider ?? "unknown"), "error");
    return true;
  };
  const sessionGuardBlocked = (ctx: ExtensionContext): boolean => {
    try {
      rememberProtected(ctx);
      const state = guardSnapshot(ctx, context(), desktopPrivate());
      const id = (guardSaveFailed.size || protectedSessions.size) ? ctx.sessionManager.getSessionId?.() : undefined;
      const failed = (!id && (guardSaveFailed.size > 0 || protectedSessions.size > 0)) || (!!id && (guardSaveFailed.has(id) || (protectedSessions.has(id) && !state.expected)));
      if (!state.expected && !failed) return false;
      if (!failed && state.key && state.key === guardProof && !selectionRequired && appliedSelection && appliedSelection === applicationSnapshot(ctx)) return false;
      guardProof = undefined;
      try { ctx.ui.notify(`Session account guard: expected provider=${state.expected?.provider ?? "missing"}, account=${state.expected?.profile ?? "missing"}; observed ${state.observed}. Select the correct account and run /gentle-accounts-expect verify.`, "error"); } catch { /* still abort */ }
    } catch {
      guardProof = undefined;
      try { ctx.ui.notify("Session account guard: expected or observed binding unavailable; request blocked. Restore the binding and verify.", "error"); } catch { /* still abort */ }
    }
    return true;
  };
  pi.on("model_select", () => { invalidateSessionGuard(); });
  pi.on("before_agent_start", (_event, ctx) => {
    if (selectionRequired) {
      try { ctx.ui.notify(t("selectionRequired"), "error"); } finally { ctx.abort(); }
    } else if (sessionGuardBlocked(ctx) || invalidBundleProvider(ctx) || alertGuard(ctx)) ctx.abort();
  });

  pi.on("agent_start", (_event, ctx) => { if (selectionRequired || sessionGuardBlocked(ctx) || invalidBundleProvider(ctx) || alertGuard(ctx)) ctx.abort(); });
  // Stop before the next provider request, never abort in the response/header callback.
  pi.on("before_provider_request", (_event, ctx) => { if (selectionRequired || sessionGuardBlocked(ctx) || invalidBundleProvider(ctx) || alertGuard(ctx)) ctx.abort(); });

  pi.on("agent_end", async (_event, ctx) => {
    await updateStatus(ctx, store());
    if (alertGuard(ctx) && lastHumanInput && ctx.isIdle() && ctx.hasUI && !process.env[SUBAGENT_ENV]) {
      lastHumanInput = false;
      await chooseAccount(ctx);
    }
  });

  // Per-account usage: what each response already reported, filed under the current profile. No request is made and
  // nothing is registered with Gentle Shell: its native usage panel is untouched.
  pi.on("after_provider_response", (event, ctx) => {
    const e = event as { headers?: Record<string, string> } | undefined;
    if (!e?.headers) return;
    const served = (ctx as { model?: { provider?: string } } | undefined)?.model?.provider;
    const b = activeBundle();
    const profile = b ? bundleSource(b.bundle, served) : undefined;
    if (b && (!profile || !served || !Object.hasOwn(b.initial, served))) return;
    const captured = captureUsage({ store: store(), settingsFile: settingsPath(context().sharedDir), headers: e.headers, servedProvider: served, now: Date.now(), captureForGuard: guardThreshold() !== null, profile });
    if (captured && ctx?.ui) alertGuard(ctx);
  });

  pi.on("session_shutdown", () => {
    invalidateSessionGuard();
    statusBar.stop();
  });

  pi.registerCommand("gentle-accounts-expect", {
    description: "Set and verify the expected provider and account for this conversation",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/);
      if (!desktopPrivate() || !ctx.isIdle()) return notify(ctx, "Session account guard requires an idle isolated desktop conversation.", "error");
      if (parts[0] === "set") invalidateSessionGuard();
      if (parts[0] === "set" && parts.length === 3) {
        let saving = false;
        try {
          const sessionId = ctx.sessionManager.getSessionId();
          const revision = randomUUID();
          if (!sessionId) throw new Error();
          const value = expectation(parts[1]!, parts[2]!, sessionId, revision);
          saving = true;
          protectedSessions.add(sessionId);
          guardSaveFailed.add(sessionId);
          pi.appendEntry(EXPECT_MARKER, { version: 1, sessionId, revision });
          pi.appendEntry(EXPECT_ENTRY, value);
          guardSaveFailed.delete(sessionId);
          return notify(ctx, `Session account guard expects provider=${value.provider}, account=${value.profile}. Select the account and verify.`);
        } catch { return notify(ctx, saving ? "Could not save session account expectation; requests remain blocked." : "Invalid session account expectation; existing protection requires verification.", "error"); }
      }
      if (parts[0] === "verify" && parts.length === 1) {
        invalidateSessionGuard();
        const epoch = guardEpoch;
        try {
          if (guardSaveFailed.has(ctx.sessionManager.getSessionId()) || selectionRequired) throw new Error();
          rememberProtected(ctx);
          const before = guardSnapshot(ctx, context(), desktopPrivate());
          if (!before.expected || !before.key || !appliedSelection || appliedSelection !== applicationSnapshot(ctx)) throw new Error();
          await ctx.modelRegistry.refresh();
          const after = guardSnapshot(ctx, context(), desktopPrivate());
          if (!after.key || before.key !== after.key || selectionRequired || guardEpoch !== epoch || appliedSelection !== applicationSnapshot(ctx)) throw new Error();
          guardProof = after.key;
          return notify(ctx, `Session account guard verified local provider=${after.expected!.provider}, account=${after.expected!.profile}.`);
        } catch { return notify(ctx, "Session account guard verification failed; request remains blocked.", "error"); }
      }
      return notify(ctx, "Usage: /gentle-accounts-expect set <provider> <account> | verify", "warning");
    },
  });

  const accountsCommand = {
    description: "gentle-accounts: switch between account profiles (claude-bridge, openai-codex, anthropic)",
    getArgumentCompletions: (prefix) => {
      const names = [...SUBCOMMANDS, ...store().list()].filter((n) => n.startsWith(prefix));
      return names.length ? names.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const s = store();
      const [sub = "", arg = "", arg2 = "", ...extra] = args.trim().split(/\s+/);

      if (sub === "bundle") {
        try {
          if (arg === "create" && arg2 && extra.length === 2) {
            const [openai, anthropic] = extra;
            const b = createBundle(s, { name: arg2, openai, anthropic });
            return notify(ctx, "Created provider bundle " + b.name + ": OpenAI=" + b.openai + ", Anthropic=" + b.anthropic);
          }
          if (!arg || arg === "list") {
            const names = listBundles(s);
            if (!arg && ctx.hasUI && names.length && desktopPrivate() && ctx.isIdle()) {
              const picked = await ctx.ui.select("Select provider bundle (reopen conversation to activate)", names.map(b => b.name + ": OpenAI=" + b.openai + ", Anthropic=" + b.anthropic));
              if (!picked) return;
              const b = names.find(b => picked === b.name + ": OpenAI=" + b.openai + ", Anthropic=" + b.anthropic);
              if (!b) return;
              prepareBundle(s, b);
              appliedSelection = undefined;
              invalidateSessionGuard();
              selectionRequired = true;
              pi.appendEntry(SESSION_ACCOUNT_ENTRY, sessionBundleEntry(b));
              return notify(ctx, "Bundle saved. Close and reopen this conversation before sending another request.");
            }
            return notify(ctx, names.map(b => b.name + ": OpenAI=" + b.openai + ", Anthropic=" + b.anthropic).join("\n") || "No bundles. " + USAGE);
          }
          if ((arg === "use" || arg === "clear") && arg2 && !extra.length) {
            if (!desktopPrivate() || !ctx.isIdle()) return notify(ctx, "Bundle selection requires an idle, isolated desktop conversation.", "warning");
            if (arg === "use") {
              const b = readBundle(s, arg2); prepareBundle(s, b);
              appliedSelection = undefined; invalidateSessionGuard();
              selectionRequired = true; pi.appendEntry(SESSION_ACCOUNT_ENTRY, sessionBundleEntry(b));
            } else {
              assertProfileReadable(s, arg2);
              appliedSelection = undefined; invalidateSessionGuard();
              selectionRequired = true; pi.appendEntry(SESSION_ACCOUNT_ENTRY, sessionAccountEntry(arg2));
            }
            return notify(ctx, "Binding saved. Close and reopen this conversation before sending another request.");
          }
          return notify(ctx, USAGE, "warning");
        } catch (error) { return notify(ctx, (error as Error).message, "error"); }
      }
      if (activeBundle() && sub === "current") {
        const b = activeBundle()!.bundle;
        return notify(ctx, "Bundle " + b.name + ": OpenAI=" + b.openai + ", Anthropic=" + b.anthropic);
      }
      if (activeBundle() && !["list", "usage", "help", "--help"].includes(sub)) return notify(ctx, "Use bundle clear <account> and reopen to manage individual accounts.", "warning");
      if (sub === "list") {
        const current = s.current();
        const names = s.list();
        notify(ctx, names.length ? names.map((n) => `${n === current ? "* " : "  "}${n}`).join("\n") : "No profiles. Create one with /gentle:accounts create <name>");
        return;
      }
      if (sub === "current") {
        const current = s.current();
        notify(ctx, current ? `Active profile: ${current} (CLAUDE_CONFIG_DIR=${displayDir(s, current)})` : "No active profile.");
        await updateStatus(ctx, s);
        return;
      }
      if (sub === "create") {
        if (!arg) return notify(ctx, USAGE, "warning");
        const result = createFlow(s, arg);
        return notify(ctx, result.message, result.type);
      }
      if (sub === "delete") {
        if (!arg) return notify(ctx, USAGE, "warning");
        const result = await deleteFlow(ctx, s, arg);
        return notify(ctx, result.message, result.type);
      }
      if (sub === "rename") {
        if (!arg || !arg2 || extra.length) return notify(ctx, USAGE, "warning");
        const result = renameFlow(s, arg, arg2);
        notify(ctx, result.message, result.type);
        if (result.type === "info") await updateStatus(ctx, s);
        return;
      }
      if (sub === "login") {
        if (arg !== "claude") return notify(ctx, USAGE, "warning");
        const current = s.current();
        if (!current) return notify(ctx, "No active profile.", "error");
        notify(ctx, loginHint(current, claudeLoginCommand(s.claudeConfigEnv(current))));
        return;
      }
      if (sub === "session" || sub === "startup") {
        const result = runStartupCommand(s, arg);
        return notify(ctx, result.message, result.ok ? "info" : "error");
      }
      if (sub === "email") {
        // Never echoes the email: only the fixed S29 messages.
        const result = runEmailCommand(args.trim().split(/\s+/).slice(1).join(" "), settingsPath(context().sharedDir), "/gentle:accounts");
        notify(ctx, result.message, result.type);
        if (result.changed) await updateStatus(ctx, s);
        return;
      }
      if (sub === "usage") {
        const mode = args.trim().split(/\s+/).slice(1).join(" ");
        const file = settingsPath(context().sharedDir);
        if (mode === "all") return usageAll(ctx, s);
        if (mode === "guard" || mode.startsWith("guard ")) {
          const arg = mode.slice("guard".length).trim();
          if (!arg) return notify(ctx, getQuotaGuard(file) === null ? t("guardDisabled") : t("guardEnabled", { threshold: getQuotaGuard(file)! }));
          if (arg === "choose") return chooseAccount(ctx);
          if (arg !== "off" && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(arg)) return notify(ctx, t("guardUsage"), "warning");
          try {
            setQuotaGuard(file, arg === "off" ? null : Number(arg));
            notify(ctx, arg === "off" ? t("guardDisabled") : t("guardEnabled", { threshold: Number(arg) }));
            if (!context().session && arg !== "off") notify(ctx, t("guardPrivateOnly"), "warning");
            lastGuardAlert = "";
          } catch { notify(ctx, t("guardSaveFailed"), "error"); }
          return;
        }
        if (mode) {
          const result = runUsageCommand(mode, file, "/gentle:accounts");
          return notify(ctx, result.message, result.type);
        }
        if (!getUsageBox(file)) return notify(ctx, "Account usage box is disabled. Enable it with /gentle:accounts usage on.", "warning");
        if (menuAvailable(ctx)) return showUsageBox(ctx, s);
        if (rpcMenuAvailable(ctx)) return showRpcUsage(ctx, s);
        return notify(ctx, renderUsageBox(buildUsageModel(s, Date.now()), 80).join("\n"));
      }
      if (sub === "help" || sub === "--help") return notify(ctx, USAGE);

      if (sub === "menu" || !sub) {
        if (menuAvailable(ctx)) {
          return runAccountsMenu(ctx, {
            context,
            flows: menuFlows(),
            refreshStatus: (c, st) => updateStatus(c, st),
            activeClaude: (st) => statusBar.cachedAccount(st),
            openUsageAll: (c) => usageAll(c, s),
          });
        }
      }

      if ((!sub || sub === "menu") && rpcMenuAvailable(ctx)) {
        return runRpcMenu(ctx, { context, flows: menuFlows(), refreshStatus: (c, st) => updateStatus(c, st), requiresSelection: () => selectionRequired });
      }

      let target = sub;
      if (!target || target === "menu") {
        const names = s.list();
        if (!names.length) return notify(ctx, "No profiles. Create one with /gentle:accounts create <name>", "warning");
        if (!ctx.hasUI) return notify(ctx, USAGE, "warning");
        const current = s.current();
        const picked = await ctx.ui.select("Switch profile", names.map((n) => (n === current ? `${n} (active)` : n)));
        if (!picked) return;
        target = picked.replace(/ \(active\)$/, "");
      }
      await switchFlow({ ctx, store: s, liveAuthPath: liveAuthPath(), target, report: (m, t) => notify(ctx, m, t), refreshStatus: () => updateStatus(ctx, s), shared: !context().session, persistAccount, invalidateGuard: invalidateSessionGuard, applicationResult: applicationResult(ctx) });
    },
  } satisfies Parameters<ExtensionAPI["registerCommand"]>[1];
  // The desktop app (RPC) blocks extension commands that carry the `gentle:` prefix and that Gentle Shell does not declare, so the same command also lives under a plain name.
  pi.registerCommand("gentle:accounts", accountsCommand);
  pi.registerCommand(ACCOUNTS_ALIAS, accountsCommand);

  // Native usage first (it resolves when its overlay closes), then the account usage overlay.
  async function usageAll(ctx: ExtensionCommandContext, s: ProfileStore): Promise<void> {
    if (!getUsageBox(settingsPath(context().sharedDir))) return notify(ctx, "Account usage box is disabled. Enable it with /gentle:accounts usage on.", "warning");
    if ((await openNativeUsage(pi)) === "unavailable") notify(ctx, NATIVE_USAGE_UNAVAILABLE_MESSAGE);
    if (menuAvailable(ctx)) return showUsageBox(ctx, s);
    if (rpcMenuAvailable(ctx)) return showRpcUsage(ctx, s);
    return notify(ctx, renderUsageBox(buildUsageModel(s, Date.now()), 80).join("\n"));
  }
}
