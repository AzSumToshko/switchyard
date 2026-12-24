// What a paired phone is shown of a task's changes: a unified diff from git cut into its files and
// their lines, or the before and after texts an agent reported turned into the same shape. Text
// from git and from agents is data here: it is only cut and labelled, never run or interpreted.

/** One line of a file's changes: "add", "del", "" (kept), "hunk" (a gap or git's own @@ line) or "note". */
export type DiffLine = [kind: "add" | "del" | "" | "hunk" | "note", text: string];

export interface ChangedFile {
  path: string;
  /** For a renamed file: its name before. */
  from?: string;
  change: "added" | "removed" | "changed" | "renamed";
  added: number;
  removed: number;
  /** Git said it is not text. */
  binary?: boolean;
  /** The texts were too large to keep, or the diff was cut before this file ended. */
  truncated?: boolean;
  lines: DiffLine[];
}

/** No single line is sent longer than this: a minified file is one line of megabytes. */
const LINE_CHARS = 2000;
const cut = (text: string) => (text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS)} …` : text);

/** Git quotes a name with unusual characters: "a/caf\303\251.txt". Given back as it is on disk. */
function unquote(name: string): string {
  if (!name.startsWith('"') || !name.endsWith('"')) return name;
  const bytes: number[] = [];
  const body = name.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") { bytes.push(...new TextEncoder().encode(body[i]!)); continue; }
    const octal = body.slice(i + 1, i + 4);
    if (/^[0-7]{3}$/.test(octal)) { bytes.push(parseInt(octal, 8)); i += 3; continue; }
    const next = body[++i] ?? "";
    bytes.push(...new TextEncoder().encode(next === "n" ? "\n" : next === "t" ? "\t" : next));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** A unified diff (git diff, with a/ and b/ before the names) as its files, in git's order. */
export function parseDiff(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const chunk of diff.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith("diff --git ")) continue;
    const rows = chunk.split("\n");
    // The names in the first line cannot be told apart when they hold spaces; the lines below it can.
    const header = rows[0]!.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/);
    const file: ChangedFile = { path: header?.[2] ?? "", change: "changed", added: 0, removed: 0, lines: [] };
    let body = false;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i]!;
      if (!body) {
        if (row.startsWith("@@")) body = true;
        else {
          if (row.startsWith("new file mode")) file.change = "added";
          else if (row.startsWith("deleted file mode")) file.change = "removed";
          else if (row.startsWith("rename from ")) { file.change = "renamed"; file.from = unquote(row.slice(12)); }
          else if (row.startsWith("rename to ")) file.path = unquote(row.slice(10));
          else if (row.startsWith("+++ ") && row !== "+++ /dev/null") file.path = unquote(row.slice(4).replace(/\t.*$/, "")).replace(/^b\//, "");
          else if (row.startsWith("--- ") && row !== "--- /dev/null" && file.change === "removed") file.path = unquote(row.slice(4).replace(/\t.*$/, "")).replace(/^a\//, "");
          else if (row.startsWith("Binary files ") || row === "GIT binary patch") file.binary = true;
          continue;
        }
      }
      if (row.startsWith("@@")) file.lines.push(["hunk", cut(row)]);
      else if (row.startsWith("+")) { file.added++; file.lines.push(["add", cut(row.slice(1))]); }
      else if (row.startsWith("-")) { file.removed++; file.lines.push(["del", cut(row.slice(1))]); }
      else if (row.startsWith(" ")) file.lines.push(["", cut(row.slice(1))]);
      // "\ No newline at end of file" and the empty row after the last line say nothing a phone needs.
    }
    if (file.path) files.push(file);
  }
  return files;
}

/** Texts longer than this many lines on both sides are not compared line by line: shown as all removed, all added. */
const COMPARE_CELLS = 4_000_000;
/** Unchanged lines kept around each change. */
const AROUND = 3;

/** The lines of two versions of a text, as a diff with a few unchanged lines around each change. */
export function textDiff(before: string, after: string): { lines: DiffLine[]; added: number; removed: number } {
  const a = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const b = after === "" ? [] : after.replace(/\r\n/g, "\n").split("\n");
  // What both versions start and end with needs no comparing.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail);
  const middle: DiffLine[] = [];
  if (x.length * y.length > COMPARE_CELLS) middle.push(...x.map((line): DiffLine => ["del", line]), ...y.map((line): DiffLine => ["add", line]));
  else {
    const width = y.length + 1;
    const table = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { middle.push(["", x[i]!]); i++; j++; }
      else if (i < x.length && (j >= y.length || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) middle.push(["del", x[i++]!]);
      else middle.push(["add", y[j++]!]);
    }
  }
  const all: DiffLine[] = [...a.slice(0, head).map((line): DiffLine => ["", line]), ...middle, ...a.slice(a.length - tail).map((line): DiffLine => ["", line])];
  const near = new Uint8Array(all.length);
  all.forEach((line, at) => { if (line[0] !== "") for (let k = Math.max(0, at - AROUND); k <= Math.min(all.length - 1, at + AROUND); k++) near[k] = 1; });
  const lines: DiffLine[] = [];
  let added = 0, removed = 0;
  all.forEach((line, at) => {
    if (line[0] === "add") added++;
    else if (line[0] === "del") removed++;
    if (near[at]) lines.push([line[0], cut(line[1])]);
    else if (at === 0 || near[at - 1]) lines.push(["hunk", "⋯"]);
  });
  return { lines, added, removed };
}

/** A file as an agent reported it (the text before its first edit and the text now), in the shape of a file of a diff. */
export function editedFile(change: { path: string; oldText: string | null; newText: string; truncated?: boolean }, shown: string): ChangedFile {
  const created = change.oldText === null;
  if (change.truncated) return { path: shown, change: created ? "added" : "changed", added: 0, removed: 0, truncated: true, lines: [] };
  const { lines, added, removed } = textDiff(change.oldText ?? "", change.newText ?? "");
  return { path: shown, change: created ? "added" : "changed", added, removed, lines };
}
