import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Language = "en" | "es";

/**
 * Every user-facing text of the flows the Gentle Shell desktop app shows, in both languages. A key needs both, so a
 * missing Spanish text is a type error, not a blank label. `{name}`-style placeholders must match in both languages.
 */
export const MESSAGES = {
  invalidName: { en: 'Invalid profile name "{name}": use lowercase letters, digits, "-" or "_" (max 32 chars).', es: 'Nombre de perfil no válido "{name}": usa letras minúsculas, dígitos, "-" o "_" (máx. 32 caracteres).' },
  missingProfile: { en: 'Profile "{name}" does not exist.', es: 'El perfil "{name}" no existe.' },
  profileExists: { en: 'Profile "{name}" already exists.', es: 'El perfil "{name}" ya existe.' },
  sameName: { en: "The new name is the same as the current one.", es: "El nuevo nombre es el mismo que el actual." },
  reservedName: { en: '"{name}" is a reserved word (it is a subcommand). Pick another profile name.', es: '"{name}" es una palabra reservada (es un subcomando). Elige otro nombre de perfil.' },
  sessionProfileDelete: { en: 'Cannot delete the session profile "{name}". Set another one or clear it with "session last" first.', es: 'No se puede eliminar el perfil de sesión "{name}". Define otro o quítalo antes con "session last".' },
  renamed: { en: 'Renamed profile "{from}" to "{to}".', es: 'Perfil "{from}" renombrado a "{to}".' },
  renamedCurrentNote: { en: " Other open sessions that use it keep the old path until they switch or restart.", es: " Las demás sesiones abiertas que lo usan mantienen la ruta anterior hasta que cambien de perfil o se reinicien." },
  renameInUse: { en: 'Cannot rename profile "{name}": a session started with gentle-accounts is using it. Close it first.', es: 'No se puede renombrar el perfil "{name}": lo está usando una sesión iniciada con gentle-accounts. Ciérrala primero.' },
  sharedSwitch: { en: "This changes the account of every other open session; start sessions with the gentle-accounts launcher to keep them apart.", es: "Esto cambia la cuenta de todas las demás sesiones abiertas; inicia las sesiones con el launcher gentle-accounts para mantenerlas separadas." },
  isolationRequired: { en: "Account switching is disabled in a shared RPC session. Start the tab with gentle-accounts-gpui to keep each tab independent.", es: "El cambio de cuenta está deshabilitado en una sesión RPC compartida. Inicia la pestaña con gentle-accounts-gpui para mantenerlas independientes." },
  selectionRequired: { en: "This conversation has no saved account. Confirm one using /gentle-accounts before sending requests.", es: "Esta conversación no tiene una cuenta guardada. Confirma una con /gentle-accounts antes de enviar solicitudes." },
  restoreFailed: { en: "The saved account cannot be restored. Requests are blocked until you choose a valid account.", es: "No se pudo restaurar la cuenta guardada. Las solicitudes están bloqueadas hasta que selecciones una cuenta válida." },
  waitTurn: { en: "Wait for the current turn to finish before switching profiles.", es: "Espera a que termine el turno actual antes de cambiar de perfil." },
  alreadyOn: { en: 'Already on profile "{name}".', es: 'Ya estás en el perfil "{name}".' },
  switched: { en: 'Switched to profile "{name}". Claude Code dir: {dir}', es: 'Cambiado al perfil "{name}". Carpeta de Claude Code: {dir}' },
  created: { en: 'Created profile "{name}". Switch with {cmd} {name}, then /login for Codex or Anthropic and {cmd} login claude for Claude.', es: 'Perfil "{name}" creado. Cambia con {cmd} {name}, luego /login para Codex o Anthropic y {cmd} login claude para Claude.' },
  deleteActive: { en: 'Cannot delete the active profile "{name}". Switch to another profile first.', es: 'No se puede eliminar el perfil activo "{name}". Cambia primero a otro perfil.' },
  deleteNeedsUi: { en: "Deleting needs a confirmation dialog; run it from the TUI.", es: "Eliminar requiere un diálogo de confirmación; ejecútalo desde la TUI." },
  deleteTitle: { en: "Delete profile", es: "Eliminar perfil" },
  deleteConfirm: { en: 'Delete profile "{name}" and its Claude login and credentials? This cannot be undone.', es: '¿Eliminar el perfil "{name}" con su login de Claude y sus credenciales? No se puede deshacer.' },
  deleteCancelled: { en: "Delete cancelled.", es: "Eliminación cancelada." },
  deleted: { en: 'Deleted profile "{name}".', es: 'Perfil "{name}" eliminado.' },
  loginHintIntro: { en: 'To log profile "{name}" into Claude Code, run this in ANOTHER terminal (it opens your browser):', es: 'Para iniciar sesión del perfil "{name}" en Claude Code, ejecuta esto en OTRA terminal (abre tu navegador):' },
  loginHintLauncher: { en: "Or run it from a terminal with the launcher: gentle-accounts login {name}", es: "O ejecútalo desde una terminal con el launcher: gentle-accounts login {name}" },
  loginHintDone: { en: "When it finishes, run {cmd} current to see the account.", es: "Cuando termine, ejecuta {cmd} current para ver la cuenta." },
  menuTitle: { en: "Accounts", es: "Cuentas" },
  menuTitleActive: { en: "Accounts (active: {name})", es: "Cuentas (activo: {name})" },
  adopted: { en: 'Adopted the detected login as profile "{name}".', es: 'Login detectado adoptado como perfil "{name}".' },
  adoptLinked: { en: "Cannot adopt a live login while the credentials file is linked to a profile: a login made there is saved in the current profile.", es: "No se puede adoptar un login activo mientras el archivo de credenciales está enlazado a un perfil: un login hecho ahí se guarda en el perfil actual." },
  adoptGone: { en: "The detected login is no longer there. Open the menu again.", es: "El login detectado ya no está. Abre el menú de nuevo." },
  startupShown: { en: "Session profile: {name}", es: "Perfil de sesión: {name}" },
  startupNone: { en: "Session profile: none (new sessions start on the last used profile: {current})", es: "Perfil de sesión: ninguno (las sesiones nuevas empiezan en el último perfil usado: {current})" },
  startupCleared: { en: "Session profile cleared. New sessions start on the last used profile.", es: "Perfil de sesión quitado. Las sesiones nuevas empiezan en el último perfil usado." },
  startupSet: { en: 'Session profile set to "{name}". New sessions start on it.', es: 'Perfil de sesión fijado en "{name}". Las sesiones nuevas empiezan en él.' },
  emailStateShown: { en: "Email display: shown (full email in the status bar)", es: "Correo: visible (el correo completo en la barra de estado)" },
  emailStateHidden: { en: "Email display: hidden (not shown in the status bar)", es: "Correo: oculto (no se muestra en la barra de estado)" },
  emailSetShown: { en: "Email display set to shown. The status bar shows the full email.", es: "Correo visible. La barra de estado muestra el correo completo." },
  emailSetHidden: { en: "Email display set to hidden. The status bar does not show the email.", es: "Correo oculto. La barra de estado no muestra el correo." },
  emailSaveFailed: { en: "Could not save the email display setting ({code}).", es: "No se pudo guardar el ajuste del correo ({code})." },
  optCreate: { en: "＋ Create account…", es: "＋ Crear cuenta…" },
  optUsage: { en: "Show account usage", es: "Ver el uso de las cuentas" },
  optBack: { en: "Back", es: "Volver" },
  accountTitle: { en: 'Account "{name}"', es: 'Cuenta "{name}"' },
  activeTag: { en: " · active", es: " · activa" },
  useSession: { en: "Use in this session", es: "Usar en esta sesión" },
  useSessionShared: { en: "Account switching requires isolated launcher", es: "El cambio requiere launcher aislado" },
  setDefault: { en: "Make it the default account", es: "Hacer la cuenta por defecto" },
  clearDefault: { en: "Stop it being the default", es: "Quitar como cuenta por defecto" },
  deleteAccount: { en: "Delete account…", es: "Eliminar cuenta…" },
  guardPaused: { en: 'Usage paused on "{name}" ({provider}, {window}: {percent}%, threshold {threshold}%). Reset: {reset}. No account was changed.', es: 'Uso en pausa en "{name}" ({provider}, {window}: {percent} %, umbral {threshold} %). Reinicio: {reset}. No se cambió ninguna cuenta.' },
  guardResetUnknown: { en: "unknown (recent observation)", es: "desconocido (observación reciente)" },
  guardChoose: { en: "Choose an account for this session, or wait. The pending prompt will not be resent.", es: "Elige una cuenta para esta sesión o espera. No se reenviará el mensaje pendiente." },
  guardWait: { en: "Wait / keep this account", es: "Esperar / mantener esta cuenta" },
  guardNoOther: { en: "No other configured accounts. Wait for the usage window to reset.", es: "No hay otras cuentas configuradas. Espera el reinicio de la ventana." },
  guardChooseCommand: { en: "Use /gentle-accounts to choose an account explicitly when the session is idle.", es: "Usa /gentle-accounts para elegir una cuenta explícitamente cuando la sesión esté inactiva." },
  guardNoReplay: { en: "No prompt was resent. Review the selected account before sending a new request.", es: "No se reenvió ningún mensaje. Verifica la cuenta seleccionada antes de enviar una nueva solicitud." },
  guardDisabled: { en: "Usage guard disabled.", es: "Pausa por uso desactivada." },
  guardEnabled: { en: "Usage guard enabled at {threshold}% for isolated sessions (observed usage only).", es: "Pausa por uso activada al {threshold} % para sesiones aisladas (solo uso observado)." },
  guardPrivateOnly: { en: "The usage guard only applies to isolated launcher sessions.", es: "La pausa solo se aplica a sesiones aisladas con el launcher." },
  guardUsage: { en: "Usage: /gentle-accounts usage guard [1-100|off|choose]", es: "Uso: /gentle-accounts usage guard [1-100|off|choose]" },
  guardPickerFailed: { en: "Account selection unavailable. No prompt was sent.", es: "No se pudo abrir el selector de cuentas. No se envió ningún mensaje." },
  guardSaveFailed: { en: "Could not save the usage guard setting.", es: "No se pudo guardar el ajuste de pausa por uso." },
  usageTitle: { en: "Account usage", es: "Uso de las cuentas" },
  usageUpdated: { en: "updated {ago}", es: "actualizado {ago}" },
  agoNow: { en: "just now", es: "ahora mismo" },
  agoMinutes: { en: "{n}m ago", es: "hace {n} min" },
  agoHours: { en: "{n}h ago", es: "hace {n} h" },
  agoDays: { en: "{n}d ago", es: "hace {n} d" },
  resetNow: { en: "resets now", es: "reinicia ahora" },
  resetIn: { en: "resets in {time}", es: "reinicia en {time}" },
  durMinutes: { en: "{m}m", es: "{m} min" },
  durHoursMinutes: { en: "{h}h {m}m", es: "{h} h {m} min" },
  durDaysHours: { en: "{d}d {h}h", es: "{d} d {h} h" },
  usageNone: { en: "no usage seen yet", es: "todavía no se vio uso" },
  switchBusyNote: { en: " · the agent is answering: wait for the turn to finish", es: " · el agente está respondiendo: espera a que termine el turno" },
  defaultTag: { en: " · default", es: " · por defecto" },
  newProfileName: { en: "New profile name", es: "Nombre del nuevo perfil" },
  activeSuffix: { en: " (active)", es: " (activo)" },
} as const satisfies Record<string, { en: string; es: string }>;

