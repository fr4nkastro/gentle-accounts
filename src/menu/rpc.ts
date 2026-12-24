import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { interfaceLanguage, t as translate, type Language, type MessageKey } from "../i18n.ts";
import { getUsageBox, settingsPath } from "../settings.ts";
import { runStartupCommand, type ProfileStore } from "../store.ts";
import { alignColumns, readUsage, usageGlance, usageParts } from "../usage.ts";
import type { AgentContext } from "../session-home.ts";
import type { MenuFlows, Report } from "./run.ts";

/** The accounts menu for hosts without a terminal (the Gentle Shell desktop app runs `--mode rpc`): dialogs only. */
export function rpcMenuAvailable(ctx: { hasUI?: boolean; mode?: string }): boolean {
  return ctx.hasUI === true && ctx.mode === "rpc";
}

export interface RpcMenuDeps {
  context: () => AgentContext;
  flows: MenuFlows;
  refreshStatus: (ctx: ExtensionCommandContext, store: ProfileStore) => Promise<void>;
  /** The clock the usage ages and resets are measured from (default: now); tests only. */
  now?: () => number;
  requiresSelection?: () => boolean;
}

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;
const translator = (language: () => Language): Translate => (key, vars = {}) => translate(key, vars, language());

/** The usage modal: one row per provider an account has seen, windows included (or one saying it has none), and Back. Any answer closes it. */
async function usageModal(ctx: ExtensionCommandContext, store: ProfileStore, t: Translate, language: Language, now: number): Promise<void> {
  const current = store.current();
  // Names on the left, usage on the right: the account and the provider are the name of a row.
  const rows = alignColumns(
    store.list().flatMap((name): [string, string][] => {
      const who = `${name}${name === current ? t("activeSuffix") : ""}`;
      const snapshots = readUsage(store, name);
      if (!snapshots.length) return [[who, t("usageNone")]];
      return snapshots.map((snapshot) => {
        const { name: provider, detail } = usageParts(snapshot, now, language);
        return [`${who} · ${provider}`, detail];
      });
    }),
  );
  await ctx.ui.select(t("usageTitle"), [...rows, t("optBack")]);
}

/** `/gentle-accounts usage` in the desktop app: the same modal as the menu's, in the app's language. */
export function showRpcUsage(ctx: ExtensionCommandContext, store: ProfileStore, now: number = Date.now()): Promise<void> {
  const language = interfaceLanguage();
  return usageModal(ctx, store, translator(() => language), language, now);
}

/**
 * The desktop menu is three things, in `select`, `input` and `confirm` dialogs only (a window answers no others):
 * the list of accounts (create one, see the usage), an account's modal (use it in this session, make it the default,
 * delete it) and the usage modal. The rest of the terminal menu (rename, email, adopt, the login helpers) stays in the
 * subcommands and the terminal: logging in "in this terminal" and "use a profile for this chat only" restart the
 * process, and in the desktop app the process belongs to the app.
 *
 * Cancelling a modal goes back one step; an answer that is none of its rows closes the whole menu, so a host that
 * answers something unexpected never loops.
 */
export async function runRpcMenu(ctx: ExtensionCommandContext, deps: RpcMenuDeps): Promise<void> {
  const report: Report = (message, type = "info") => ctx.ui.notify(message, type);
  // One lookup per round of the menu, so a modal never mixes two languages if the app language changes meanwhile.
  let language = interfaceLanguage();
  const t = translator(() => language);

  /** Asks for a name and creates the account; nothing happens on an empty or cancelled answer. */
  const createAccount = async (store: ProfileStore): Promise<void> => {
    const name = (await ctx.ui.input(t("newProfileName"), "work"))?.trim();
    if (!name) return;
    const result = deps.flows.create(store, name);
    report(result.message, result.type);
  };

  /** One account's modal. Back (or cancelling) returns to the list; an unknown answer closes the menu. */
  const accountModal = async (name: string, { store, liveAuthPath, session }: AgentContext): Promise<"back" | "exit"> => {
    const current = store.current();
    const isDefault = store.startup() === name;
    const actions: { id: "use" | "default" | "delete" | "back"; label: string }[] = [
      // Without a launcher session a switch moves the account every open tab shares; say so before it happens.
      ...(name === current && !deps.requiresSelection?.() ? [] : [{ id: "use" as const, label: t(session === null ? "useSessionShared" : "useSession") }]),
      { id: "default", label: t(isDefault ? "clearDefault" : "setDefault") },
      { id: "delete", label: t("deleteAccount") },
      { id: "back", label: t("optBack") },
    ];
    const wait = name !== current && !ctx.isIdle() ? t("switchBusyNote") : "";
    const title = `${t("accountTitle", { name })}${name === current ? t("activeTag") : ""}${isDefault ? t("defaultTag") : ""}${wait}`;
    const picked = await ctx.ui.select(title, actions.map((a) => a.label));
    if (picked === undefined) return "back";
    const action = actions.find((a) => a.label === picked);
    if (!action) return "exit";
    if (action.id === "use") {
      if (session === null) report(t("isolationRequired"), "warning");
      else await deps.flows.switchTo(ctx, store, liveAuthPath, name, report);
    }
    else if (action.id === "default") {
      const result = runStartupCommand(store, isDefault ? "last" : name);
      report(result.message, result.ok ? "info" : "error");
    } else if (action.id === "delete") {
      const result = await deps.flows.remove(ctx, store, name);
      report(result.message, result.type);
    }
    return "back";
  };

  for (;;) {
    language = interfaceLanguage();
    const agent = deps.context();
    const { store, sharedDir } = agent;
    const names = store.list();
    const current = store.current();
    const showUsage = getUsageBox(settingsPath(sharedDir));
    // Each row says what the account has used, so the one closest to a limit is the one to avoid. The usage box
    // setting turns it off, like everywhere else.
    const rows = names.map((name) => {
      const glance = showUsage ? usageGlance(readUsage(store, name)) : "";
      return `${name}${name === current ? t("activeSuffix") : ""}${name === store.startup() ? t("defaultTag") : ""}${glance ? ` · ${glance}` : ""}`;
    });
    const options = [...rows, t("optCreate"), ...(showUsage ? [t("optUsage")] : [])];
    const index = options.indexOf((await ctx.ui.select(current ? t("menuTitleActive", { name: current }) : t("menuTitle"), options)) as string);
    if (index < 0) return; // cancelled, or not one of the rows
    if (index < names.length) {
      if ((await accountModal(names[index], agent)) === "exit") return;
    } else if (index === names.length) await createAccount(store);
    else await usageModal(ctx, store, t, language, (deps.now ?? Date.now)());
  }
}
