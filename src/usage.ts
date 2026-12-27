import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROVIDER_LABELS } from "./account.ts";
import { t, type Language } from "./i18n.ts";
import { getUsageBox } from "./settings.ts";
import { writeFileAtomic, type ProfileStore } from "./store.ts";

/**
 * The usage an account's provider reported on responses this session already received. Only numbers and labels are
 * kept: no header text, token or account identifier is ever stored. The semantics (header names, units, labels) are
 * copied from Gentle Shell's `shell-usage`, not imported.
 */
export interface UsageWindow {
  label: string;
  usedPercent: number;
  /** Epoch milliseconds, or null when the provider sent no reset time. */
  resetAt: number | null;
}

export interface UsageSnapshot {
  provider: string;
  plan?: string;
  windows: UsageWindow[];
  /** Epoch milliseconds of the response the numbers came from. */
  fetchedAt: number;
}

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;
const WEEK = 7 * DAY;
const ANTHROPIC_PREFIX = "anthropic-ratelimit-unified-";
const CODEX_PREFIX = "x-codex-";
const ANTHROPIC_WINDOWS: ReadonlyArray<[key: string, seconds: number]> = [
  ["5h", 18_000],
  ["7d", 604_800],
];

export function windowLabel(seconds: number): string {
  if (seconds === WEEK) return "week";
  if (seconds >= DAY && seconds % DAY === 0) return `${seconds / DAY}d`;
  if (seconds >= HOUR && seconds % HOUR === 0) return `${seconds / HOUR}h`;
  return `${Math.round(seconds / MINUTE)}m`;
}

export function formatReset(resetAt: number | null, now: number): string {
  if (resetAt === null) return "";
  const seconds = Math.floor((resetAt - now) / 1000);
  if (seconds <= 0) return "resets now";
  if (seconds < HOUR) return `resets in ${Math.max(1, Math.round(seconds / MINUTE))}m`;
  if (seconds < DAY) return `resets in ${Math.floor(seconds / HOUR)}h ${Math.floor((seconds % HOUR) / MINUTE)}m`;
  return `resets in ${Math.floor(seconds / DAY)}d ${Math.floor((seconds % DAY) / HOUR)}h`;
}

const lower = (headers: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) if (typeof value === "string") out[name.toLowerCase()] = value;
  return out;
};

function codexWindow(h: Record<string, string>, kind: "primary" | "secondary"): UsageWindow | undefined {
  const used = Number.parseFloat(h[`${CODEX_PREFIX}${kind}-used-percent`] ?? "");
  if (!Number.isFinite(used)) return undefined;
  // A missing or invalid duration is not a zero-minute quota nor an assumed window.
  const seconds = Number(h[`${CODEX_PREFIX}${kind}-window-minutes`]) * MINUTE;
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const reset = Number.parseInt(h[`${CODEX_PREFIX}${kind}-reset-at`] ?? "", 10);
  return { label: windowLabel(seconds), usedPercent: used, resetAt: Number.isFinite(reset) ? reset * 1000 : null };
}

/**
 * Reads the rate-limit headers of one provider response: Codex (percent, window in minutes, reset in epoch seconds) or
 * Anthropic (a 0..1 fraction and the reset in epoch seconds per window). undefined when they carry no usage.
 * The provider is the header format's own (`openai-codex`, `anthropic`); the caller may file it under the serving one.
 */
export function parseUsageHeaders(headers: Record<string, string>, now: number): UsageSnapshot | undefined {
  const h = lower(headers);
  const codex = [codexWindow(h, "primary"), codexWindow(h, "secondary")].filter((w): w is UsageWindow => w !== undefined);
  if (codex.length) return { provider: "openai-codex", windows: codex, fetchedAt: now };
  const windows: UsageWindow[] = [];
  for (const [key, seconds] of ANTHROPIC_WINDOWS) {
    const fraction = Number.parseFloat(h[`${ANTHROPIC_PREFIX}${key}-utilization`] ?? "");
    if (!Number.isFinite(fraction)) continue;
    const reset = Number.parseInt(h[`${ANTHROPIC_PREFIX}${key}-reset`] ?? "", 10);
    windows.push({ label: windowLabel(seconds), usedPercent: fraction * 100, resetAt: Number.isFinite(reset) ? reset * 1000 : null });
  }
  return windows.length ? { provider: "anthropic", windows, fetchedAt: now } : undefined;
}

