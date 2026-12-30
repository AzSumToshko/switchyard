// The two files of the user's own that the editor reads: their keys (keymap.json) and their
// snippets (snippets.json), in the "editor" folder of Switchyard's home.
//
// A request never says where a file is. Each route names one of the two, and the path is put
// together here from the home folder and a fixed name; all that comes from the page is the text.
// The daemon keeps the text and does not read it: what a binding or a snippet means is decided
// in the editor, where a binding can only name one of the editor's commands.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../config";
import { writeText } from "../store";
import { IdeError } from "./workspace";
import { existsSync } from "../files";

export const USER_FILES_DIR = join(HOME, "editor");
/** The most text one of the files may hold. A keymap or a set of snippets written by hand is far below it. */
export const MAX_USER_FILE_BYTES = 256 * 1024;

const NAMES = { keymap: "keymap.json", snippets: "snippets.json" } as const;
export type UserFileKind = keyof typeof NAMES;

export interface UserFile {
  /** The file's text, or a text to start from when there is no file yet. */
  text: string;
  /** False when the file is not there and `text` is the starting text. */
  exists: boolean;
  /** Where the file is (or will be), for the user to see. */
  path: string;
}

/** What the keymap's tab shows before there is a file: how it is written, with nothing in force. */
export const KEYMAP_STARTER = `// Your own keys for Switchyard's editor, written the way Zed writes a keymap.
//
// A block binds keys to commands by their names. Two keys in a row are written with a space
// between them, and null takes a default key away. A block may say where it holds with
// "context": "Editor" (while typing in a file); without one it holds anywhere on the Code page.
// Your keys win over the defaults. The names of the commands are in the list under this text.
// Save, and the keys work at once.
//
// To try it, take the two slashes off the lines below:
[
  // {
  //   "bindings": {
  //     "ctrl-k ctrl-l": "editor::ToggleSoftWrap",
  //     "ctrl-e": null
  //   }
  // }
]
`;

/** What the snippets' tab shows before there is a file. */
export const SNIPPETS_STARTER = `// Your own snippets for Switchyard's editor, in the format VS Code and Zed share.
//
// Type a snippet's "prefix" in a file and pick it from the completions. In the "body", $1 and
// $2 are the places Tab goes to in turn, \${1:name} is such a place with a text to start from,
// and $0 is where the cursor ends. "scope" keeps a snippet to some languages; leave it out and
// the snippet is offered everywhere.
//
// To try it, take the two slashes off the lines below:
{
  // "Log a value": {
  //   "prefix": "log",
  //   "body": "console.log(\${1:value});$0",
  //   "description": "Write a value to the console",
  //   "scope": "typescript,javascript"
  // },
  // "Test": {
  //   "prefix": "test",
  //   "body": ["test(\\"\${1:what it does}\\", () => {", "\\t$0", "});"]
  // }
}
`;

const STARTERS: Record<UserFileKind, string> = { keymap: KEYMAP_STARTER, snippets: SNIPPETS_STARTER };

export class UserFiles {
  constructor(private readonly dir = USER_FILES_DIR) {}

  private path(kind: UserFileKind): string {
    return join(this.dir, NAMES[kind]);
  }

  read(kind: UserFileKind): UserFile {
    const path = this.path(kind);
    if (!existsSync(path)) return { text: STARTERS[kind], exists: false, path };
    // Written by hand outside the editor, it may be anything: something that is not a file, or far too large to be a keymap.
    const info = statSync(path);
    if (!info.isFile()) throw new IdeError(`${NAMES[kind]} in ${this.dir} is not a file.`, 409);
    if (info.size > MAX_USER_FILE_BYTES) throw new IdeError(`${NAMES[kind]} is larger than ${MAX_USER_FILE_BYTES / 1024} KB and is not read.`, 413);
    return { text: readFileSync(path, "utf8").replace(/^﻿/, ""), exists: true, path };
  }

  /** Replaces the file with `body.text`. Nothing else of the body is looked at. */
  write(kind: UserFileKind, body: { text?: unknown } | undefined): UserFile {
    const text = body?.text;
    if (typeof text !== "string") throw new IdeError("No text was given.");
    if (Buffer.byteLength(text, "utf8") > MAX_USER_FILE_BYTES) throw new IdeError(`That is more than ${NAMES[kind]} may hold (${MAX_USER_FILE_BYTES / 1024} KB).`, 413);
    const path = this.path(kind);
    mkdirSync(this.dir, { recursive: true });
    if (existsSync(path) && !statSync(path).isFile()) throw new IdeError(`${NAMES[kind]} in ${this.dir} is not a file.`, 409);
    writeText(path, text);
    return { text, exists: true, path };
  }
}
