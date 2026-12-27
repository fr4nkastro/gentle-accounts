import { ProfileStore } from "./store.ts";
import { ensureDefaultProfile } from "./auth-sync.ts";
import { runCli, windowsShellArgs, type CliDeps } from "./cli.ts";
import { isAbsolute, join, resolve } from "node:path";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { readSessionBinding, SESSION_ACCOUNT_ENTRY, type SessionBinding } from "./session-binding.ts";
import { readBundle, sameBundle } from "./provider-bundle.ts";

export const DESKTOP_SESSION_ENV = "GENTLE_ACCOUNTS_DESKTOP_SESSION";
export const DESKTOP_REQUIRES_SELECTION_ENV = "GENTLE_ACCOUNTS_DESKTOP_REQUIRES_SELECTION";
export const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";
export const DESKTOP_ENTRY_ENV = "GENTLE_ACCOUNTS_DESKTOP_ENTRY";

export interface DesktopLaunchDeps extends Omit<CliDeps, "store" | "liveAuthPath"> {
  /** Return the home reported by the REAL gentle-shell for these home-selection flags. */
  probeHome: (homeFlags: string[]) => string;
  readAccount?: (path: string) => Promise<string | undefined>;
  cwd?: string;
}

/** GPUI runs non-RPC version/setup/management probes too; those must stay ordinary gentle-shell invocations. */
export function isDesktopRpcLaunch(args: readonly string[]): boolean {
  const delimiter = args.indexOf("--");
  const flags = delimiter < 0 ? args : args.slice(0, delimiter);
  if (flags.includes("--version") || flags.includes("--help") || flags.includes("-h")) return false;
  return flags.some((arg, i) => arg === "--mode=rpc" || (arg === "--mode" && flags[i + 1] === "rpc"));
}

/** Consume shared-home selectors for the home probe, never pass them alongside the private --home. */
export function splitHomeFlags(args: readonly string[]): { homeFlags: string[]; forwarded: string[] } {
  const homeFlags: string[] = [];
  const forwarded: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      forwarded.push(...args.slice(i));
      break;
    }
    if (arg === "--home") {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error("gentle-accounts-gpui: --home needs a path");
      if (homeFlags.length) throw new Error("gentle-accounts-gpui: conflicting home selectors");
      homeFlags.push(arg, value);
    } else if (arg.startsWith("--home=") || arg === "--link" || arg === "--isolated") {
      if (arg === "--home=" || homeFlags.length) throw new Error("gentle-accounts-gpui: invalid or conflicting home selectors");
      homeFlags.push(arg);
    } else forwarded.push(arg);
  }
  return { homeFlags, forwarded };
}

export function resumeFile(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    if (args[i] === "--session") {
      const file = args[i + 1];
      if (!file || file.startsWith("-")) throw new Error("gentle-accounts-gpui: --session needs a session file");
      return resolve(file);
    }
    if (args[i]?.startsWith("--session=")) {
      const file = args[i]!.slice("--session=".length);
      if (!file) throw new Error("gentle-accounts-gpui: --session needs a session file");
      return resolve(file);
    }
  }
  return undefined;
}

/** Read only account-selection entries, never forward conversations or credentials. */
export async function readBindingFromSessionFile(path: string): Promise<SessionBinding | undefined> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let account: SessionBinding | undefined;
  try {
    for await (const line of lines) {
      if (!line.includes(SESSION_ACCOUNT_ENTRY)) continue;
      const candidate = JSON.parse(line) as unknown;
      const entry = readSessionBinding([candidate]);
      if (entry !== undefined) account = entry;
    }
    return account;
  } finally {
    lines.close();
    stream.destroy();
  }
}

export async function readAccountFromSessionFile(path: string): Promise<string | undefined> {
  const binding = await readBindingFromSessionFile(path);
  if (binding?.version === 2) throw new Error("Provider bundle requires the bundle-aware launcher");
  return binding?.profile;
}

/** Use Pi\'s stable shared workspace directory, not a path inside the temporary private auth home. */
export function sharedSessionDir(shared: string, cwd: string): string {
  // Matches Pi's getDefaultSessionDirPath (session-manager.ts); keep this in sync with supported hosts.
  const safePath = "--" + resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
  return join(shared, "sessions", safePath);
}

