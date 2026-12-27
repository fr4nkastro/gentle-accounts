import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProfileStore, validateProfileName } from "./store.ts";
import { readAuthFile, writeAuthFile, isOauthEntry, type AuthData } from "./auth-sync.ts";

export interface ProviderBundle { name: string; openai: string; anthropic: string }
export interface BundleSnapshot { bundle: ProviderBundle; initial: Record<string, string> }
export function validateBundle(value: unknown): ProviderBundle {
  const b = value as Partial<ProviderBundle> | undefined;
  if (!b || typeof b !== "object" || typeof b.name !== "string" || typeof b.openai !== "string" || typeof b.anthropic !== "string" ||
      [b.name, b.openai, b.anthropic].some(n => validateProfileName(n))) throw new Error("Invalid provider bundle");
  return { name: b.name, openai: b.openai, anthropic: b.anthropic };
}
export function bundleSource(bundle: ProviderBundle, provider: string | undefined): string | undefined {
  if (provider === "openai" || provider === "openai-codex") return bundle.openai;
  if (provider === "anthropic") return bundle.anthropic;
}
function directory(store: ProfileStore): string { return join(store.profilesDir, ".provider-bundles"); }
function definitionPath(store: ProfileStore, name: string): string {
  if (validateProfileName(name)) throw new Error("Invalid provider bundle name");
  return join(directory(store), name + ".json");
}
export function readBundle(store: ProfileStore, name: string): ProviderBundle {
  const b = validateBundle(JSON.parse(readFileSync(definitionPath(store, name), "utf8")));
  if (b.name !== name) throw new Error("Provider bundle name mismatch");
  return b;
}
export function listBundles(store: ProfileStore): ProviderBundle[] {
  if (!existsSync(directory(store))) return [];
  return readdirSync(directory(store)).filter(x => x.endsWith(".json")).sort().map(x => readBundle(store, x.slice(0, -5)));
}
export function sameBundle(a: ProviderBundle, b: ProviderBundle): boolean {
  return a.name === b.name && a.openai === b.openai && a.anthropic === b.anthropic;
}
function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function validCredential(value: unknown): boolean {
  const entry = value as { access?: unknown; refresh?: unknown; expires?: unknown } | undefined;
  return isOauthEntry(value) && typeof entry?.access === "string" && !!entry.access &&
    typeof entry.refresh === "string" && !!entry.refresh && typeof entry.expires === "number" && Number.isFinite(entry.expires);
}
export function prepareBundle(store: ProfileStore, raw: ProviderBundle): { auth: AuthData; snapshot: BundleSnapshot } {
  const bundle = validateBundle(raw);
  const auth: AuthData = {};
  for (const [source, ids] of [[bundle.openai, ["openai", "openai-codex"]], [bundle.anthropic, ["anthropic"]]] as const) {
    store.assertExists(source);
    const data = readAuthFile(store.authPath(source));
    let found = false;
    for (const provider of ids) {
      if (!Object.hasOwn(data, provider)) continue;
      if (!validCredential(data[provider])) throw new Error("Invalid OAuth entry for " + provider + " in " + source);
      auth[provider] = data[provider]; found = true;
    }
    if (!found) throw new Error("Missing supported OAuth login for " + ids.join("/") + " in " + source);
  }
  return { auth, snapshot: { bundle, initial: Object.fromEntries(Object.entries(auth).map(([k, v]) => [k, digest(v)])) } };
}
export function createBundle(store: ProfileStore, raw: ProviderBundle): ProviderBundle {
  const { bundle } = prepareBundle(store, raw).snapshot;
  mkdirSync(directory(store), { recursive: true, mode: 0o700 });
  writeFileSync(definitionPath(store, bundle.name), JSON.stringify(bundle, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return bundle;
}
export function validateBundleSnapshot(raw: unknown): BundleSnapshot {
  const s = raw as Partial<BundleSnapshot> | undefined;
  const bundle = validateBundle(s?.bundle);
  if (!s?.initial || typeof s.initial !== "object" || Array.isArray(s.initial)) throw new Error("Invalid provider bundle snapshot");
  const initial = s.initial;
  const ids = Object.keys(initial);
  if (!ids.includes("anthropic") || !ids.some(id => id === "openai" || id === "openai-codex") ||
      ids.some(id => !bundleSource(bundle, id) || typeof initial[id] !== "string" || !/^[0-9a-f]{64}$/.test(initial[id]!))) throw new Error("Invalid provider bundle snapshot");
  return { bundle, initial };
}
/** Save a refreshed provider to its own source, not the other account. Conflicts preserve the
 * private home. Login/logout and account changes are not supported inside a bundle. */
export function finishBundle(store: ProfileStore, raw: BundleSnapshot, auth: AuthData): void {
  const { bundle, initial } = validateBundleSnapshot(raw);
  const pending = new Map<string, { before: AuthData; after: AuthData }>();
  for (const [id, fingerprint] of Object.entries(initial)) {
    const local = auth[id];
    if (!validCredential(local)) throw new Error("Bundle OAuth entry removed or invalid for " + id);
    if (digest(local) === fingerprint) continue;
    const source = bundleSource(bundle, id)!;
    store.assertExists(source);
    const update = pending.get(source) ?? (() => { const before = readAuthFile(store.authPath(source)); return { before, after: { ...before } }; })();
    if (!validCredential(update.before[id])) throw new Error("Bundle source OAuth entry missing for " + id);
    if (digest(update.before[id]) === digest(local)) continue;
    if (digest(update.before[id]) !== fingerprint) throw new Error("Bundle source changed concurrently for " + id);
    const old = update.before[id] as Record<string, unknown>;
    const next = local as Record<string, unknown>;
    for (const field of ["accountId", "account_id", "email", "userId", "user_id"]) {
      if (old[field] !== undefined && old[field] !== next[field]) throw new Error("Bundle source identity changed for " + id);
    }
    if ((next.expires as number) <= (old.expires as number)) throw new Error("Bundle credential change is not a newer refresh for " + id);
    update.after[id] = local; pending.set(source, update);
  }
  for (const [source, update] of pending) {
    if (digest(readAuthFile(store.authPath(source))) !== digest(update.before)) throw new Error("Bundle source changed concurrently");
  }
  for (const [source, update] of pending) {
    if (digest(readAuthFile(store.authPath(source))) !== digest(update.before)) throw new Error("Bundle source changed concurrently");
    writeAuthFile(store.authPath(source), update.after);
  }
}
