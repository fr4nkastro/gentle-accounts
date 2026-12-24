import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ProfileStore } from "../src/store.ts";
import { COMMAND_FLOWS } from "../src/index.ts";
import { rpcMenuAvailable, runRpcMenu, showRpcUsage } from "../src/menu/rpc.ts";
import { setUsageBox, settingsPath } from "../src/settings.ts";
import { ROW_CELLS, cellWidth, recordUsage } from "../src/usage.ts";
import { inDesktop } from "./helpers/desktop.ts";

/** Scripted dialogs: each select/input answer is consumed in order (undefined = cancelled). */
function fakeCtx(selects: (string | undefined)[], inputs: (string | undefined)[], confirm = true, idle = true) {
  const notes: string[] = [];
  const asked: { select: string[]; options: string[][]; input: string[]; confirm: string[] } = { select: [], options: [], input: [], confirm: [] };
  const ctx = {
    hasUI: true,
    mode: "rpc",
    isIdle: () => idle,
    ui: {
      notify: (m: string) => void notes.push(m),
      select: async (title: string, options: string[]) => (asked.select.push(title), asked.options.push(options), selects.shift()),
      input: async (title: string) => (asked.input.push(title), inputs.shift()),
      confirm: async (title: string, message: string) => (asked.confirm.push(`${title}|${message}`), confirm),
    },
  } as unknown as ExtensionCommandContext;
  return { ctx, notes, asked };
}

interface RunOptions {
  inputs?: (string | undefined)[];
  confirm?: boolean;
  /** Profiles besides `work` (the active one). */
  profiles?: string[];
  setup?: (dir: string, store: ProfileStore) => void;
  session?: boolean;
  idle?: boolean;
}

async function run(selects: (string | undefined)[], { inputs = [], confirm = true, profiles = ["extra"], setup, session = false, idle = true }: RunOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gentle-accounts-rpc-"));
  const store = new ProfileStore(dir);
  for (const name of ["work", ...profiles]) store.create(name);
  store.setCurrent("work");
  setup?.(dir, store);
  const { ctx, notes, asked } = fakeCtx(selects, inputs, confirm, idle);
  const switched: string[] = [];
  const refreshed: string[] = [];
  await runRpcMenu(ctx, {
    context: () => ({ store, liveAuthPath: join(dir, "live-credentials"), sharedDir: dir, session: session ? ({} as never) : null }),
    flows: { ...COMMAND_FLOWS, switchTo: async (_c, _s, _l, target) => void switched.push(target) },
    refreshStatus: async () => void refreshed.push("status"),
    now: () => NOW,
  });
  return { dir, store, notes, switched, refreshed, asked };
}

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const L = (n: number) => "━".repeat(n) + "─".repeat(10 - n);
/** A usage row is the name, a run of no-break spaces and the detail; the row is as wide as the estimated edge. */
const columns = (row: string): [string, string] => {
  const m = row.match(/^(.*?)\u00a0+(.*)$/s);
  assert.ok(m, `no columns in ${row}`);
  assert.ok(Math.abs(cellWidth(row) - ROW_CELLS) <= 0.5, `${cellWidth(row)} cells, not ${ROW_CELLS}`);
  return [m[1], m[2]];
};
const SEEN = (provider: string, percent: number, label = "5h", resetIn: number | null = null) => ({ provider, fetchedAt: NOW - 2 * MIN, windows: [{ label, usedPercent: percent, resetAt: resetIn === null ? null : NOW + resetIn }] });
const seen = (_dir: string, store: ProfileStore) => {
  recordUsage(store, "work", SEEN("anthropic", 62, "5h", (4 * 60 + 41) * MIN));
  recordUsage(store, "work", SEEN("openai-codex", 12, "5h", 90 * MIN));
};

test("rpcMenuAvailable is only true for a UI host in rpc mode", () => {
  assert.equal(rpcMenuAvailable({ hasUI: true, mode: "rpc" }), true);
  assert.equal(rpcMenuAvailable({ hasUI: true, mode: "tui" }), false);
  assert.equal(rpcMenuAvailable({ hasUI: false, mode: "rpc" }), false);
});

test("the first modal lists the accounts with their markers and seen usage, then Create and Usage", async () => {
  const r = await run([undefined], { setup: (d, s) => (seen(d, s), s.setStartup("extra")) });
  assert.equal(r.asked.select[0], "Accounts (active: work)");
  assert.deepEqual(r.asked.options[0], ["extra · default", "work (active) · Anthropic 5h 62% · Codex 5h 12%", "＋ Create account…", "Show account usage"]);
});

test("the usage row is offered only while the usage box is enabled", async () => {
  const r = await run([undefined], { setup: (dir) => setUsageBox(settingsPath(dir), false) });
  assert.deepEqual(r.asked.options[0], ["extra", "work (active)", "＋ Create account…"]);
});

