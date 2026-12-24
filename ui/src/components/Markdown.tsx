// Renders the common subset of markdown agents write. Everything goes in as React text nodes,
// never as HTML: agent output is untrusted.
import { Fragment, memo, type ReactNode } from "react";

/** Draws a [[link]] to another note, by the name between the brackets. */
export type NoteLink = (name: string) => ReactNode;

function inline(text: string, link?: NoteLink): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /(`[^`\n]+`|\[\[[^[\]\n]+\]\]|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\))/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index;
    if (at > last) out.push(text.slice(last, at));
    const token = match[0];
    if (token.startsWith("`")) out.push(<code key={at}>{token.slice(1, -1)}</code>);
    else if (token.startsWith("**")) out.push(<b key={at}>{token.slice(2, -2)}</b>);
    else if (token.startsWith("[[")) out.push(link ? <Fragment key={at}>{link(token.slice(2, -2))}</Fragment> : token);
    else {
      // A link is shown as its label with the target as a tooltip. It is not made clickable:
      // where it points was chosen by an agent.
      const parts = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)!;
      out.push(<span key={at} className="ref" title={parts[2]}>{parts[1]}</span>);
    }
    last = at + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export const Markdown = memo(function Markdown({ source, link }: { source: string; /** For text whose [[links]] lead somewhere: the notes of the memory bank. */ link?: NoteLink }) {
  const blocks: ReactNode[] = [];
  let key = 0;
  source.split(/```[^\n]*\n?/).forEach((part, index) => {
    if (index % 2 === 1) return void blocks.push(<pre key={key++}>{part.replace(/\n$/, "")}</pre>);
    let list: { tag: "ol" | "ul"; items: ReactNode[] } | null = null;
    let paragraph: string[] = [];
    const flushList = () => {
      if (!list) return;
      const Tag = list.tag;
      blocks.push(<Tag key={key++}>{list.items}</Tag>);
      list = null;
    };
    const flush = () => {
      if (paragraph.length) blocks.push(<p key={key++}>{inline(paragraph.join(" "), link)}</p>);
      paragraph = [];
    };
    for (const raw of part.split("\n")) {
      const line = raw.trimEnd();
      const bullet = line.match(/^\s*(?:[-*]|(\d+)[.)])\s+(.*)$/);
      const heading = line.match(/^#{1,6}\s+(.*)$/);
      if (bullet) {
        flush();
        const tag = bullet[1] ? "ol" : "ul";
        if (list && (list as { tag: string }).tag !== tag) flushList();
        list ??= { tag, items: [] };
        list.items.push(<li key={list.items.length}>{inline(bullet[2]!, link)}</li>);
        continue;
      }
      flushList();
      if (heading) {
        flush();
        blocks.push(<div key={key++} className="h">{inline(heading[1]!, link)}</div>);
      } else if (!line.trim()) flush();
      else paragraph.push(line.trim());
    }
    flush();
    flushList();
  });
  return <div className="md">{blocks}</div>;
});
