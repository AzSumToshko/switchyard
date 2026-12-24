// Settings, Editor: how the Code page's editor and its terminals look and behave. These are the
// editor's own settings (ui/src/desktop/code/state.ts), the ones its commands switch, kept on this
// device and not in the config: each takes effect at once, in every open file, and there is
// nothing to save. The theme colours the whole window and is under Appearance.
import { useEffect, useState } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { sameValue } from "../../lib/settings";
import { applyEditorSettings } from "../code/buffers";
import { codeFont, DEFAULT_SETTINGS, updateSettings, useCode, type CodeSettings } from "../code/state";
import { NumberField, Segmented } from "./controls";
import { Row, Section } from "./fields";

type Flag = { [K in keyof CodeSettings]: CodeSettings[K] extends boolean ? K : never }[keyof CodeSettings];
interface Switch { key: Flag; title: string; text: string }

const TYPING: Switch[] = [
  { key: "closeBrackets", title: "Close brackets and quotes", text: "Typing the opening one adds the closing one behind the cursor." },
  { key: "autosave", title: "Save automatically", text: "A changed file is saved a moment after you stop typing." },
  { key: "formatOnSave", title: "Format on save", text: "The language server tidies a file when you save it. Files saved automatically are left as typed." },
];
const SHOWN: Switch[] = [
  { key: "wrap", title: "Wrap long lines", text: "A line wider than the editor goes on in the next row instead of running off to the side." },
  { key: "lineNumbers", title: "Line numbers", text: "At the left edge of every file." },
  { key: "activeLine", title: "Highlight the current line", text: "The line the cursor is in stands out a little." },
  { key: "indentGuides", title: "Indent guides", text: "A thin line at each level of indentation, stronger for the block the cursor is in." },
  { key: "whitespace", title: "Show spaces and tabs", text: "A dot for each space and an arrow for each tab." },
  { key: "stickyScroll", title: "Sticky scroll", text: "The lines that open the class and the function you are in stay at the top while you scroll. A click on one goes to it." },
  { key: "minimap", title: "Minimap", text: "An overview of the whole file at the right edge, with changed lines and problems marked. Click or drag in it to scroll. It hides when the editor is narrower than 600 pixels." },
  { key: "inlayHints", title: "Inlay hints", text: "The names of parameters and the types the language server worked out, written small between the code." },
  { key: "inlineBlame", title: "Who changed this line", text: "After the line the cursor is in: who last changed it, and when." },
  { key: "showIgnored", title: "Show ignored files", text: "Files git ignores are listed in the file tree, dimmed. Turned off, they are left out." },
];

const SAMPLE: [string, string][][] = [[["const", "keyword"], [" total ", ""], ["=>", "operator"], [" items.", ""], ["reduce", "function"], ["((sum, item) ", ""], ["=>", "operator"], [" sum + item.price, ", ""], ["0", "number"], [");", ""]], [["// 1lI 0O a != b >= c", "comment"]]];
const FONTS = ["Cascadia Code", "Consolas", "JetBrains Mono", "Fira Code", "Source Code Pro", "Lucida Console"];