/** `<profile folder>/usage.json`: it moves with a rename and goes with the folder on delete. */
export function usagePath(store: ProfileStore, name: string): string {
  return join(store.profileDir(name), "usage.json");
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function validSnapshot(value: unknown): UsageSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.provider !== "string" || !isNumber(raw.fetchedAt) || !Array.isArray(raw.windows)) return undefined;
  if (raw.plan !== undefined && typeof raw.plan !== "string") return undefined;
  const windows: UsageWindow[] = [];
  for (const entry of raw.windows) {
    const w = entry as Record<string, unknown> | null;
    if (!w || typeof w.label !== "string" || !isNumber(w.usedPercent) || !(w.resetAt === null || isNumber(w.resetAt))) return undefined;
    windows.push({ label: w.label, usedPercent: w.usedPercent, resetAt: w.resetAt });
  }
  return { provider: raw.provider, ...(typeof raw.plan === "string" ? { plan: raw.plan } : {}), windows, fetchedAt: raw.fetchedAt };
}

/** The snapshots saved for a profile (one per provider). Missing, corrupt or malformed files read as none; never throws. */
export function readUsage(store: ProfileStore, name: string): UsageSnapshot[] {
  try {
    const data = JSON.parse(readFileSync(usagePath(store, name), "utf8")) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return [];
    return Object.values(data).flatMap((entry) => validSnapshot(entry) ?? []);
  } catch {
    return [];
  }
}

/** Replaces the snapshot of the same provider, keeping the others. A profile that does not exist is not created. */
export function recordUsage(store: ProfileStore, name: string, snapshot: UsageSnapshot): void {
  if (!store.exists(name)) return;
  const next: Record<string, UsageSnapshot> = {};
  for (const known of readUsage(store, name)) next[known.provider] = known;
  const { provider, plan, windows, fetchedAt } = snapshot;
  next[provider] = { provider, ...(plan ? { plan } : {}), windows: windows.map(({ label, usedPercent, resetAt }) => ({ label, usedPercent, resetAt })), fetchedAt };
  writeFileAtomic(usagePath(store, name), `${JSON.stringify(next, null, 2)}\n`);
}

export interface CaptureOptions {
  store: ProfileStore;
  settingsFile: string;
  headers: Record<string, string>;
  /** The provider that served the response (the headers only name a format, e.g. Claude Code's bridge speaks Anthropic's). */
  servedProvider?: string;
  now: number;
  /** The opt-in guard may retain observed usage even when its cosmetic display is disabled. */
  captureForGuard?: boolean;
  profile?: string;
}

/**
 * Files what a provider response reported under the current profile. Does nothing while the box is disabled, without a
 * current profile or without usage headers; never throws, so a response is never affected. Returns whether it saved.
 */
export function captureUsage({ store, settingsFile, headers, servedProvider, now, captureForGuard = false, profile: boundProfile }: CaptureOptions): boolean {
  try {
    if (!captureForGuard && !getUsageBox(settingsFile)) return false;
    const parsed = parseUsageHeaders(headers, now);
    if (!parsed) return false;
    const profile = boundProfile ?? store.current();
    if (!profile || !store.exists(profile)) return false;
    recordUsage(store, profile, servedProvider ? { ...parsed, provider: servedProvider } : parsed);
    return true;
  } catch {
    return false;
  }
}

/** The ids snapshots carry, by their short name; the Claude bridge saves its own id, not `claude`. */
const GLANCE_NAMES: Record<string, string> = { ...PROVIDER_LABELS, "claude-bridge": "Claude" };

const strip = (text: string): string => text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");

const percentOf = (window: UsageWindow): number => Math.min(100, Math.max(0, Math.round(window.usedPercent)));

const BAR_CELLS = 10;

/** "4h 41m" until a reset, "4d 21h" past a day, with the units of the language. Mirrors `formatReset`'s rounding. */
function resetText(resetAt: number | null, now: number, language: Language): string {
  if (resetAt === null) return "";
  const seconds = Math.floor((resetAt - now) / 1000);
  if (seconds <= 0) return t("resetNow", {}, language);
  const time =
    seconds < HOUR ? t("durMinutes", { m: Math.max(1, Math.round(seconds / MINUTE)) }, language)
    : seconds < DAY ? t("durHoursMinutes", { h: Math.floor(seconds / HOUR), m: Math.floor((seconds % HOUR) / MINUTE) }, language)
    : t("durDaysHours", { d: Math.floor(seconds / DAY), h: Math.floor((seconds % DAY) / HOUR) }, language);
  return t("resetIn", { time }, language);
}

