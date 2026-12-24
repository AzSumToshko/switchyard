// The user's snippets in the editor: offered among the completions, beside what the language
// server and the words of the file offer, and filled in with CodeMirror's tab stops when picked.
// The file they come from is read by userfiles.ts; lib/snippets.ts turns a body into a template.
import { snippet, type Completion, type CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState, Facet, type Extension } from "@codemirror/state";
import { scopeAllows, toTemplate, typedOf, type Snippet } from "../../lib/snippets";
import { lspLanguageId, type LanguageDef } from "./languages";

interface FileInfo { path: string; names: string[] }
/** What a file's editor says of its file, for the snippets: where it is, and the names its language goes by. */
export const fileInfo = Facet.define<FileInfo, FileInfo>({ combine: (values) => values[0] ?? { path: "", names: [] } });

/**
 * The names a file's language goes by in a snippet's "scope", in lower case: Zed's name for it
 * ("tsx", "shell script"), the id it has here ("bash"), and what VS Code and the language
 * servers call it ("typescriptreact", "shellscript"), since that is what snippet files written
 * for VS Code say.
 */
export function languageNames(language: LanguageDef | undefined, path: string): string[] {
  if (!language) return ["plaintext"];
  const names = [language.name, language.id, language.id.split("/").pop() ?? "", lspLanguageId(language, path) ?? ""];
  // A .jsx file is JavaScript to Zed and "javascriptreact" to VS Code; both are let through.
  return [...new Set(names.map((name) => name.toLowerCase()).filter(Boolean))];
}

let snippets: Snippet[] = [];
/** The snippets in use from now on, in every open editor. */
export function setSnippets(list: Snippet[]): void {
  snippets = list;
}

const preview = (body: string): string => { const lines = body.split("\n"); return lines.length > 12 ? `${lines.slice(0, 12).join("\n")}\n…` : body; };

function option(one: Snippet, prefix: string, path: string): Completion {
  return {
    label: prefix,
    detail: one.name,
    type: "snippet",
    // Shown beside the list as plain text: the description, else the body as it is written.
    info: one.description ?? preview(one.body),
    // The template is made when the snippet is picked, so the date in it is that moment's.
    apply: (view, completion, from, to) => snippet(toTemplate(one.body, { path, now: new Date() }))(view, completion, from, to),
  };
}

/** The snippets for the file being typed in, each with its prefixes that `wanted` lets through. */
function offers(context: CompletionContext, wanted: (prefix: string) => boolean): { one: Snippet; prefix: string }[] {
  if (!snippets.length) return [];
  const { names } = context.state.facet(fileInfo);
  return snippets.filter((one) => scopeAllows(one, names)).flatMap((one) => one.prefixes.filter(wanted).map((prefix) => ({ one, prefix })));
}

const isWord = (prefix: string): boolean => /^\w+$/.test(prefix);

/** Prefixes that are one word ("log", "fori"): matched against the word being typed, like any other completion. */
const wordSnippets: CompletionSource = (context) => {
  const word = context.matchBefore(/\w+/);
  if (!word && !context.explicit) return null;
  const found = offers(context, isWord);
  if (!found.length) return null;
  const { path } = context.state.facet(fileInfo);
  return { from: word ? word.from : context.pos, options: found.map(({ one, prefix }) => option(one, prefix, path)), validFor: /^\w*$/ };
};

/**
 * Prefixes with a sign in them ("!", "#if", "for-of"): there is no word to match against, so one
 * is offered when the text before the cursor ends with its beginning, and replaces that much.
 */
const signSnippets: CompletionSource = (context) => {
  const found = offers(context, (prefix) => !isWord(prefix));
  if (!found.length) return null;
  const line = context.state.doc.lineAt(context.pos);
  const before = line.text.slice(Math.max(0, context.pos - line.from - 80), context.pos - line.from);
  let most = 0;
  let matching: typeof found = [];
  for (const offer of found) {
    const typed = typedOf(offer.prefix, before);
    if (typed > most) { most = typed; matching = [offer]; }
    else if (typed && typed === most) matching.push(offer);
  }
  if (!most) return null;
  const { path } = context.state.facet(fileInfo);
  return { from: context.pos - most, options: matching.map(({ one, prefix }) => option(one, prefix, path)), filter: false };
};

/** Puts the user's snippets among the completions of an editor. They add to the other sources and replace none. */
export const snippetCompletions: Extension = EditorState.languageData.of(() => [{ autocomplete: wordSnippets }, { autocomplete: signSnippets }]);
