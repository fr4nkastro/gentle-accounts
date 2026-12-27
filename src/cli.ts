import { ProfileStore, runStartupCommand } from "./store.ts";
import { LAUNCH_PROFILE_ENV, applyClaudeConfigEnv, assertProfileReadable, ensureDefaultProfile, type Env } from "./auth-sync.ts";
import { renameProfile } from "./rename.ts";
import { runEmailCommand, runUsageCommand } from "./settings.ts";
import { assertSharedSettingsReadable, buildSessionHome, ensureBaseDir, finishSessionHome, recordSessionChildPid, sessionBaseDir, sweepSessionHomes } from "./session-home.ts";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { type ProviderBundle, createBundle, listBundles } from "./provider-bundle.ts";

/** Pins the profile of a launch without a `<name>` (e.g. an agent command in herdr): each pane keeps its own account. */
export const PROFILE_ENV = "GENTLE_ACCOUNTS_PROFILE";
export const MANAGED_HOME_MESSAGE = "gentle-accounts manages the agent home; do not pass --home, --link or --isolated.";
const MANAGED_FLAGS = ["--home", "--link", "--isolated"];

export const USAGE = [
  "Usage:",
  "  gentle-accounts <name> [gentle-shell args...]   start gentle-shell with profile <name>",
  "  gentle-accounts [gentle-shell args...]          same, with the profile named by $GENTLE_ACCOUNTS_PROFILE",
  "  gentle-accounts list                            list profiles (* marks the active one)",
  "  gentle-accounts current                         print the active profile",
  "  gentle-accounts create <name>                   create an empty profile",
  "  gentle-accounts login <name>                    run `claude auth login` for that profile's Claude dir",
  "  gentle-accounts rename <old> <new>              rename a profile (its logins move with it)",
  "  gentle-accounts session [<name>|last]           show, set or clear the profile new sessions start on (alias: startup)",
  "  gentle-accounts email [show|hide]               show or set whether the status bar shows the full email",
  "  gentle-accounts usage [on|off]                  show or set the per-account usage box of the accounts overlay",
  "  gentle-accounts bundle create <name> <openai-profile> <anthropic-profile>",
  "  gentle-accounts bundle list                     display provider bundles",
  "  gentle-accounts --help                          show this help",
].join("\n");

export interface SpawnCall {
  command: string;
  args: string[];
  env: Env;
  shell: boolean;
  /** Called with the child pid right after it starts (the launch records it in the session marker). */
  onSpawn?: (pid: number) => void;
}

export interface CliDeps {
  store: ProfileStore;
  liveAuthPath: string;
  env: Env;
  platform: NodeJS.Platform;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Runs the command with inherited stdio and returns (or resolves to) its exit code. */
  spawn: (call: SpawnCall) => number | Promise<number>;
  /** Parent of the session homes (S30); defaults to `<os.tmpdir()>/gentle-accounts`. */
  sessionBaseDir?: string;
  bundle?: ProviderBundle;
  /** Liveness check used by the sweeper; defaults to a signal-0 probe. */
  isAlive?: (pid: number) => boolean;
  /** Registers a best-effort synchronous cleanup for an abrupt process exit (the real launcher uses process "exit"). */
  onExit?: (cleanup: () => void) => void;
}

