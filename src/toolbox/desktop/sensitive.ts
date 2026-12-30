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
  // Switchyard's own windows show the phone's pairing code, secrets the user reveals and the tool
  // permissions: reading them is as much as working them.
  if (isSwitchyard(window)) return "That is Switchyard itself, where the user pairs the phone, keeps secrets and decides what agents may do. No agent may read or work it";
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
 * Editors with a terminal inside them (VS Code, Cursor, JetBrains' IDEs, Visual Studio): their window
 * is not a console, but keys typed into it may well land in one. Typing there counts as commands.
 */
const EMBEDS_TERMINAL = new Set([
  "code", "code - insiders", "codium", "vscodium", "cursor", "windsurf", "trae", "kiro", "void", "positron", "zed", "fleet", "devenv", "atom", "lapce",
  "idea", "idea64", "pycharm", "pycharm64", "webstorm", "webstorm64", "rider", "rider64", "goland", "goland64", "clion", "clion64", "phpstorm", "phpstorm64",
  "rubymine", "rubymine64", "datagrip", "datagrip64", "rustrover", "rustrover64", "studio", "studio64", "aqua64", "dataspell64",
  // Editors whose console or run button runs code: Sublime Text's console (ctrl+`) runs Python, and
  // RStudio, Spyder and Thonny run what is in them.
  "sublime_text", "rstudio", "spyder", "thonny",
]);

/**
 * Programs that run whatever they are given or point at: shells, interpreters (IDLE is pythonw),
 * Windows' own runners, and editors that run commands (vim, gvim, Emacs). app_launch never takes a
 * standing answer for one (scopes.ts), and what is typed or clicked in a window of one is a
 * command: one list for both, so they cannot disagree.
 */
export const OPEN_ENDED = new Set([
  "cmd", "powershell", "pwsh", "powershell_ise", "bash", "sh", "zsh", "fish", "wsl", "wslhost", "env", "sudo", "gsudo", "runas", "start", "call",
  "python", "python3", "py", "pythonw", "pyw", "node", "bun", "bunx", "npx", "deno", "perl", "ruby", "irb", "php", "lua", "java", "javaw", "dotnet", "csi", "fsi", "r", "rgui", "rscript", "julia", "tclsh", "wish", "osascript",
  "cscript", "wscript", "mshta", "rundll32", "regsvr32", "regasm", "regsvcs", "installutil", "msbuild", "msiexec", "msdt", "explorer", "conhost", "openconsole", "wt", "windowsterminal",
  "schtasks", "at", "reg", "regedit", "sc", "net", "netsh", "wmic", "certutil", "bitsadmin", "curl", "wget", "ssh", "scp", "sftp", "plink", "putty", "telnet", "nc", "ncat",
  "xargs", "eval", "exec", "invoke-expression", "iex", "timeout", "forfiles", "pcalua", "find", "findstr", "where", "cmstp", "control", "mmc", "hh", "infdefaultinstall", "presentationhost", "syncappvpublishingserver", "odbcconf", "ieexec", "dfsvc", "msxsl", "atbroker", "ftp", "scriptrunner",
  "vim", "vi", "nvim", "gvim", "nvim-qt", "neovide", "emacs", "runemacs", "emacsclient", "emacsclientw", "nano", "less", "more", "man", "watch", "psql", "mysql", "sqlite3", "sqlcmd", "mongo", "mongosh", "redis-cli", "gdb", "lldb", "windbg", "cdb", "ntsd", "make", "nmake", "cmake", "ninja", "docker", "podman", "kubectl", "helm", "terraform", "ansible", "code", "cursor",
]);

/**
 * Windows that run code whatever program they belong to: the Visual Basic for Applications editor
 * of Office (alt+f11 in Excel or Word), where a macro typed in runs with F5, in the program's own
 * process and so under an answer given for that program.
 */
const CODE_CLASSES = new Set(["wndclass_desked_gsk"]);

/**
 * Office's programs, which hold a macro editor and a list of macros to run: Microsoft's, and the
 * LibreOffice and WPS Office programs, whose Basic and VBA editors run what is typed into them in
 * the same process (LibreOffice runs all its windows in soffice.bin).
 */
const OFFICE = new Set([
  "excel", "winword", "powerpnt", "outlook", "msaccess", "mspub", "visio", "winproj",
  "soffice", "soffice.bin", "scalc", "swriter", "simpress", "sdraw", "sbase", "smath",
  "et", "wps", "wpp", "wpspdf", "ksolaunch",
]);

/**
 * LibreOffice's (and OpenOffice's) Basic editor, its macro selector and its macro organizers, by
 * their titles: every LibreOffice window has the same class.
 */
const LIBRE_CODE_TITLE = /\b(?:LibreOffice|OpenOffice) Basic\b|\bBasic IDE\b|\bMacro Selector\b|\b(?:Basic|BeanShell|JavaScript|Python) Macros?\b|\bMacro Organi[sz]er\b/i;

/** Office's list of macros (alt+f8), whose Run and Edit buttons run a macro or open the editor, by its title in Office's languages. */
const MACRO_DIALOG = /^(?:Macros?|Makros?|Macro's|Makra|Makrolar|Makrók|Makrot|Makron|Μακροεντολές|Макросы|Макроси|マクロ|宏|매크로)$/iu;

/** Whether a window is one of Office's programs. */
export const isOffice = (window: Pick<WindowInfo, "process">): boolean => OFFICE.has(window.process.toLowerCase().replace(/\.exe$/, ""));

/**
 * Words of a menu entry or button in Office that reach its macros: Developer > Visual Basic, View
 * Code on a sheet's tab, Macros, Record Macro, Macro Security, Assign Macro, in Office's languages.
 * A click on one is a command there. Whole words, told by letters of any script (\b knows only
 * ASCII letters), and only the word forms Office uses for a macro, so Macroeconomics, Macronutrients
 * or Makroekonomie in a cell are no command. Chinese, Japanese and Korean are matched anywhere, as
 * their words are not set apart by spaces, but マクロ not in マクロ経済 (macroeconomics) or
 * マクロレンズ. 宏 is also a common part of Chinese given names (王宏, 刘宏涛), so it counts only as
 * Office's terms: 宏 as a whole entry ("宏", "宏(M)…"), or in 录制宏, 查看宏, 宏安全性 and the other
 * entries named here.
 */
export const OFFICE_CODE_WORDS = new RegExp(
  [
    `(?<![\\p{L}\\p{N}_])(?:${[
      "visual basic", "vba", "view code", "code anzeigen", "ver código", "exibir código", "visualiser le code", "visualizza codice", "libreoffice basic", "basic ide", "beanshell",
      // Macro and its forms: English, the Romance languages, Dutch, Vietnamese, Romanian.
      "macro", "macros", "macro's", "macrocomenzi", "macrocomand\\p{L}*",
      // German, the Nordic and Slavic languages, Turkish, Hungarian, Finnish, Estonian, Croatian, Lithuanian.
      "makro", "makros", "makra", "makrá", "makr", "makrod", "makroer", "makron", "makrona", "makrot", "makrojen", "makrolar", "makroları", "makrosu", "makroi", "makró\\p{L}*", "makronaredb\\p{L}*", "makrokomand\\p{L}*",
      "makrosicherheit", "macrobeveiliging", "makrosäkerhet", "makrosikkerhed", "makrosikkerhet",
      // Russian, Ukrainian, Bulgarian, Serbian; Greek.
      "макрос(?:а|у|ом|е|ы|ов|ам|ами|ах|и|ів|ите|ът)?", "макрои", "μακροεντολ\\p{L}*",
    ].join("|")})(?![\\p{L}\\p{N}_])`,
    "マクロ(?!経済|レンズ|撮影)",
    "^\\s*宏\\s*(?:\\(&?[A-Za-z]\\))?\\s*(?:\\.\\.\\.|…)?\\s*$",
    "(?:录制|錄製|查看|运行|執行|编辑|編輯|删除|刪除|指定|使用)(?:新)?宏|宏(?:安全性?|设置|設定|名|选项|選項|列表|对话框)",
    "巨集",
    "매크로",
  ].join("|"),
  "iu",
);

/** A window where what is typed or clicked runs code, whatever else it is: a program of OPEN_ENDED, a macro editor, Office's list of macros. */
function runsCode(program: string, window: Pick<WindowInfo, "process" | "title" | "cls">): boolean {
  return OPEN_ENDED.has(program) || CODE_CLASSES.has(window.cls.toLowerCase()) || (OFFICE.has(program) && (MACRO_DIALOG.test(window.title.trim()) || LIBRE_CODE_TITLE.test(window.title)));
}

/**
 * Places where what is typed is started as a program: Start and Windows' search, Task Manager
 * ("Run new task"), the launchers people add (PowerToys Run, the Command Palette, Flow Launcher,
 * Everything), and file managers other than Explorer, where a double-click or Enter on a file
 * starts it and an address or command line runs what is typed (Total Commander, Directory Opus,
 * Files, OneCommander, 7-Zip's).
 */
const RUNS_WHAT_IS_TYPED = new Set([
  "searchhost", "searchapp", "searchui", "startmenuexperiencehost", "shellexperiencehost", "taskmgr",
  "powertoys.powerlauncher", "microsoft.cmdpal.ui", "flow.launcher", "wox", "keypirinha", "listary", "ueli", "everything", "everything64", "launchy", "fluent search", "fluentsearch",
  "totalcmd", "totalcmd64", "dopus", "dopusrt", "files", "onecommander", "7zfm", "xyplorer", "freecommander", "doublecmd", "q-dir", "explorer++", "multicommander", "salamand", "far",
]);

/** A Run box of a program's own that starts what is typed into it: Notepad++'s "Run..." (F5). */
function runBox(program: string, window: Pick<WindowInfo, "title" | "cls">): boolean {
  return program === "notepad++" && window.cls === "#32770" && /^Run(?:\.\.\.|…)?$/i.test(window.title.trim());
}

/**
 * Whether keys typed into a window may run as commands: a console, an editor that holds a terminal,
 * a program that runs what it is given (OPEN_ENDED), Office's macro editor and list of macros, Start, search, Task Manager and launchers, and every window of Explorer's: the Run box in any
 * language, and a folder window, whose address bar starts what is typed into it ("cmd", "calc").
 * What cannot be told counts as a console: the question then follows the agent's command tool.
 */
export function typingRuns(window: Pick<WindowInfo, "process" | "title" | "cls" | "shellView">): boolean {
  const program = window.process.toLowerCase().replace(/\.exe$/, "");
  return isConsole(window) || EMBEDS_TERMINAL.has(program) || runsCode(program, window) || RUNS_WHAT_IS_TYPED.has(program) || program === "explorer" || runBox(program, window) || showsFiles(window);
}

/** The titles Windows gives its common Open and Save dialogs, in the languages people here use. The helper keeps the same list (windows.cs.txt). */
export const FILE_DIALOG_TITLES = /^(?:Open|Save|Save As|Open File|Save File|Browse|Select (?:a )?(?:file|folder).*|Choose (?:a )?(?:file|folder).*|Öffnen|Speichern(?: unter)?|Ouvrir|Enregistrer(?: sous)?|Abrir|Guardar(?: como)?|Apri|Salva(?: con nome)?|Openen|Opslaan(?: als)?|Открыть|Сохранить(?: как)?|Отваряне|Запиши като|Запазване като)$/i;

/**
 * Whether a window shows a folder's files the way Explorer does, so a double-click or "Open" in it
 * starts what it points at: a common Open or Save dialog of any program, known by the folder view
 * inside it (the helper looks for Explorer's view among its child windows) or, before that view is
 * made, by a dialog's class and title. Never by the program's name: every program has these dialogs.
 */
export function showsFiles(window: Pick<WindowInfo, "title" | "cls" | "shellView">): boolean {
  return Boolean(window.shellView) || (window.cls === "#32770" && FILE_DIALOG_TITLES.test(window.title.trim()));
}

/**
 * Whether a click, a double-click, "invoke", a context menu's entry or a drag in a window may start a
 * program: in Explorer, other file managers and every window that shows files (a double-click on a
 * .bat runs it), in Start, search, Task Manager and launchers (a click on an entry starts it), in a
 * console (a right-click pastes, and a pasted line runs), in an editor that holds a terminal (a
 * click on "Run", a task or a terminal's tab, a paste into it), in a program that runs what it is
 * given, in Office's macro editor and list of macros, and in a Run box of a program's own.
 * There they are commands, just as typing is.
 */
export function clicksRun(window: Pick<WindowInfo, "process" | "title" | "cls" | "shellView">): boolean {
  const program = window.process.toLowerCase().replace(/\.exe$/, "");
  return isConsole(window) || EMBEDS_TERMINAL.has(program) || runsCode(program, window) || RUNS_WHAT_IS_TYPED.has(program) || program === "explorer" || runBox(program, window) || showsFiles(window);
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
