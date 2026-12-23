// A Markdown file as it reads (Ctrl+Shift+V, or Ctrl+K V for beside its text). The file is
// repository data: `marked` cuts it into pieces and each piece becomes a React element here, so
// nothing in it is ever handed to the page as HTML. HTML written inside the Markdown is not run
// either: its pictures and line breaks are picked out and its other tags are dropped. A link
// names where it leads before it leaves the app, and a picture on the internet is not fetched.
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { lexer, type Token, type Tokens } from "marked";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { copyText, openMenu, toast } from "../../components/overlay";
import { bridge, inApp } from "../../lib/bridge";
import { isDark } from "../../lib/themed";
import { fileName, ide, parentOf, pathKey } from "./api";
import { bufferFor } from "./buffers";
import { highlighting } from "./highlight";
import { languageByName } from "./languages";
import { code, rootFor, useCode, type Tab } from "./state";
import { loadLanguage } from "./treesitter";
import { openFile } from "./workbench";

/** More than this much of a file is not drawn: a preview is for documents, not for data. */
const MAX_TEXT = 600_000;
/** A code block longer than this keeps one colour. */
const MAX_CODE = 60_000;

// ---- text ----

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", reg: "®", trade: "™", hellip: "…",
  mdash: "—", ndash: "–", larr: "←", rarr: "→", uarr: "↑", darr: "↓", times: "×", middot: "·", bull: "•", laquo: "«", raquo: "»",
};
/** `&amp;` and its kind as the characters they stand for. Markdown leaves them to HTML, and there is none here. */
const decode = (text: string): string => text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
  if (name[0] !== "#") return NAMED[name.toLowerCase()] ?? whole;
  const point = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : whole;
});

/** The words of a heading or a link without their marks, for its address and for a picture's caption. */
const plain = (tokens: Token[] | undefined, fallback = ""): string => (tokens ? tokens.map((token) => ("tokens" in token && token.tokens ? plain(token.tokens) : token.type === "html" || token.type === "br" ? " " : decode("text" in token ? String(token.text) : ""))).join("") : decode(fallback));

/** A heading's address as GitHub makes it, so links written for GitHub land here too. */
const slugOf = (text: string): string => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

// ---- where a link leads ----

type Target = { kind: "anchor"; slug: string } | { kind: "web"; url: string } | { kind: "file"; path: string; anchor: string } | { kind: "data"; url: string } | { kind: "other"; url: string };

const unescaped = (text: string): string => { try { return decodeURIComponent(text); } catch { return text; } };

/** `folder` is the folder the Markdown file is in. */
function targetOf(href: string, folder: string): Target {
  const raw = href.trim();
  if (raw.startsWith("#")) return { kind: "anchor", slug: slugOf(unescaped(raw.slice(1))) };
  if (/^https?:\/\//i.test(raw)) return { kind: "web", url: raw };
  // Only pictures the page can draw without running anything: no SVG.
  if (/^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(raw)) return { kind: "data", url: raw.replace(/\s/g, "") };
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//") || raw.startsWith("\\\\")) return { kind: "other", url: raw };
  const hash = raw.indexOf("#");
  const file = unescaped((hash < 0 ? raw : raw.slice(0, hash)).replace(/\?.*$/, "")).split("\\").join("/");
  // A path from "/" is from the top of the repository on GitHub: here, from the open folder the file is in.
  const parts = (file.startsWith("/") ? (rootFor(folder)?.path ?? folder) : folder).split(/[\\/]/).filter(Boolean);
  for (const part of file.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (parts.length > 1) parts.pop(); } else parts.push(part);
  }
  // Whether the result is inside an open folder is the daemon's to say (Workspace.resolve), when it is read.
  return { kind: "file", path: parts.join("\\"), anchor: hash < 0 ? "" : unescaped(raw.slice(hash + 1)) };
}

async function openInBrowser(url: string): Promise<void> {
  try {
    // The app's own command takes http and https addresses only. In a plain browser (the dev server) there is no app.
    if (inApp) await bridge.invoke("open_link", { url });
    else window.open(url, "_blank", "noopener,noreferrer");
  } catch (err) {
    toast(String((err as Error)?.message ?? err), "error");
  }
}

// ---- drawing ----

