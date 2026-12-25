// The one place where the editor starts git, and the rule it is held to: git is started only
// for an open folder that is trusted (src/ide/trust.ts).
//
// Git obeys the repository it runs in. Its .git/config and its hooks can name programs for git to
// start: core.fsmonitor, core.hooksPath and .git/hooks, filter.<name>.clean, smudge and process
// (run by a plain `git status` when .gitattributes names the filter), diff.<name>.textconv and
// command, merge drivers, core.sshCommand, core.gitProxy, credential helpers, gpg.program,
// core.editor, sequence.editor, core.pager, aliases, and include.path that pulls in more. In a
// folder whose .git came from a stranger (an unpacked archive, a copied folder) those are the
// stranger's programs. Turning such keys off one by one is a list that always misses one, so in
// a folder that is not trusted no git process is started at all: not to read the status, not to
// ask where the repository begins, not to ask which files are ignored.
//
// Everything under src/ide/ that needs git goes through GitRunner (git.ts, files.ts, finder.ts).
// Nothing else in this folder may start git; tests/ide-git-trust.test.ts reads the sources and
// fails when another place does.
import { killTree } from "../procs";
import { NotTrustedError, type Trust } from "./trust";
import { IdeError, within, type Workspace } from "./workspace";

/** What a git route answers (with 423) for a folder that is not trusted. The page shows the same words with its Trust button. */
export const GIT_OFF_TEXT = "Source control is off until you trust this folder.";

/** `timedOut` is true when git was stopped because it ran longer than it was given (RunOptions.timeoutMs). */
export interface Ran { ok: boolean; out: string; err: string; timedOut?: boolean }

export interface RunOptions {
  env?: Record<string, string>;
  /** Text for git's standard input. */
  input?: string;
  timeoutMs?: number;
}

export class GitRunner {
  constructor(private readonly workspace: Workspace, private readonly trust: Trust) {}

  /** Whether git may be started for an open folder. False for anything that is not one of the open folders. */
  allowed(root: string): boolean {
    return this.workspace.paths().includes(root) && this.trust.of(root).trusted;
  }

  /**
   * Refuses unless git may be started for `root`: 403 when it is not one of the open folders as
   * the workspace spells them (Workspace.root or Workspace.resolve gave it), 423 when it is not
   * trusted. Called by the routes before they look at anything else, and again by every start.
   */
  require(root: string): void {
    if (!this.workspace.paths().includes(root)) throw new IdeError("That folder is not open.", 403);
    if (!this.trust.of(root).trusted) throw new NotTrustedError(GIT_OFF_TEXT);
  }

  /**
   * Starts git. `root` is the open folder it is started for, whose trust decides; `cwd` is where
   * git runs: that folder, a folder inside it, or the top of the repository the folder is in.
   * This is the only call to Bun.spawn with git in src/ide/.
   */
  private start(root: string, cwd: string, args: string[], options: RunOptions, stderr: "pipe" | "ignore") {
    this.require(root);
    if (!within(root, cwd) && !within(cwd, root)) throw new IdeError("That path is not inside an open folder.", 403);
    return Bun.spawn(["git", "-C", cwd, ...args], {
      stdout: "pipe", stderr, stdin: options.input === undefined ? "ignore" : "pipe", windowsHide: true,
      // Never a prompt in a window nobody sees: a command that needs a password fails and says so.
      // Nor a write nobody asked for: reading the status may not refresh the index file, which the watcher would
      // report as a change in git and the interface would answer by reading the status again.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0", ...options.env },
    });
  }

  /** Runs git and gives what it printed. A refusal for want of trust is thrown; git failing to start, or failing, is an answer with `ok` false. */
  async run(root: string, cwd: string, args: string[], options: RunOptions = {}): Promise<Ran> {
    const child = this.spawned(() => this.start(root, cwd, args, options, "pipe"));
    if ("failed" in child) return { ok: false, out: "", err: child.failed };
    let timedOut = false;
    // Git that runs too long is ended with what it started (ssh, a credential helper, the
    // server's side of a local fetch): those hold its output open, and would otherwise keep the
    // answer waiting after git itself is gone.
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      // While git still runs, so that what it started can be found by it: on Windows a process's children outlive it.
      killTree(child.pid);
      child.kill();
    }, options.timeoutMs);
    try {
      if (options.input !== undefined && child.stdin) {
        child.stdin.write(options.input);
        await child.stdin.end();
      }
      const read = Promise.all([new Response(child.stdout).text(), new Response(child.stderr as ReadableStream).text()]);
      const code = await child.exited;
      if (timedOut) return { ok: false, out: "", err: "", timedOut: true };
      const [out, err] = await read;
      return { ok: code === 0, out, err: err.trim() };
    } catch (err) {
      return { ok: false, out: "", err: (err as Error).message, ...(timedOut ? { timedOut } : {}) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs git and gives what it printed byte for byte; null when git failed. */
  async bytes(root: string, cwd: string, args: string[]): Promise<Uint8Array | null> {
    const child = this.spawned(() => this.start(root, cwd, args, {}, "ignore"));
    if ("failed" in child) return null;
    try {
      const [bytes, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
      return code === 0 ? new Uint8Array(bytes) : null;
    } catch {
      return null;
    }
  }

  /** A refusal goes on to the caller as it is; git that cannot be started (it is not installed) is a failure to report. */
  private spawned<T>(start: () => T): T | { failed: string } {
    try {
      return start();
    } catch (err) {
      if (err instanceof IdeError) throw err;
      return { failed: (err as Error).message };
    }
  }
}
