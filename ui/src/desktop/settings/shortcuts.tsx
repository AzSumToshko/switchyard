// Settings, Shortcuts: the keys of the window and its dialogs, and every command of the editor with
// its key. The editor's keys are Zed's, with the user's own keymap file over them; that file is
// where they are changed, so this page opens it.
import { useMemo, useState } from "react";
import { Icon } from "../../components/icons";
import { COMMANDS, keysFor, useKeymapVersion } from "../code/commands";
import { code } from "../code/state";
import { openUserFile } from "../code/workbench";
import { setView } from "../navigate";
import { Section } from "./fields";

const APP_KEYS: [string, string[][]][] = [
  ["New task", [["Ctrl", "N"]]],
  ["Start the task that is written", [["Ctrl", "Enter"]]],
  ["Search the settings", [["Ctrl", "F"]]],
  ["Save changed settings", [["Ctrl", "S"]]],
  ["Go through the sections of Settings", [["↑"], ["↓"]]],
  ["Close a dialog or a menu", [["Esc"]]],
];
const Keys = ({ text }: { text: string[] }) => <span className="keys">{text.map((key) => <kbd key={key}>{key}</kbd>)}</span>;

/** Opens a file of the user's own on the Code page, once that page has been drawn and has read its folders. */
function openOnCodePage(name: "keymap.json" | "snippets.json"): void {
  setView("code");
  const open = () => openUserFile(name, name === "keymap.json" ? { commands: true } : {});
  if (code.get().loaded) return open();
  const stop = code.subscribe(() => { if (code.get().loaded) { stop(); open(); } });
}

export function ShortcutsSection() {
  const version = useKeymapVersion();
  const [query, setQuery] = useState("");
  const all = useMemo(() => COMMANDS.map((command) => ({ id: command.id, title: command.title, keys: keysFor(command.id) })).sort((a, b) => Number(!a.keys) - Number(!b.keys)), [version]);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = all.filter((one) => words.every((word) => `${one.title} ${one.keys}`.toLowerCase().includes(word)));
  return (
    <Section id="shortcuts" title="Shortcuts" text="The editor answers to Zed's keys. Your own go in a keymap file, in Zed's format."
      actions={<div className="row"><button className="small" onClick={() => openOnCodePage("snippets.json")}><Icon name="braces" size={14} />Snippets</button><button className="small" onClick={() => openOnCodePage("keymap.json")}><Icon name="open" size={14} />Edit the keymap</button></div>}>
      <h3 className="set-sub">Everywhere</h3>
      <div className="table-box">
        {APP_KEYS.map(([title, keys]) => <div key={title} className="set-row compact"><div className="text"><h2>{title}</h2></div>{keys.map((one) => <Keys key={one.join("+")} text={one} />)}</div>)}
      </div>
      <h3 className="set-sub">On the Code page</h3>
      <div className="search set-filter"><Icon name="search" /><input type="search" aria-label="Filter the commands" placeholder="Filter by name or key" value={query} onChange={(event) => setQuery(event.target.value)} /></div>
      <div className="table-box key-list" tabIndex={0} role="region" aria-label="Commands of the editor">
        {found.map((one) => <div key={one.id} className="set-row-line key-row"><span className="grow truncate" title={one.id}>{one.title}</span>{one.keys ? one.keys.split(" ").map((stroke, index) => <Keys key={index} text={stroke.split("+")} />) : <span className="faint">No key</span>}</div>)}
        {found.length ? null : <p className="note key-none">No command has that in its name or key.</p>}
      </div>
    </Section>
  );
}