function configuredSessionDir(shared: string, cwd: string): boolean {
  for (const file of [join(shared, "settings.json"), join(cwd, ".pi", "settings.json")]) {
    if (!existsSync(file)) continue;
    const settings = JSON.parse(readFileSync(file, "utf8")) as { sessionDir?: unknown };
    if (typeof settings?.sessionDir === "string" && settings.sessionDir.trim()) return true;
  }
  return false;
}

export function parseReportedHome(output: string): string {
  // gentle-shell --version reports the effective agent home, including linked Pi installations.
  const homes = output.split(/\r?\n/).map((line) => /^home\s+\S+\s+(.+)$/.exec(line.trim())?.[1]).filter((x): x is string => Boolean(x));
  if (homes.length !== 1 || !isAbsolute(homes[0]!)) throw new Error("gentle-accounts-gpui: could not resolve the installed Gentle Shell home; refusing to launch with the wrong account store");
  return homes[0]!;
}

/**
 * Dedicated GPUI executable. Its only special behavior is to give each RPC
 * process the existing private session home, while keeping the shared account
 * store and the actual Gentle Shell runtime. No global profile switch.
 */
export async function runDesktopCli(argv: string[], deps: DesktopLaunchDeps): Promise<number> {
  const env = { ...deps.env };
  delete env[DESKTOP_ENTRY_ENV];
  delete env[DESKTOP_SESSION_ENV];
  delete env[DESKTOP_REQUIRES_SELECTION_ENV];
  try {
    if (!isDesktopRpcLaunch(argv)) {
      return await deps.spawn({
        command: "gentle-shell",
        args: deps.platform === "win32" ? windowsShellArgs(argv) : argv,
        env,
        shell: deps.platform === "win32",
      });
    }
    const { homeFlags, forwarded } = splitHomeFlags(argv);
    // Invalid Windows command arguments must fail before touching a shared profile.
    if (deps.platform === "win32") windowsShellArgs(forwarded);
    const shared = deps.probeHome(homeFlags);
    if (!isAbsolute(shared)) throw new Error("gentle-accounts-gpui: refusing a relative account home");
    const store = new ProfileStore(shared);
    const liveAuthPath = join(shared, "auth.json");
    // Only initialize the first default, as the ordinary plugin does. Never change a configured current.
    ensureDefaultProfile({ store, liveAuthPath, env: { ...env } });
    const resume = resumeFile(forwarded);
    const binding = resume && !deps.readAccount ? await readBindingFromSessionFile(resume) : undefined;
    const bundle = binding?.version === 2 ? readBundle(store, binding.bundle.name) : undefined;
    if (bundle && binding?.version === 2 && !sameBundle(bundle, binding.bundle)) throw new Error("Saved provider bundle no longer matches its definition");
    const saved = bundle?.openai ?? (binding?.version === 1 ? binding.profile : resume && deps.readAccount ? await deps.readAccount(resume) : undefined);
    if (bundle && !store.exists(bundle.openai)) throw new Error("Saved provider bundle source missing");
    const bound = saved !== undefined && store.exists(saved);
    const selected = bound ? saved : store.startup() ?? store.current();
    if (!selected || !store.exists(selected)) throw new Error("gentle-accounts-gpui: the selected default account does not exist");
    const cwd = deps.cwd ?? process.cwd();
    // Explicit CLI, environment and persisted user/project history settings take precedence.
    if (!forwarded.some((arg) => arg === "--session-dir" || arg.startsWith("--session-dir=")) && !env[SESSION_DIR_ENV]?.trim() && !configuredSessionDir(shared, cwd)) {
      env[SESSION_DIR_ENV] = sharedSessionDir(shared, cwd);
    }
    env[DESKTOP_SESSION_ENV] = "1";
    if (resume && !bound) env[DESKTOP_REQUIRES_SELECTION_ENV] = "1";
    return await runCli([selected, ...forwarded], { ...deps, store, liveAuthPath, env, bundle });
  } catch (error) {
    // Keep stdout clean: it is the GPUI JSONL transport.
    deps.stderr((error as Error).message);
    return 1;
  }
}