test("cancelling the list closes the menu, and so does an answer that is not one of its rows", async () => {
  const cancelled = await run([undefined]);
  assert.equal(cancelled.asked.select.length, 1);
  assert.deepEqual(cancelled.notes, []);
  const unknown = await run(["no-such-row"]);
  assert.equal(unknown.asked.select.length, 1);
  assert.deepEqual(unknown.store.list(), ["extra", "work"]);
});

test("with no accounts the list only offers to create one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gentle-accounts-rpc-"));
  const store = new ProfileStore(dir);
  const { ctx, asked } = fakeCtx([undefined], []);
  await runRpcMenu(ctx, { context: () => ({ store, liveAuthPath: join(dir, "live-credentials"), sharedDir: dir, session: null }), flows: { ...COMMAND_FLOWS, switchTo: async () => {} }, refreshStatus: async () => {} });
  assert.equal(asked.select[0], "Accounts");
  assert.deepEqual(asked.options[0], ["＋ Create account…", "Show account usage"]);
});

test("Create account asks for a name, creates it and shows it in the list again", async () => {
  const r = await run(["＋ Create account…", undefined], { inputs: ["personal"] });
  assert.deepEqual(r.asked.input, ["New profile name"]);
  assert.ok(r.store.list().includes("personal"));
  assert.match(r.notes[0], /^Created profile "personal"\./);
  assert.ok(r.asked.options[1].includes("personal"));
});

test("an empty or cancelled name creates nothing", async () => {
  const r = await run(["＋ Create account…", "＋ Create account…", undefined], { inputs: ["  ", undefined] });
  assert.deepEqual(r.store.list(), ["extra", "work"]);
  assert.deepEqual(r.notes, []);
});

test("choosing an account opens its modal: use here, default, delete and back (no use row for the active one)", async () => {
  const r = await run(["extra", undefined, "work (active)", undefined, undefined]);
  assert.equal(r.asked.select[1], 'Account "extra"');
  assert.deepEqual(r.asked.options[1], ["Account switching requires isolated launcher", "Make it the default account", "Delete account…", "Back"]);
  assert.equal(r.asked.select[3], 'Account "work" · active');
  assert.deepEqual(r.asked.options[3], ["Make it the default account", "Delete account…", "Back"]);
});

test("cancelling an account's modal, or choosing Back, returns to the list", async () => {
  const r = await run(["extra", undefined, "extra", "Back", undefined]);
  assert.deepEqual(r.asked.select, ["Accounts (active: work)", 'Account "extra"', "Accounts (active: work)", 'Account "extra"', "Accounts (active: work)"]);
});

test("an answer that is not one of an account's actions closes the whole menu", async () => {
  const r = await run(["extra", "no-such-action"]);
  assert.equal(r.asked.select.length, 2);
  assert.deepEqual(r.switched, []);
});

test("shared RPC menu refuses to switch; isolated sessions may switch", async () => {
  const r = await run(["extra", "Use in this session", undefined], { session: true });
  assert.deepEqual(r.switched, ["extra"]);
});

test("a shared RPC account action reports a warning without calling switchTo", async () => {
  const r = await run(["extra", "Account switching requires isolated launcher", undefined]);
  assert.deepEqual(r.switched, []);
  assert.match(r.notes.at(-1) ?? "", /Account switching is disabled/);
  assert.equal(r.store.current(), "work");
});

test("inside a launcher session the use row has no shared note, and while the agent answers the title says to wait", async () => {
  const session = await run(["extra", undefined, undefined], { session: true });
  assert.equal(session.asked.options[1][0], "Use in this session");
  const busy = await run(["extra", undefined, undefined], { idle: false });
  assert.equal(busy.asked.select[1], 'Account "extra" · the agent is answering: wait for the turn to finish');
});

test("the default account is set and cleared from its modal", async () => {
  const r = await run(["extra", "Make it the default account", "extra · default", "Stop it being the default", undefined]);
  assert.deepEqual(r.notes, ['Session profile set to "extra". New sessions start on it.', "Session profile cleared. New sessions start on the last used profile."]);
  assert.equal(r.store.startup(), null);
  assert.equal(r.asked.select[3], 'Account "extra" · default');
});

test("Delete removes the account only after the confirmation", async () => {
  const r = await run(["extra", "Delete account…", undefined]);
  assert.match(r.asked.confirm[0], /^Delete profile\|Delete profile "extra"/);
  assert.deepEqual(r.store.list(), ["work"]);
  assert.ok(r.notes.includes('Deleted profile "extra".'), r.notes.join("|"));
});

test("a declined confirmation, or deleting the active account, leaves every account in place", async () => {
  const declined = await run(["extra", "Delete account…", undefined], { confirm: false });
  assert.deepEqual(declined.store.list(), ["extra", "work"]);
  assert.ok(declined.notes.includes("Delete cancelled."));
  const active = await run(["work (active)", "Delete account…", undefined]);
  assert.deepEqual(active.store.list(), ["extra", "work"]);
  assert.deepEqual(active.asked.confirm, []);
  assert.deepEqual(active.notes, ['Cannot delete the active profile "work". Switch to another profile first.']);
});

