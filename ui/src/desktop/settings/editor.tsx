// Settings, Editor: how the Code page's editor looks and behaves. These are the editor's own
// settings (ui/src/desktop/code/state.ts), the ones its commands switch, kept on this device and
// not in the config: each takes effect at once, in every open file, and there is nothing to save.
import { Toggle } from "../../components/basics";
import { applyEditorSettings } from "../code/buffers";
import { code, updateSettings, useCode, type CodeSettings } from "../code/state";
import { THEMES, themeByName } from "../code/theme";
import { Row, Section } from "./fields";

/** The sizes the "larger text" and "smaller text" commands stay between. */
const MIN_SIZE = 9;
const MAX_SIZE = 28;

/** The settings that are on or off, in the order they are shown. `open` says whether open editors are to be set again. */
const SWITCHES: { key: "wrap" | "autosave" | "formatOnSave" | "inlayHints" | "stickyScroll" | "indentGuides" | "minimap" | "showIgnored"; title: string; text: string; open?: boolean }[] = [
  { key: "wrap", title: "Wrap long lines", text: "A line wider than the editor goes on in the next row instead of running off to the side.", open: true },
  { key: "autosave", title: "Save automatically", text: "A changed file is saved a moment after you stop typing." },
  { key: "formatOnSave", title: "Format on save", text: "The language server tidies a file when you save it. Files saved automatically are left as typed." },
  { key: "inlayHints", title: "Inlay hints", text: "The names of parameters and the types the language server worked out, written small between the code.", open: true },
  { key: "stickyScroll", title: "Sticky scroll", text: "The lines that open the class and the function you are in stay at the top while you scroll. A click on one goes to it.", open: true },
  { key: "indentGuides", title: "Indent guides", text: "A thin line at each level of indentation, stronger for the block the cursor is in.", open: true },
  { key: "minimap", title: "Minimap", text: "An overview of the whole file at the right edge, with changed lines and problems marked. Click or drag in it to scroll. It hides when the editor is narrower than 600 pixels.", open: true },
  { key: "showIgnored", title: "Show ignored files", text: "Files git ignores are listed in the file tree, dimmed. Turned off, they are left out." },
];

export function EditorSection() {
  const settings = useCode((s) => s.settings);
  const set = (change: Partial<CodeSettings>, open?: boolean) => { updateSettings(change); if (open) applyEditorSettings(); };
  return (
    <Section id="editor" title="Editor" text="How the editor on the Code page looks and behaves. These take effect at once, in every open file; there is nothing to save.">
      <div className="table-box">
        {/* The window takes the theme on by itself when the setting changes (App.tsx). */}
        <Row title="Theme" text="Colours the whole window, not only the editor. Follow the system goes between One Dark and One Light as Windows does.">
          <select aria-label="Theme" value={settings.theme && themeByName(settings.theme) ? settings.theme : ""} onChange={(event) => set({ theme: event.target.value || null })}>
            <option value="">Follow the system</option>
            {THEMES.map((theme) => <option key={theme.name} value={theme.name}>{theme.name}</option>)}
          </select></Row>
        {/* Only a size the editor takes is passed on, so the field can be typed in; leaving it shows the size in use. */}
        <Row title="Font size" text={`The size of the text in the editor and its terminals, in pixels, from ${MIN_SIZE} to ${MAX_SIZE}.`}>
          <input type="number" aria-label="Font size" min={MIN_SIZE} max={MAX_SIZE} defaultValue={settings.fontSize}
            onChange={(event) => { const value = Math.round(Number(event.target.value)); if (value >= MIN_SIZE && value <= MAX_SIZE) set({ fontSize: value }); }}
            onBlur={(event) => { event.target.value = String(code.get().settings.fontSize); }} /></Row>
        {SWITCHES.map(({ key, title, text, open }) => (
          <Row key={key} title={title} text={text}>
            <Toggle checked={settings[key]} onChange={(value) => set({ [key]: value }, open)} label={title} /></Row>
        ))}
      </div>
    </Section>
  );
}
