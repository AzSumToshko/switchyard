// Whether an open folder is trusted: whether the editor may start programs that act on what
// the folder itself says. A language server can run the project's own code (rust-analyzer runs
// build scripts and procedural macros, the TypeScript server can be the copy in node_modules),
// git runs the programs a repository's own settings name (hooks, filters, a file monitor), even
// for a plain look at what changed, and an agent started in a folder reads that folder's settings
// for agents. So until a folder is trusted none of that is started in it (gitrun.ts holds git to
// it); reading, editing and search go on as before.
//
// A folder is trusted when it is, or is inside, a project registered in Switchyard (agents are
// already allowed to run code there), when the user said so in the editor, or when it is inside
// a folder the user trusted. The answer is worked out each time it is needed, from the projects
// as they are now and from the list kept in the editor's own state (Workspace), so taking a
// project out of the settings ends its trust without anything else to keep in step.
import { isAbsolute } from "node:path";
import { canonical } from "../gitops";
import { IdeError, networkPath, within, type Workspace } from "./workspace";

/** Why a folder is trusted: it belongs to a registered project, the user chose it, or it is inside a folder the user chose. */
export type TrustReason = "project" | "chosen" | "parent";

export interface FolderTrust {
  /** An open folder, spelled as the workspace spells it. */
  path: string;
  trusted: boolean;
  reason?: TrustReason;
  /** The folder the trust comes from when that is another one: the project the folder is inside, or the trusted folder above it. */
  by?: string;
}

/**
 * The HTTP status of a refusal for want of trust. The other refusals of the editor's routes are
 * 403 (not inside an open folder), 404 and 410, so this one can be told from them.
 */
export const NOT_TRUSTED = 423;

/** Something was asked for a folder that is not trusted, and was not done. */
export class NotTrustedError extends IdeError {
  constructor(message = "This folder is not trusted yet, so no language server is started in it. Trust the folder first.") {
    super(message, NOT_TRUSTED);
  }
}

const same = (a: string, b: string) => within(a, b) && within(b, a);

export class Trust {
  /** `projects` are the folders registered in Switchyard's settings, read anew at every question. */
  constructor(private readonly workspace: Workspace, private readonly projects: () => { path: string }[]) {}

  /** The registered projects as the file system spells them, so that one written with a link or another case still matches. A path on another computer is never looked at. */
  private projectFolders(): string[] {
    const folders: string[] = [];
    for (const project of this.projects()) {
      if (typeof project?.path === "string" && isAbsolute(project.path) && !networkPath(project.path)) folders.push(canonical(project.path));
    }
    return folders;
  }

  private decide(folder: string, projects: string[], chosen: string[]): FolderTrust {
    // The deepest match is named, as the one the user will recognise.
    const deepest = (list: string[]) => list.filter((outer) => within(outer, folder)).sort((a, b) => b.length - a.length)[0];
    const project = deepest(projects);
    if (project) return { path: folder, trusted: true, reason: "project", ...(same(project, folder) ? {} : { by: project }) };
    const above = deepest(chosen);
    if (!above) return { path: folder, trusted: false };
    return same(above, folder) ? { path: folder, trusted: true, reason: "chosen" } : { path: folder, trusted: true, reason: "parent", by: above };
  }

  /** Whether a folder is trusted, and why. `folder` is an open folder as the workspace returned it (Workspace.root), never text from a request. */
  of(folder: string): FolderTrust {
    return this.decide(folder, this.projectFolders(), this.workspace.trustedFolders());
  }

  /** The same for every open folder, in their order. */
  list(): FolderTrust[] {
    const projects = this.projectFolders();
    const chosen = this.workspace.trustedFolders();
    return this.workspace.paths().map((folder) => this.decide(folder, projects, chosen));
  }

  /** Refuses with NotTrustedError unless the folder is trusted. `message` says what was not done. */
  require(folder: string, message?: string): void {
    if (!this.of(folder).trusted) throw new NotTrustedError(message);
  }

  /** The user trusts an open folder. */
  trust(given: unknown): FolderTrust[] {
    const folder = this.workspace.root(given);
    const chosen = this.workspace.trustedFolders();
    if (!chosen.some((known) => same(known, folder))) this.workspace.setTrusted([...chosen, folder]);
    return this.list();
  }

  /**
   * The user no longer trusts an open folder. The folder is taken off the list, and so is every
   * trusted folder above it: otherwise it would stay trusted through one of those, and that one
   * may not be open to be named. Folders beside it that leaned on the same parent lose their
   * trust with it, which only ever asks the question again. A folder of a registered project
   * stays trusted; that is ended by taking the project out of Switchyard's settings.
   */
  forget(given: unknown): FolderTrust[] {
    const folder = this.workspace.root(given);
    const chosen = this.workspace.trustedFolders();
    const kept = chosen.filter((known) => !within(known, folder));
    if (kept.length !== chosen.length) this.workspace.setTrusted(kept);
    return this.list();
  }
}