test("the usage modal shows, per provider an account has seen, its name, age, and a bar with the percent and reset of each window", async () => {
  const r = await run(["Show account usage", undefined, undefined], { setup: seen });
  assert.equal(r.asked.select[1], "Account usage");
  // Names on the left, usage against the right edge.
  assert.deepEqual(r.asked.options[1].slice(0, -1).map(columns), [
    ["extra", "no usage seen yet"],
    ["work (active) · Anthropic · updated 2m ago", `🍏 5h ${L(6)} 62% · resets in 4h 41m`],
    ["work (active) · Codex · updated 2m ago", `🍏 5h ${L(1)} 12% · resets in 1h 30m`],
  ]);
  assert.equal(r.asked.options[1].at(-1), "Back");
  assert.equal(r.asked.select[2], "Accounts (active: work)");
  assert.deepEqual(r.notes, []);
});

test("choosing any row of the usage modal goes back to the list", async () => {
  const r = await run(["Show account usage", "Back", undefined]);
  assert.deepEqual(r.asked.select, ["Accounts (active: work)", "Account usage", "Accounts (active: work)"]);
});

test("showRpcUsage opens the same modal for the command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gentle-accounts-rpc-"));
  const store = new ProfileStore(dir);
  store.create("work");
  store.setCurrent("work");
  recordUsage(store, "work", SEEN("anthropic", 62));
  const { ctx, asked, notes } = fakeCtx([undefined], []);
  await showRpcUsage(ctx, store, NOW);
  assert.equal(asked.select[0], "Account usage");
  assert.deepEqual(asked.options[0].slice(0, -1).map(columns), [["work (active) · Anthropic · updated 2m ago", `🍏 5h ${L(6)} 62%`]]);
  assert.equal(asked.options[0].at(-1), "Back");
  assert.deepEqual(notes, []);
});

test("in the desktop app set to Spanish the list, the account modal and the usage modal are in Spanish", () =>
  inDesktop("es", async () => {
    const r = await run(["extra", "Hacer la cuenta por defecto", "Ver el uso de las cuentas", undefined, undefined], { setup: seen });
    assert.equal(r.asked.select[0], "Cuentas (activo: work)");
    assert.deepEqual(r.asked.options[0], ["extra", "work (activo) · Anthropic 5h 62% · Codex 5h 12%", "＋ Crear cuenta…", "Ver el uso de las cuentas"]);
    assert.equal(r.asked.select[1], 'Cuenta "extra"');
    assert.deepEqual(r.asked.options[1], ["El cambio requiere launcher aislado", "Hacer la cuenta por defecto", "Eliminar cuenta…", "Volver"]);
    assert.equal(r.notes[0], 'Perfil de sesión fijado en "extra". Las sesiones nuevas empiezan en él.');
    assert.equal(r.asked.select[3], "Uso de las cuentas");
    assert.deepEqual(r.asked.options[3].slice(0, -1).map(columns), [
      ["extra", "todavía no se vio uso"],
      ["work (activo) · Anthropic · actualizado hace 2 min", `🍏 5h ${L(6)} 62% · reinicia en 4 h 41 min`],
      ["work (activo) · Codex · actualizado hace 2 min", `🍏 5h ${L(1)} 12% · reinicia en 1 h 30 min`],
    ]);
    assert.equal(r.asked.options[3].at(-1), "Volver");
  }));

test("in the desktop app set to English, or with no language saved, the texts stay in English", async () => {
  for (const language of ["en", undefined]) {
    const r = await inDesktop(language, () => run([undefined]));
    assert.equal(r.asked.select[0], "Accounts (active: work)");
  }
});

test("the menu looks the language up again on each round, but keeps one language inside a round", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gentle-accounts-rpc-"));
  const store = new ProfileStore(dir);
  store.create("work");
  store.setCurrent("work");
  const rounds: { title: string; options: string[] }[] = [];
  await inDesktop("es", async (dataDir) => {
    const ctx = {
      hasUI: true,
      mode: "rpc",
      isIdle: () => true,
      ui: {
        notify: () => {},
        confirm: async () => true,
        // Round 1 picks "Create account" and the app language changes while its input is open; round 2 then cancels.
        select: async (title: string, options: string[]) => (rounds.push({ title, options }), rounds.length === 1 ? options.at(-2) : undefined),
        input: async () => (writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ interfaceLanguage: "en" })), undefined),
      },
    } as unknown as ExtensionCommandContext;
    await runRpcMenu(ctx, { context: () => ({ store, liveAuthPath: join(dir, "live-credentials"), sharedDir: dir, session: null }), flows: { ...COMMAND_FLOWS, switchTo: async () => {} }, refreshStatus: async () => {} });
  });
  assert.equal(rounds[0].title, "Cuentas (activo: work)");
  assert.equal(rounds[0].options.at(-2), "＋ Crear cuenta…");
  assert.equal(rounds[1].title, "Accounts (active: work)");
  assert.equal(rounds[1].options.at(-2), "＋ Create account…");
});
