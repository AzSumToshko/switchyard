// The symbols of a whole project, as a language server answers `workspace/symbol`: read out of
// the answer into what the list shows. The answer comes from another program and is made of what
// is in the repository, so only entries of the right shape are kept and every text is cut to a
// length. Nothing here touches the page (tests/symbols.test.ts).

export interface FoundSymbol {
  name: string;
  /** What kind of thing it is, in a word ("function", "class"); empty when the server did not say. */
  kind: string;
  /** What it is inside (a class, a module), when the server said. */
  container: string;
  /** The file's address as the server wrote it. */
  uri: string;
  /** Line and column count from one. */
  line: number;
  column: number;
}

// The Language Server Protocol's numbers for kinds of symbols, from 1.
const KINDS = ["", "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor", "enum", "interface", "function", "variable", "constant", "string", "number", "boolean", "array", "object", "key", "null", "enum member", "struct", "event", "operator", "type parameter"];
/** The numbers of all the kinds, for telling a server that each of them is understood. */
export const SYMBOL_KINDS = KINDS.map((_word, index) => index).slice(1);

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);

/** The first `limit` entries of a server's answer, as symbols. An entry that is not one is passed over. */
export function symbolsOf(answer: unknown, limit = 200): FoundSymbol[] {
  if (!Array.isArray(answer)) return [];
  const out: FoundSymbol[] = [];
  for (const entry of answer.slice(0, limit) as { name?: unknown; kind?: unknown; containerName?: unknown; location?: { uri?: unknown; range?: { start?: { line?: unknown; character?: unknown } } } }[]) {
    const uri = entry?.location?.uri;
    if (typeof entry?.name !== "string" || !entry.name.trim() || typeof uri !== "string") continue;
    // A server may leave the place in the file out; the file then opens at its start.
    const start = entry.location?.range?.start;
    out.push({
      name: entry.name.split(/\s+/).join(" ").trim().slice(0, 200), kind: KINDS[count(entry.kind)] ?? "",
      container: typeof entry.containerName === "string" ? entry.containerName.split(/\s+/).join(" ").trim().slice(0, 200) : "",
      uri, line: count(start?.line) + 1, column: count(start?.character) + 1,
    });
  }
  return out;
}