function agoText(then: number, now: number, language: Language): string {
  const seconds = Math.floor((now - then) / 1000);
  if (seconds < MINUTE) return t("agoNow", {}, language);
  if (seconds < HOUR) return t("agoMinutes", { n: Math.floor(seconds / MINUTE) }, language);
  if (seconds < DAY) return t("agoHours", { n: Math.floor(seconds / HOUR) }, language);
  return t("agoDays", { n: Math.floor(seconds / DAY) }, language);
}

/** A line with a heavy stroke for what is used and a light one for the rest ("━━━━━━────"). */
function bar(percent: number): string {
  const filled = Math.round((percent / 100) * BAR_CELLS);
  return "━".repeat(filled) + "─".repeat(BAR_CELLS - filled);
}

/**
 * The level as a round colored emoji, because a modal row has one color and the colored emoji are the only color a row
 * can carry: green, orange from 70% and red from 90%. Tested in the desktop app, only the old emoji are drawn in color
 * (🔴 🍊 🔵); the newer colored circles and squares (🟢 🟠 🟧) come out as gray glyphs, and ANSI codes and markdown as
 * plain text. There is no old green circle, so the green is a round fruit, 🍏.
 */
const levelIcon = (percent: number): string => (percent >= 90 ? "🔴" : percent >= 70 ? "🍊" : "🍏");

const SEPARATOR = "  │  ";

/**
 * One provider split in two for the usage modal: who it is and how old its numbers are on the left ("Anthropic Max ·
 * updated 2m ago"), and on the right every window with its level color, a line, the percent and the reset.
 */
export function usageParts(snapshot: UsageSnapshot, now: number, language: Language): { name: string; detail: string } {
  const provider = `${GLANCE_NAMES[snapshot.provider] ?? strip(snapshot.provider)}${snapshot.plan ? ` ${strip(snapshot.plan)}` : ""}`;
  const windows = snapshot.windows.map((w) => {
    const percent = percentOf(w);
    const reset = resetText(w.resetAt, now, language);
    return `${levelIcon(percent)} ${strip(w.label)} ${bar(percent)} ${percent}%${reset ? ` · ${reset}` : ""}`;
  });
  return { name: `${provider} · ${t("usageUpdated", { ago: agoText(snapshot.fetchedAt, now, language) }, language)}`, detail: windows.join(SEPARATOR) };
}

/** The provider on one line: "Anthropic Max · updated 2m ago · 🔵 5h ━━━━━━──── 62% · resets in 4h 41m". */
export function usageLine(snapshot: UsageSnapshot, now: number, language: Language): string {
  const { name, detail } = usageParts(snapshot, now, language);
  return detail ? `${name} · ${detail}` : name;
}

/**
 * Where the right edge of a modal row is, in characters. The dialog is as wide as the window, and the extension cannot
 * know how wide that is: this suits a normal window, and a row wider than a narrow dialog would wrap.
 */
export const ROW_CELLS = 150;

/** The width of a text in characters; a no-break space counts half, like a space next to a letter. */
export function cellWidth(text: string): number {
  let cells = 0;
  for (const char of text) cells += char === "\u00a0" ? 0.5 : 1;
  return cells;
}

/**
 * Two columns in one text row, the name on the left and the detail against the right edge. The rows are drawn in a
 * proportional font, so the padding is no-break spaces, which a renderer does not collapse or trim, two per missing
 * character; it lines up closely, not to the pixel. A row with no detail is just the name.
 */
export function alignColumns(rows: readonly (readonly [string, string])[], cells: number = ROW_CELLS): string[] {
  return rows.map(([name, detail]) => {
    if (!detail) return name;
    const gap = Math.max(2, cells - cellWidth(name) - cellWidth(detail));
    return `${name}${"\u00a0".repeat(Math.round(2 * gap))}${detail}`;
  });
}

/**
 * One line with what an account has used, for a menu row or the status: the most used window of each provider
 * ("Anthropic 5h 62% · Codex 5h 12%"), so what is closest to a limit is what shows. Empty without a window.
 */
export function usageGlance(snapshots: readonly UsageSnapshot[]): string {
  return snapshots
    .flatMap((snapshot) => {
      const top = snapshot.windows.reduce<UsageWindow | undefined>((best, w) => (!best || w.usedPercent > best.usedPercent ? w : best), undefined);
      if (!top) return [];
      return [`${GLANCE_NAMES[snapshot.provider] ?? strip(snapshot.provider)} ${strip(top.label)} ${percentOf(top)}%`];
    })
    .join(" · ");
}