const CMD_META = /[&|<>^"%\r\n]/;

/**
 * win32 only: with `shell: true` Node joins the args with spaces for cmd.exe. Quote args with spaces or
 * tabs (doubling a trailing backslash) and an empty one; refuse cmd metacharacters (an embedded `"` cannot be escaped safely for cmd). Throws a prefixed error.
 */
export function windowsShellArgs(args: string[]): string[] {
  return args.map((arg) => {
    if (CMD_META.test(arg)) {
      throw new Error(`gentle-accounts: argument "${arg}" contains characters that cmd.exe would interpret (& | < > ^ " %); pass it another way.`);
    }
    if (arg === "") return '""'; // an empty argument would vanish from the command line
    // Trailing backslashes must be doubled inside quotes, or the child reads `\"` as a literal quote.
    return /[ \t]/.test(arg) ? `"${arg.replace(/\\+$/, (run) => run + run)}"` : arg;
  });
}

const prefixed = (message: string) => (message.startsWith("gentle-accounts:") ? message : `gentle-accounts: ${message}`);

/** Only the `<name>` launch is asynchronous; every other command returns synchronously. */
export function runCli(argv: string[], deps: CliDeps): number | Promise<number> {
  const { store, stdout, stderr } = deps;
  // No `<name>` but GENTLE_ACCOUNTS_PROFILE set: that profile, every argument goes to gentle-shell. An explicit name wins.
  const pinned = deps.env[PROFILE_ENV]?.trim(); // a blank pin counts as unset
  const fromEnv = Boolean(pinned) && (argv.length === 0 || (argv[0].startsWith("-") && !["--help", "-h"].includes(argv[0])));
  const [first, second, ...rest] = fromEnv ? [pinned!, ...argv] : argv;

  if (!first) {
    stderr(USAGE);
    return 1;
  }
  if (first === "--help" || first === "-h" || first === "help") {
    stdout(USAGE);
    return 0;
  }
  if (first === "bundle") {
    try {
      if (second === "list" && !rest.length) { for (const b of listBundles(store)) stdout(b.name + ": OpenAI=" + b.openai + ", Anthropic=" + b.anthropic); return 0; }
      if (second === "create" && rest.length === 3) { const [name, openai, anthropic] = rest; createBundle(store, { name, openai, anthropic }); stdout("Created provider bundle " + name); return 0; }
      stderr(USAGE); return 1;
    } catch (error) { stderr((error as Error).message); return 1; }
  }
  if (first === "list") {
    const names = store.list();
    if (!names.length) stdout("No profiles. Create one with: gentle-accounts create <name>");
    const current = store.current();
    for (const name of names) stdout(`${name === current ? "* " : "  "}${name}`);
    return 0;
  }
  if (first === "current") {
    stdout(store.current() ?? "No active profile.");
    return 0;
  }
  if (first === "create") {
    if (!second) {
      stderr(USAGE);
      return 1;
    }
    try {
      store.create(second);
      stdout(`Created profile "${second}".`);
      return 0;
    } catch (error) {
      stderr((error as Error).message);
      return 1;
    }
  }
  if (first === "rename") {
    const [third, ...extra] = rest;
    if (!second || !third || extra.length) {
      stderr(USAGE);
      return 1;
    }
    // No `env`: this is its own process, there is no session whose CLAUDE_CONFIG_DIR has to follow the folder.
    const result = renameProfile(store, second, third, { baseDir: deps.sessionBaseDir, isAlive: deps.isAlive });
    (result.ok ? stdout : stderr)(result.message);
    return result.ok ? 0 : 1;
  }
  if (first === "session" || first === "startup") {
    const result = runStartupCommand(store, second ?? "");
    (result.ok ? stdout : stderr)(result.message);
    return result.ok ? 0 : 1;
  }
  if (first === "email") {
    const result = runEmailCommand([second ?? "", ...rest].join(" ").trim(), join(store.profilesDir, "settings.json"), "gentle-accounts");
    (result.type === "info" ? stdout : stderr)(result.message);
    return result.type === "info" ? 0 : 1;
  }
  if (first === "usage") {
    const result = runUsageCommand([second ?? "", ...rest].join(" ").trim(), join(store.profilesDir, "settings.json"), "gentle-accounts");
    (result.type === "info" ? stdout : stderr)(result.message);
    return result.type === "info" ? 0 : 1;
  }
  if (first === "login") {
    if (!second || !store.exists(second)) {
      stderr(second ? missingMessage(second) : USAGE);
      return 1;
    }
    const loginEnv: Env = { ...deps.env };
    applyClaudeConfigEnv(loginEnv, store.claudeConfigEnv(second));
    return deps.spawn({
      command: "claude",
      args: ["auth", "login"],
      env: loginEnv,
      shell: deps.platform === "win32",
    });
  }

  const userArgs = [second, ...rest].filter((a): a is string => a !== undefined);
  if (userArgs.some((a) => MANAGED_FLAGS.some((flag) => a === flag || a.startsWith(`${flag}=`)))) {
    stderr(MANAGED_HOME_MESSAGE);
    return 1;
  }
  if (!store.exists(first)) {
    stderr(missingMessage(first));
    return 1;
  }
  const baseDir = deps.sessionBaseDir ?? sessionBaseDir();
  try {
    if (deps.platform === "win32") windowsShellArgs(userArgs); // refuse before anything is created
    assertProfileReadable(store, first); // atomic: nothing is created if the target is corrupt
    assertSharedSettingsReadable(store.agentDir); // S30: a home without valid settings would load no packages
    ensureBaseDir(baseDir); // a refused base dir leaves no side effect (no default profile)
    // Same first-run rule as the extension: never drop a live login that no profile holds yet.
    ensureDefaultProfile({ store, liveAuthPath: deps.liveAuthPath, env: { ...deps.env } });
  } catch (error) {
    stderr(prefixed((error as Error).message));
    return 1;
  }
  return launchSession(first, userArgs, baseDir, deps);
}

/**
 * S30: the launch never switches the global profile. It runs gentle-shell on a private home built
 * for `name`, then copies the session credentials back and removes the home, whatever the exit.
 */
async function launchSession(name: string, userArgs: string[], baseDir: string, deps: CliDeps): Promise<number> {
  const { store, stderr } = deps;
  let home: string;
  let sharedAgentDir: string;
  try {
    sweepSessionHomes(baseDir, deps.isAlive, stderr, { sharedAgentDir: store.agentDir });
    home = buildSessionHome({ sharedAgentDir: store.agentDir, profile: name, bundle: deps.bundle, baseDir }).home;
    sharedAgentDir = realpathSync(store.agentDir);
  } catch (error) {
    stderr((error as Error).message);
    return 1;
  }
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    finishSessionHome(home, { sharedAgentDir, stderr });
  };
  deps.onExit?.(finish);

  const env: Env = { ...deps.env };
  // gentle-shell sets PI_CODING_AGENT_DIR itself from --home.
  delete env.PI_CODING_AGENT_DIR;
  delete env.GENTLE_SHELL_HOME;
  // The Claude dir always resolves through the canonical shared path (macOS keychain key).
  applyClaudeConfigEnv(env, new ProfileStore(sharedAgentDir).claudeConfigEnv(deps.bundle?.anthropic ?? name));
  if (deps.bundle) for (const key of ["OPENAI_API_KEY", "OPENAI_CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CODEX_API_KEY"]) delete env[key];
  env.GENTLE_SHELL_NO_AUTO_SETUP = "1";
  env[LAUNCH_PROFILE_ENV] = name; // the extension then skips the startup profile for this session
  let code: number;
  try {
    code = await deps.spawn({ command: "gentle-shell", args: deps.platform === "win32" ? windowsShellArgs(["--home", home, ...userArgs]) : ["--home", home, ...userArgs], env, shell: deps.platform === "win32", onSpawn: (pid) => recordSessionChildPid(home, pid) });
  } catch (error) {
    stderr(`Cannot run gentle-shell: ${(error as Error).message}`);
    code = 1;
  }
  finish();
  return code;
}

function missingMessage(name: string): string {
  return `Profile "${name}" does not exist. Create it with: gentle-accounts create <name>`;
}
