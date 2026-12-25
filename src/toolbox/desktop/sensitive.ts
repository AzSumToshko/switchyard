// Windows the desktop tools treat apart: those no agent may read or drive (password managers, the
// places Windows asks for a password or an administrator's consent, Switchyard itself), and console
// windows, where typed keys run as commands.
import { dirname } from "node:path";
import type { WindowInfo } from "./protocol";

/** Password managers, Windows' own password prompts and the administrator's consent, by program. */
const PRIVATE_PROGRAMS = new Set([
  "1password", "bitwarden", "keepass", "keepassxc", "lastpass", "dashlane", "dashlaneplugin", "roboform", "enpass", "nordpass", "keeper", "proton pass", "protonpass",
  // The window Windows asks for a password or a PIN in, and the administrator's consent (UAC).
  "credentialuibroker", "consent", "lockapp", "logonui",
]);

/** Windows' own places for passwords and sign-in, by title. */
const PRIVATE_TITLES = /^(?:Credential Manager|Windows Security|User Account Control|Windows-Sicherheit|Anmeldeinformationsverwaltung)$|\bCredential Manager\b/i;

/** Why no agent may read or work a window, or undefined when one may. */
export function privateWindow(window: Pick<WindowInfo, "process" | "title"> & { path?: string }): string | undefined {
  const program = window.process.toLowerCase().replace(/\.exe$/, "");
  if (PRIVATE_PROGRAMS.has(program)) return `"${window.title || window.process}" belongs to ${window.process}, which keeps passwords or asks for them. No agent may read or work it`;
  if (PRIVATE_TITLES.test(window.title.trim())) return `"${window.title}" is where Windows keeps or asks for passwords. No agent may read or work it`;
  return undefined;
}

/** Programs that run what is typed into them as commands. */
const CONSOLES = new Set([
  "cmd", "powershell", "pwsh", "powershell_ise", "windowsterminal", "wt", "openconsole", "conhost", "wsl", "wslhost", "bash", "mintty", "git-bash",
  "alacritty", "wezterm-gui", "wezterm", "hyper", "tabby", "conemu", "conemu64", "cmder", "fluent terminal", "kitty", "putty", "mobaxterm", "termius",
]);
const CONSOLE_CLASSES = new Set(["ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS", "PseudoConsoleWindow", "VirtualConsoleClass", "mintty"]);

/**
 * Whether keys typed into a window run as commands: a console or terminal, or Windows' Run box. Typing
 * there is what a shell tool does, so it follows the user's setting for the agent's command tool.
 */
export function isConsole(window: Pick<WindowInfo, "process" | "title" | "cls">): boolean {
  const program = window.process.toLowerCase().replace(/\.exe$/, "");
  if (CONSOLES.has(program) || CONSOLE_CLASSES.has(window.cls)) return true;
  // The Run box (Win+R) is a dialog of Explorer's titled "Run".
  return program === "explorer" && window.cls === "#32770" && /^(Run|Ausführen|Exécuter|Ejecutar|Esegui|Uitvoeren|Выполнить|Изпълнение)$/i.test(window.title.trim());
}

/**
 * The folders Switchyard's own programs are in: the folder of the daemon's executable (the app's
 * install folder, where its window's program lives too). Not in a development run, where the
 * daemon is Bun itself and its folder holds other programs.
 */
export function ownFolders(execPath = process.execPath): string[] {
  const name = execPath.replace(/\\/g, "/").split("/").at(-1)?.toLowerCase() ?? "";
  return /^bun(\.exe)?$/.test(name) ? [] : [dirname(execPath)];
}

/**
 * The desktop app that shows the tool permissions: an agent that could press its buttons could
 * allow itself anything. Known by where its program is (Switchyard's install folder), so another
 * program of the same name is not taken for it, and Switchyard under any name is; by name as well,
 * for a development run and for a window whose program could not be read.
 */
export function isSwitchyard(window: Pick<WindowInfo, "process"> & { path?: string }, folders = ownFolders()): boolean {
  if (window.path && folders.some((folder) => dirname(window.path!).toLowerCase() === folder.toLowerCase())) return true;
  return /^switchyard/i.test(window.process);
}