export type MessageKey = keyof typeof MESSAGES;

/** Data folder of the desktop app: `GENTLE_SHELL_GPUI_DATA_DIR`, else the platform's data dir. */
function appDataDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (env.GENTLE_SHELL_GPUI_DATA_DIR) return env.GENTLE_SHELL_GPUI_DATA_DIR;
  if (platform === "darwin") return join(home, "Library", "Application Support", "gentle-shell-gpui");
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "gentle-shell-gpui");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "gentle-shell-gpui");
}

/** True when `argv` starts Pi as an RPC backend: `--mode rpc` or `--mode=rpc`. */
function isRpcMode(argv: readonly string[]): boolean {
  return argv.some((arg, i) => arg === "--mode=rpc" || (arg === "--mode" && argv[i + 1] === "rpc"));
}

/**
 * True inside the Gentle Shell desktop app: this process is an RPC backend (`--mode rpc`) started with the desktop's
 * `GENTLE_SHELL_INTERACTIVE_HOST`. The variable alone is not enough: every process an agent starts from its bash tool
 * inherits it (and `GENTLE_SHELL_GPUI_INSTANCE`), the `gentle-accounts` CLI included, and those are not the desktop.
 */
export function isDesktopHost(env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = process.argv): boolean {
  return Boolean(env.GENTLE_SHELL_INTERACTIVE_HOST) && isRpcMode(argv);
}

