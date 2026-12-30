import { readSessionBinding } from "./session-binding.ts";
import { bundleSource, sameBundle } from "./provider-bundle.ts";
import { validateProfileName } from "./store.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentContext } from "./session-home.ts";

export const EXPECT_ENTRY = "gentle-accounts:expect/v1";
export const EXPECT_MARKER = "gentle-accounts:expect-marker/v1";
type Expectation = { version: 1; provider: string; profile: string; sessionId: string; revision: string };

export function readExpectation(entries: readonly unknown[], sessionId?: string): Expectation | undefined {
  let marker: any;
  let value: Expectation | undefined;
  let lastMarker = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: string; customType?: string } | null;
    if (entry?.type === "custom" && entry.customType === EXPECT_MARKER) { lastMarker = i; break; }
  }
  for (const entry of lastMarker < 0 ? entries : entries.slice(lastMarker)) {
    const e = entry as { type?: string; customType?: string; data?: any } | null;
    if (e?.type !== "custom") continue;
    if (e.customType === EXPECT_MARKER) {
      marker = e.data;
      value = undefined;
      if (!marker || marker.version !== 1 || typeof marker.sessionId !== "string" || !marker.sessionId || typeof marker.revision !== "string" || !/^[a-f0-9-]{36}$/.test(marker.revision)) throw new Error("Invalid marker");
    } else if (e.customType === EXPECT_ENTRY) {
      const d = e.data;
      if (!marker || !d || d.version !== 1 || d.sessionId !== marker.sessionId || d.revision !== marker.revision || typeof d.provider !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(d.provider) || typeof d.profile !== "string" || validateProfileName(d.profile) || value) throw new Error("Invalid expectation");
      value = { version: 1, provider: d.provider, profile: d.profile, sessionId: d.sessionId, revision: d.revision };
    }
  }
  if (marker && (!value || marker.sessionId !== sessionId)) throw new Error("Missing or stale expectation");
  return value;
}

export function expectation(provider: string, profile: string, sessionId: string, revision: string): Expectation {
  const marker = { version: 1, sessionId, revision };
  return readExpectation([{ type: "custom", customType: EXPECT_MARKER, data: marker }, { type: "custom", customType: EXPECT_ENTRY, data: { ...marker, provider, profile } }], sessionId)!;
}

/** Snapshot local selection only; it is not evidence of remote identity. */
export function guardSnapshot(ctx: ExtensionContext, local: AgentContext, privateDesktop: boolean): { expected?: Expectation; key?: string; observed: string } {
  const entries = ctx.sessionManager?.getEntries?.();
  if (!entries) return { observed: "unprotected" };
  const hasGuard = entries.some((e: any) => e?.type === "custom" && (e.customType === EXPECT_ENTRY || e.customType === EXPECT_MARKER));
  const expected = readExpectation(entries, hasGuard ? ctx.sessionManager.getSessionId() : undefined);
  if (!expected) return { observed: "unprotected" };
  const provider = ctx.model?.provider;
  const model = ctx.model?.id;
  const binding = readSessionBinding(entries);
  let account: string | undefined;
  if (binding?.version === 1 && !local.session?.bundle) account = local.store.current() ?? undefined;
  if (binding?.version === 2 && local.session?.bundle && sameBundle(binding.bundle, local.session.bundle.bundle) && provider && Object.hasOwn(local.session.bundle.initial, provider)) account = bundleSource(binding.bundle, provider);
  const safeProvider = typeof provider === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(provider) ? provider : "missing or invalid";
  const safeAccount = typeof account === "string" && !validateProfileName(account) ? account : "missing or invalid";
  const observed = `provider=${safeProvider}, account=${safeAccount}`;
  const sessionId = ctx.sessionManager.getSessionId();
  if (!privateDesktop || !sessionId || !model || !binding || !account || !local.store.exists(account) || provider !== expected.provider || account !== expected.profile || (binding.version === 1 && binding.profile !== account)) return { expected, observed };
  return { expected, observed, key: JSON.stringify([sessionId, expected, binding, provider, model, account]) };
}
