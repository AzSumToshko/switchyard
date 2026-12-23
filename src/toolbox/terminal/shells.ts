// The command line a terminal is opened with: a shell to type into, one command, or ssh to a host.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { ToolError } from "../outputs";
import { quoteArg } from "./conpty";

export const SHELLS = ["powershell", "pwsh", "cmd", "bash", "wsl"] as const;
export type Shell = (typeof SHELLS)[number];

export interface Launch {
  commandLine: string;
  /** How it is shown to people: "python", "PowerShell", "ssh home". */
  shown: string;
}

/**
 * PowerShell is opened without the user's profile: logos and prompts of their own taste cost seconds
 * and leave an agent guessing what a prompt looks like. `. $PROFILE` loads it when it is wanted.
 * What an agent types stays out of the user's own command history, and PowerShell does not
 * suggest earlier commands in grey behind the cursor, which would read as if they had been typed.
 * Two calls, as the PSReadLine of PowerShell 5.1 does not know the second setting.
 */
const QUIET = "try { Set-PSReadLineOption -HistorySaveStyle SaveNothing -ErrorAction Stop } catch {}; try { Set-PSReadLineOption -PredictionSource None -ErrorAction Stop } catch {}";
/** PowerShell's -Command answers 0 or 1 whatever the program answered; this passes the program's own code on. */
const PASS_CODE = "\n$ok = $?; if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $ok) { exit 1 }";

/** Git's bash. The `bash` in System32 is WSL's, and is what plain `bash` often finds. */
export function gitBash(): string | undefined {
  const git = Bun.which("git");
  const roots = [git && dirname(dirname(git)), process.env.ProgramFiles && join(process.env.ProgramFiles, "Git"), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "Git")];
  return roots.filter((root): root is string => Boolean(root)).map((root) => join(root, "bin", "bash.exe")).find((path) => existsSync(path));
}

/** Windows' own ssh before any other, so ~/.ssh is the one in the user's profile. */
export function sshPath(): string | undefined {
  const own = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe");
  return existsSync(own) ? own : Bun.which("ssh") ?? undefined;
}

/** A host as ssh takes it: a name from ~/.ssh/config, or user@address. Never something ssh would read as an option. */
export function hostName(given: string): string {
  const host = given.trim();
  if (!/^[\w][\w.@:%-]*$/.test(host)) throw new ToolError(`"${given}" is not a host. Give a name from ~/.ssh/config, or user@address.`);
  return host;
}

const NAMES: Record<Shell, string> = { powershell: "PowerShell", pwsh: "PowerShell 7", cmd: "cmd", bash: "bash", wsl: "WSL" };

export function commandLineFor(options: { command?: string; shell?: Shell; host?: string }): Launch {
  const command = options.command?.trim() || undefined;
  if (options.host) {
    const host = hostName(options.host);
    const ssh = sshPath();
    if (!ssh) throw new ToolError("There is no ssh on this computer. Windows has it under Settings, Optional features, OpenSSH Client.");
    // -t: a real terminal there too when a command is given. Alive messages end a session whose network went away.
    const parts = [ssh, "-t", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", host, ...(command ? [command] : [])];
    return { commandLine: parts.map(quoteArg).join(" "), shown: `ssh ${host}${command ? ` ${command}` : ""}` };
  }
  const shell = options.shell ?? "powershell";
  if (!SHELLS.includes(shell)) throw new ToolError(`There is no shell "${shell}". Use one of ${SHELLS.join(", ")}.`);
  const shown = command ?? NAMES[shell];
  switch (shell) {
    case "powershell":
    case "pwsh": {
      const exe = Bun.which(shell);
      if (!exe) throw new ToolError(shell === "pwsh" ? "PowerShell 7 (pwsh) is not installed here. Use shell powershell." : "PowerShell was not found.");
      const parts = command ? [exe, "-NoLogo", "-NoProfile", "-Command", command + PASS_CODE] : [exe, "-NoLogo", "-NoProfile", "-NoExit", "-Command", QUIET];
      return { commandLine: parts.map(quoteArg).join(" "), shown };
    }
    case "cmd": {
      const exe = quoteArg(process.env.ComSpec ?? "cmd.exe");
      // /s: cmd takes off exactly the outer quotes and leaves the command as it was written.
      return { commandLine: command ? `${exe} /d /s /c "${command}"` : exe, shown };
    }
    case "bash": {
      const exe = gitBash();
      if (!exe) throw new ToolError("Git's bash was not found here. Use shell wsl for a Linux shell, or powershell.");
      return { commandLine: [exe, "-l", ...(command ? ["-c", command] : ["-i"])].map(quoteArg).join(" "), shown };
    }
    case "wsl": {
      const exe = Bun.which("wsl");
      if (!exe) throw new ToolError("WSL is not installed here.");
      return { commandLine: [exe, ...(command ? ["--", "bash", "-lc", command] : [])].map(quoteArg).join(" "), shown };
    }
  }
}

/** Variables cross into WSL only when WSLENV names them. */
export function withWslEnv(env: Record<string, string>, names: string[]): Record<string, string> {
  if (!names.length) return env;
  return { ...env, WSLENV: [env.WSLENV, ...names.map((name) => `${name}/u`)].filter(Boolean).join(":") };
}