export interface LanguageOptions {
  platform?: NodeJS.Platform;
  home?: string;
  argv?: readonly string[];
}

/**
 * The desktop app's `interfaceLanguage` (Configuration → Appearance → Language), read from its settings file because the
 * app does not pass it to the backend. Anywhere else, and for anything unreadable, the language is English.
 */
export function interfaceLanguage(env: NodeJS.ProcessEnv = process.env, { platform = process.platform, home = homedir(), argv = process.argv }: LanguageOptions = {}): Language {
  if (!isDesktopHost(env, argv)) return "en";
  try {
    const settings = JSON.parse(readFileSync(join(appDataDir(env, platform, home), "settings.json"), "utf8")) as { interfaceLanguage?: unknown };
    return typeof settings.interfaceLanguage === "string" && settings.interfaceLanguage.toLowerCase().startsWith("es") ? "es" : "en";
  } catch {
    return "en";
  }
}

/** The command as the user types it here: the desktop app blocks `/gentle:accounts`, so it gets the alias. */
export function commandName(env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = process.argv): string {
  return isDesktopHost(env, argv) ? "/gentle-accounts" : "/gentle:accounts";
}

/**
 * The text for `key` in the interface language, placeholders filled in one pass (a value is never expanded again).
 * Without `language` it reads the app settings (a file read inside the desktop app): a flow that builds several texts
 * resolves `interfaceLanguage()` once and passes it.
 */
export function t(key: MessageKey, vars: Record<string, string | number> = {}, language: Language = interfaceLanguage()): string {
  return MESSAGES[key][language].replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}