export function EditorSection() {
  const settings = useCode((s) => s.settings);
  const set = (change: Partial<CodeSettings>) => { updateSettings(change); applyEditorSettings(); };
  const own = (Object.keys(DEFAULT_SETTINGS) as (keyof CodeSettings)[]).filter((key) => key !== "theme" && !sameValue(settings[key], DEFAULT_SETTINGS[key]));
  // The name is put in force when the field is left, not at every letter of it.
  const [font, setFont] = useState(settings.font);
  useEffect(() => { setFont(settings.font); }, [settings.font]);
  /** The button that puts one setting back, there once it was changed. */
  const back = (key: keyof CodeSettings, title: string) => (own.includes(key) ? <IconButton icon="undo" className="quiet small set-reset" label={`Put ${title} back to the default`} onClick={() => set({ [key]: DEFAULT_SETTINGS[key] })} /> : null);
  const switches = (list: Switch[]) => list.map(({ key, title, text }) => <Row key={key} title={title} text={text}>{back(key, title)}<Toggle checked={settings[key]} onChange={(value) => set({ [key]: value })} label={title} /></Row>);
  return (
    <Section id="editor" title="Editor" text="How the editor on the Code page and its terminals look and behave. These take effect at once, in every open file; there is nothing to save."
      actions={own.length ? <button className="small set-reset-all" onClick={() => set(Object.fromEntries(own.map((key) => [key, DEFAULT_SETTINGS[key]])))}><Icon name="undo" size={14} />Reset section</button> : null}>
      <h3 className="set-sub">Text</h3>
      <div className="code-sample" aria-hidden="true" style={{ fontFamily: codeFont(settings), fontSize: settings.fontSize, lineHeight: settings.lineHeight, fontVariantLigatures: settings.ligatures ? "normal" : "none" }}>
        {SAMPLE.map((line, index) => <div key={index}>{settings.lineNumbers ? <span className="n">{index + 1}</span> : null}{line.map(([text, kind], at) => <span key={at} className={kind ? `hl-${kind}` : undefined}>{text}</span>)}</div>)}
      </div>
      <div className="table-box">
        <Row title="Font" text="Any font installed on this computer. Empty uses the app's own.">{back("font", "the font")}
          <input aria-label="Font" className="font-field" list="code-fonts" placeholder="Cascadia Code" spellCheck={false} value={font} onChange={(event) => { setFont(event.target.value); if (FONTS.includes(event.target.value)) set({ font: event.target.value }); }} onBlur={() => set({ font: font.trim().slice(0, 60) })} onKeyDown={(event) => { if (event.key === "Enter") set({ font: font.trim().slice(0, 60) }); }} />
          <datalist id="code-fonts">{FONTS.map((name) => <option key={name} value={name} />)}</datalist></Row>
        <Row title="Font size" text="Of the text in the editor.">{back("fontSize", "the font size")}<NumberField label="Font size" value={settings.fontSize} min={9} max={28} unit="px" onChange={(fontSize) => set({ fontSize })} /></Row>
        <Row title="Line height" text="How far apart the lines stand.">{back("lineHeight", "the line height")}<Segmented label="Line height" value={settings.lineHeight} items={[{ value: 1.35, label: "Tight" }, { value: 1.55, label: "Normal" }, { value: 1.8, label: "Loose" }]} onChange={(lineHeight) => set({ lineHeight })} /></Row>
        <Row title="Ligatures" text="Signs such as => are drawn as one, in a font that can.">{back("ligatures", "ligatures")}<Toggle checked={settings.ligatures} onChange={(ligatures) => set({ ligatures })} label="Ligatures" /></Row>
        <Row title="Blinking cursor" text="In the editor and in terminals.">{back("cursorBlink", "the cursor")}<Toggle checked={settings.cursorBlink} onChange={(cursorBlink) => set({ cursorBlink })} label="Blinking cursor" /></Row>
      </div>
      <h3 className="set-sub">Typing and saving</h3>
      <div className="table-box">
        <Row title="Indentation" text="For a file that does not show its own. The language's habit is two spaces for web languages and four for most others.">{back("tabSize", "indentation")}<Segmented label="Indentation" value={settings.tabSize} items={[{ value: 0, label: "By language" }, { value: 2, label: "2" }, { value: 4, label: "4" }, { value: 8, label: "8" }]} onChange={(tabSize) => set({ tabSize })} /></Row>
        {switches(TYPING)}
      </div>
      <h3 className="set-sub">What is shown</h3>
      <div className="table-box">{switches(SHOWN)}</div>
      <h3 className="set-sub">Terminals</h3>
      <div className="table-box">
        <Row title="Text size in terminals" text="With 0, the terminals of the Code page follow the editor.">{back("terminalFontSize", "the terminals' text size")}<NumberField label="Text size in terminals" value={settings.terminalFontSize} min={0} max={28} unit="px" zero="As the editor" onChange={(size) => set({ terminalFontSize: size > 0 && size < 9 ? (size > settings.terminalFontSize ? 9 : 0) : size })} /></Row>
        <Row title="Lines to scroll back" text="More take more memory.">{back("terminalScrollback", "scrollback")}<NumberField label="Lines to scroll back" value={settings.terminalScrollback} min={1000} max={100000} step={1000} onChange={(terminalScrollback) => set({ terminalScrollback })} /></Row>
        <Row title="Cursor in terminals" text="A program in the terminal can still ask for another.">{back("terminalCursor", "the terminals' cursor")}<Segmented label="Cursor in terminals" value={settings.terminalCursor} items={[{ value: "block", label: "Block" }, { value: "bar", label: "Bar" }, { value: "underline", label: "Underline" }]} onChange={(terminalCursor) => set({ terminalCursor })} /></Row>
      </div>
    </Section>
  );
}
