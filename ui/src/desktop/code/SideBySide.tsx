// Two texts side by side with what differs between them marked, neither of them editable: the
// view of what a commit changed in a file. (A working file's changes, where each part can be
// staged, are drawn by EditorArea's own view with the same CodeMirror merge view.)
import { MergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { useEffect, useRef } from "react";
import { isDark } from "../../lib/themed";
import { highlighting } from "./highlight";
import { languageForPath } from "./languages";
import { loadLanguage } from "./treesitter";

/** `path` only says which language the texts are in. */
export function SideBySide({ before, after, path }: { before: string; after: string; path: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let gone = false;
    let merge: MergeView | null = null;
    void (async () => {
      const language = languageForPath(path, after.slice(0, 200).split("\n")[0] ?? "");
      const loaded = language ? await loadLanguage(language).catch(() => null) : null;
      if (gone || !host.current) return;
      const shared = [lineNumbers(), EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.darkTheme.of(isDark()), loaded ? highlighting(loaded) : []];
      host.current.textContent = "";
      merge = new MergeView({
        a: { doc: before, extensions: shared }, b: { doc: after, extensions: shared },
        parent: host.current, gutter: true, highlightChanges: true, collapseUnchanged: { margin: 3, minSize: 6 },
        // Two long texts with little in common are compared roughly rather than for seconds.
        diffConfig: { scanLimit: 5000, timeout: 1500 },
      });
    })();
    return () => { gone = true; merge?.destroy(); };
  }, [before, after, path]);
  return <div className="code-diff" ref={host} />;
}