interface Ctx {
  /** The folder the file is in. */
  folder: string;
  /** How often each heading address has been given out, so a second "Usage" becomes "usage-1". */
  slugs: Map<string, number>;
  follow(href: string, from: HTMLElement): void;
}

const Picture = memo(function Picture({ href, alt, title, folder, width }: { href: string; alt: string; title?: string | null; folder: string; width?: number }) {
  const target = useMemo(() => targetOf(href, folder), [href, folder]);
  const path = target.kind === "file" ? target.path : null;
  const [read, setRead] = useState<{ path: string; src?: string } | null>(null);
  useEffect(() => {
    if (!path) return;
    let gone = false;
    ide.read(path).then((content) => { if (!gone) setRead({ path, ...(content.kind === "image" ? { src: content.dataUrl } : {}) }); }, () => { if (!gone) setRead({ path }); });
    return () => { gone = true; };
  }, [path]);
  const src = target.kind === "data" ? target.url : read && read.path === path ? read.src : undefined;
  if (src) return <img className="md-img" src={src} alt={alt} title={title ?? undefined} {...(width ? { width } : {})} />;
  const why = target.kind === "web" ? "Not loaded: this picture is on the internet." : target.kind === "file" ? (read && read.path === path ? "This picture could not be read." : "") : "This picture cannot be shown.";
  return <span className="md-img-off" title={[title, href, why].filter(Boolean).join("\n")}><Icon name="image" />{alt || fileName(href.replace(/[?#].*$/, ""))}</span>;
});

/** A fenced block of code, in the editor's colours when its language is one the editor knows. */
const CodeBlock = memo(function CodeBlock({ text, lang }: { text: string; lang: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [coloured, setColoured] = useState(false);
  useEffect(() => {
    const language = lang && text.length <= MAX_CODE ? languageByName(lang) : undefined;
    if (!language) return;
    let gone = false;
    let view: EditorView | null = null;
    loadLanguage(language).then((loaded) => {
      if (gone || !loaded || !host.current) return;
      view = new EditorView({ parent: host.current, state: EditorState.create({ doc: text, extensions: [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.darkTheme.of(isDark()), highlighting(loaded)] }) });
      setColoured(true);
    }, () => {});
    return () => { gone = true; view?.destroy(); setColoured(false); };
  }, [text, lang]);
  return <div className="md-code">{coloured ? null : <pre><code>{text}</code></pre>}<div ref={host} /></div>;
});

const attribute = (tag: string, name: string): string | undefined => {
  const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return found ? decode(found[1] ?? found[2] ?? found[3] ?? "") : undefined;
};
const pictureFromTag = (tag: string, ctx: Ctx, key: number): ReactNode => {
  const src = attribute(tag, "src");
  const width = Number(attribute(tag, "width"));
  return src ? <Picture key={key} href={src} alt={attribute(tag, "alt") ?? ""} title={attribute(tag, "title")} folder={ctx.folder} {...(width > 0 && width < 4000 ? { width } : {})} /> : null;
};

/**
 * HTML written in the Markdown. None of it is run: comments, scripts and styles go, a picture
 * is drawn as a Markdown picture would be, the end of a paragraph, row or line starts a new
 * line, and what is left of the tags is dropped so their words remain.
 */
function htmlBlock(html: string, ctx: Ctx, key: number): ReactNode {
  const clean = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  const lines: ReactNode[] = [];
  let index = 0;
  for (const piece of clean.split(/<br\s*\/?>|<\/(?:p|div|h[1-6]|li|tr|summary|details|table|ul|ol|blockquote|center)\s*>/i)) {
    const parts: ReactNode[] = [];
    let last = 0;
    const words = (text: string) => { const said = decode(text.replace(/<[^>]*>?/g, "")).replace(/\s+/g, " "); if (said.trim()) parts.push(said); };
    for (const match of piece.matchAll(/<img\b[^>]*>/gi)) {
      words(piece.slice(last, match.index));
      parts.push(pictureFromTag(match[0], ctx, parts.length));
      last = match.index + match[0].length;
    }
    words(piece.slice(last));
    if (parts.length) lines.push(<p key={index++} className={/align\s*=\s*["']?center|<center\b/i.test(piece) ? "md-center" : undefined}>{parts}</p>);
  }
  return lines.length ? <div key={key} className="md-html">{lines}</div> : null;
}

function inline(tokens: Token[] | undefined, ctx: Ctx): ReactNode[] {
  return (tokens ?? []).map((token, key): ReactNode => {
    switch (token.type) {
      case "text": return (token as Tokens.Text).tokens ? <span key={key}>{inline((token as Tokens.Text).tokens, ctx)}</span> : decode(String(token.text));
      case "escape": return String(token.text);
      case "strong": return <strong key={key}>{inline(token.tokens, ctx)}</strong>;
      case "em": return <em key={key}>{inline(token.tokens, ctx)}</em>;
      case "del": return <del key={key}>{inline(token.tokens, ctx)}</del>;
      case "codespan": return <code key={key}>{decode(String(token.text))}</code>;
      case "br": return <br key={key} />;
      case "link": {
        const { href, title } = token as Tokens.Link;
        const go = (from: HTMLElement) => ctx.follow(href, from);
        return (
          <a key={key} className="md-link" role="link" tabIndex={0} title={title ? `${title}\n${href}` : href}
            onClick={(event) => { event.preventDefault(); go(event.currentTarget); }}
            onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); go(event.currentTarget); } }}>
            {inline(token.tokens, ctx)}
          </a>
        );
      }
      case "image": return <Picture key={key} href={(token as Tokens.Image).href} alt={decode(String(token.text))} title={(token as Tokens.Image).title} folder={ctx.folder} />;
      case "html": {
        const tag = String(token.text);
        return /^<br\s*\/?>/i.test(tag) ? <br key={key} /> : /^<img\b/i.test(tag) ? pictureFromTag(tag, ctx, key) : null;
      }
      default: return "text" in token ? decode(String(token.text)) : null;
    }
  });
}

function blocks(tokens: Token[], ctx: Ctx, loose = false): ReactNode[] {
  return tokens.map((token, key): ReactNode => {
    switch (token.type) {
      case "heading": {
        const { depth, tokens: inner } = token as Tokens.Heading;
        const base = slugOf(plain(inner));
        const seen = ctx.slugs.get(base) ?? 0;
        ctx.slugs.set(base, seen + 1);
        const Tag = `h${Math.min(6, Math.max(1, depth))}` as "h1";
        return <Tag key={key} data-slug={seen ? `${base}-${seen}` : base}>{inline(inner, ctx)}</Tag>;
      }
      case "paragraph": return <p key={key}>{inline((token as Tokens.Paragraph).tokens, ctx)}</p>;
      // The text of a list item: a paragraph of its own only when the list is written with gaps.
      case "text": {
        const said = (token as Tokens.Text).tokens ? inline((token as Tokens.Text).tokens, ctx) : decode(String(token.text));
        return loose ? <p key={key}>{said}</p> : <span key={key}>{said}</span>;
      }
      case "code": return <CodeBlock key={key} text={String(token.text)} lang={String((token as Tokens.Code).lang ?? "").trim().split(/[\s,{]/)[0] ?? ""} />;
      case "blockquote": return <blockquote key={key}>{blocks((token as Tokens.Blockquote).tokens, ctx)}</blockquote>;
      case "hr": return <hr key={key} />;
      case "list": {
        const list = token as Tokens.List;
        const items = list.items.map((item, index) => (
          <li key={index} className={item.task ? "md-task" : undefined}>
            {item.task ? <span className={`md-check ${item.checked ? "on" : ""}`} role="img" aria-label={item.checked ? "Done:" : "Not done:"}>{item.checked ? <Icon name="check" /> : null}</span> : null}
            {blocks(item.tokens, ctx, item.loose)}
          </li>
        ));
        return list.ordered ? <ol key={key} start={typeof list.start === "number" ? list.start : undefined}>{items}</ol> : <ul key={key}>{items}</ul>;
      }
      case "table": {
        const table = token as Tokens.Table;
        const cell = (item: Tokens.TableCell, index: number, Tag: "th" | "td") => <Tag key={index} className={item.align ? `al-${item.align}` : undefined}>{inline(item.tokens, ctx)}</Tag>;
        return (
          <div key={key} className="md-table">
            <table>
              <thead><tr>{table.header.map((item, index) => cell(item, index, "th"))}</tr></thead>
              <tbody>{table.rows.map((row, index) => <tr key={index}>{row.map((item, at) => cell(item, at, "td"))}</tr>)}</tbody>
            </table>
          </div>
        );
      }
      case "html": return htmlBlock(String(token.text), ctx, key);
      default: return null;
    }
  });
}

export function MarkdownPreview({ tab }: { tab: Tab }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ text?: string; error?: string }>({});
  // The text follows the editor while the file is open there, and the disk when it is not.
  const edits = useCode((s) => s.outlineVersion);
  const disk = useCode((s) => s.treeVersion);
  const last = useRef<{ from: "nothing" | "editor" | "disk"; disk: number }>({ from: "nothing", disk: 0 });
  useEffect(() => {
    const open = bufferFor(tab.path)?.view;
    if (open) {
      last.current.from = "editor";
      const text = open.state.doc.toString();
      setState((was) => (was.text === text ? was : { text }));
      return;
    }
    const changed = code.get().treeChanged;
    const stale = last.current.from !== "disk" || (disk !== last.current.disk && (!changed || changed.includes(pathKey(parentOf(tab.path)))));
    last.current = { from: "disk", disk };
    if (!stale) return;
    let gone = false;
    ide.read(tab.path).then((content) => {
      if (gone) return;
      if (content.kind !== "text") return setState({ error: "This file is not text." });
      setState((was) => (was.text === content.text ? was : { text: content.text }));
    }, (err) => { if (!gone) setState({ error: String((err as Error)?.message ?? err) }); });
    return () => { gone = true; };
  }, [tab.path, edits, disk]);

  const follow = useCallback((href: string, from: HTMLElement) => {
    const toHeading = (slug: string) => {
      const heading = [...(box.current?.querySelectorAll<HTMLElement>("[data-slug]") ?? [])].find((candidate) => candidate.dataset.slug === slug);
      if (heading) heading.scrollIntoView({ block: "start", behavior: "smooth" });
      else toast("This file has no heading with that name.");
    };
    const target = targetOf(href, parentOf(tab.path));
    if (target.kind === "anchor") return toHeading(target.slug);
    if (target.kind === "file") {
      const line = /^L(\d+)/.exec(target.anchor);
      if (pathKey(target.path) === pathKey(tab.path) && target.anchor && !line) return toHeading(slugOf(target.anchor));
      return void openFile(target.path, line ? { line: Number(line[1]) } : {});
    }
    // The words of a link are the file's; where it leads is said before it is followed.
    const address = target.kind === "data" ? "" : target.url;
    openMenu(from, [
      target.kind === "web" ? { label: `Open ${address.length > 70 ? `${address.slice(0, 69)}…` : address} in the browser`, icon: "globe", run: () => void openInBrowser(address) } : null,
      address ? { label: "Copy the address", icon: "copy", run: () => void copyText(address, "Address copied") } : null,
    ], { start: true });
  }, [tab.path]);

  const drawn = useMemo((): { doc?: ReactNode[]; cut?: boolean; error?: string } => {
    if (state.text === undefined) return {};
    const cut = state.text.length > MAX_TEXT;
    try {
      return { doc: blocks(lexer(cut ? state.text.slice(0, MAX_TEXT) : state.text), { folder: parentOf(tab.path), slugs: new Map(), follow }), cut };
    } catch (err) {
      return { error: String((err as Error)?.message ?? err) };
    }
  }, [state.text, tab.path, follow]);

  const error = state.error ?? drawn.error;
  return (
    <>
      <div className="diff-head">
        <span className="truncate grow">{`Preview of ${fileName(tab.path)}`}</span>
        <button className="small" onClick={() => void openFile(tab.path)}><Icon name="open" />Open file</button>
      </div>
      {error ? <ListState kind="error" title="This file could not be shown" text={error} /> : null}
      {drawn.cut ? <div className="code-notice" role="status"><Icon name="alert" /><span>This file is long: only its beginning is shown.</span></div> : null}
      <div className="md-preview" ref={box} tabIndex={0} aria-label={`Preview of ${fileName(tab.path)}`}>
        {drawn.doc ? <article className="md-doc">{drawn.doc}</article> : error ? null : <div className="code-loading"><span className="spinner" /></div>}
      </div>
    </>
  );
}
