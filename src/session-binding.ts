import { validateProfileName } from "./store.ts";
import { validateBundle, type ProviderBundle } from "./provider-bundle.ts";

/** Stored in the conversation, NOT in the prompt or in shared auth settings. */
export const SESSION_ACCOUNT_ENTRY = "gentle-accounts:session-account/v1";
export type SessionAccountEntry = { version: 1; profile: string };
export type SessionBinding = SessionAccountEntry | { version: 2; bundle: ProviderBundle };
export function sessionBundleEntry(bundle: ProviderBundle): SessionBinding { return { version: 2, bundle: validateBundle(bundle) }; }

export function sessionAccountEntry(profile: string): SessionAccountEntry {
  if (validateProfileName(profile)) throw new Error("Invalid session account profile");
  return { version: 1, profile };
}

/** Last explicit account selection belongs to this session, not a model-routing profile. */
export function readSessionBinding(entries: readonly unknown[]): SessionBinding | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as { type?: unknown; customType?: unknown; data?: unknown };
    if (candidate.type !== "custom" || candidate.customType !== SESSION_ACCOUNT_ENTRY) continue;
    const data = candidate.data as (Partial<SessionAccountEntry> | { version: 2; bundle?: unknown }) | undefined;
    if (data?.version === 2) return sessionBundleEntry(validateBundle(data.bundle));
    if (!data || data.version !== 1 || typeof data.profile !== "string" || validateProfileName(data.profile)) {
      throw new Error("Invalid saved session account; refusing to use a different account");
    }
    return sessionAccountEntry(data.profile);
  }
  return undefined;
}

export function readSessionAccount(entries: readonly unknown[]): string | undefined {
  const binding = readSessionBinding(entries);
  if (binding?.version === 2) throw new Error("Provider bundle requires the bundle-aware launcher");
  return binding?.profile;
}
