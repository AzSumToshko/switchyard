// Settings, Backup and history: the last changes with who made them and a way back, every setting
// that differs from a new installation's, and the settings as a file to keep or to bring to another
// computer. The file holds no token, no address and no folder.
import { useRef, type ReactNode } from "react";
import { AgentMark, IconButton, ListState } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, copyText, openDialog, toast } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo, formatClock } from "../../lib/format";
import { cleanPrefs, prefs, setPrefs } from "../../lib/prefs";
import { sameValue, showValue } from "../../lib/settings";
import type { SettingsEntry, SettingValue, SettingView } from "../../lib/types";
import { code, updateSettings, type CodeSettings } from "../code/state";
import { applyEditorSettings } from "../code/buffers";
import { settingIn, useSettings } from "./draft";
import { Section } from "./fields";
import { openSettings } from "./place";
import { sectionOf } from "./sections";

// ---------------- what differs from the defaults ----------------

export function useChanged(): (SettingView & { changed: boolean })[] {
  const context = useSettings();
  return (context.catalogue?.settings ?? []).map((one) => settingIn(context, one.key)).filter((one): one is SettingView & { changed: boolean } => Boolean(one?.changed));
}

function ChangedList() {
  const { catalogue, reset, draft } = useSettings();
  const changed = useChanged();
  if (!catalogue) return null;
  if (!changed.length) return <p className="note">Every setting is as on a new installation.</p>;
  return (
    <div className="table-box">
      {catalogue.groups.filter((group) => changed.some((one) => one.group === group.id)).map((group) => (
        <div key={group.id} className="changed-group">
          <div className="changed-head label">{group.title}</div>
          {changed.filter((one) => one.group === group.id).map((one) => (
            <div key={one.key} className="set-row-line changed-row">
              {one.agent ? <AgentMark id={one.agent} size={14} /> : null}
              <button className="link-button truncate" onClick={() => openSettings(sectionOf(one))}>{one.agent && !one.key.endsWith(".enabled") ? `${draft.config.agents[one.agent]?.label ?? one.agent}: ${one.title.toLowerCase()}` : one.title}</button>
              <span className="changed-value truncate">{one.type === "text" ? "Set" : showValue(one, one.value)}</span>
              <span className="faint changed-default truncate">{`Default: ${showValue(one, one.default)}`}</span>
              <IconButton icon="undo" className="quiet small" label={`Put ${one.title} back to the default`} onClick={() => reset([one.key])} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

// ---------------- the last changes ----------------

function HistoryRow({ entry, first }: { entry: SettingsEntry; first: boolean }) {
  const { reload } = useSettings();
  const back = () => confirmAction(first ? "Take this change back?" : "Go back to before this change?", first ? "The settings become what they were before it." : "This change and every later one are taken back. That is itself a change, so it can be taken back too.", "Go back", async () => {
    if (await attempt(() => bridge.post("/settings/restore", { id: entry.id }), "The settings are as they were")) reload();
  });
  return (
    <li className="history-item">
      <span className="history-mark" aria-hidden="true"><Icon name={entry.by === "This computer" || entry.by.startsWith("Taken back") ? "screen" : "phone"} size={14} /></span>
      <div className="grow">
        <div className="history-head"><b>{entry.by}</b><span className="faint num" title={formatClock(entry.at)}>{formatAgo(entry.at)}</span></div>
        <ul>{entry.changes.slice(0, 6).map((line, index) => <li key={index} className="muted">{line}</li>)}{entry.changes.length > 6 ? <li className="faint">{`and ${entry.changes.length - 6} more`}</li> : null}</ul>
      </div>
      <button className="small" onClick={back}><Icon name="undo" size={14} />{first ? "Take back" : "Go back to before"}</button>
    </li>
  );
}

// ---------------- the settings as a file ----------------

interface SettingsFile { app: "switchyard-settings"; version: 1; settings: Record<string, SettingValue>; window?: unknown; editor?: Partial<CodeSettings> }

/** The settings of the file as changes to the ones here: those that are known, differ and are of the right sort. The daemon checks every value again. */
function changesIn(file: SettingsFile, settings: SettingView[]): { setting: SettingView; value: SettingValue }[] {
  return settings.filter((one) => one.type !== "text" && Object.hasOwn(file.settings, one.key)).map((setting) => ({ setting, value: file.settings[setting.key]! })).filter(({ setting, value }) => !sameValue(setting.value, value) && typeof value === typeof setting.value);
}

/** The editor's settings of the file: only names there are, each of the kind it is now. */
const editorIn = (file: SettingsFile): Partial<CodeSettings> => {
  const now = code.get().settings;
  return Object.fromEntries(Object.entries(file.editor ?? {}).filter(([key, value]) => Object.hasOwn(now, key) && (typeof value === typeof now[key as keyof CodeSettings] || (key === "theme" && (value === null || typeof value === "string"))))) as Partial<CodeSettings>;
};

function ImportDialog({ file, close, done }: { file: SettingsFile; close: () => void; done: () => void }) {
  const context = importContext.current!;
  const changes = changesIn(file, context);
  const look = (file.window && !sameValue(cleanPrefs(file.window), prefs.get())) || Object.entries(editorIn(file)).some(([key, value]) => !sameValue(code.get().settings[key as keyof CodeSettings], value));
  // A guarded setting loosens when it leaves its careful value, or, for a limit, when it grows or is taken away (0).
  const loosens = changes.filter(({ setting, value }) => typeof setting.phone === "object" && ("only" in setting.phone ? !sameValue(setting.phone.only, value) : value === 0 || (Number(setting.value) > 0 && Number(value) > Number(setting.value))));
  const run = async () => {
    if (changes.length && !(await attempt(() => bridge.post("/settings", { changes: changes.map(({ setting, value }) => ({ key: setting.key, value })) })))) return;
    if (file.window) setPrefs(cleanPrefs(file.window));
    updateSettings(editorIn(file));
    applyEditorSettings();
    close();
    toast("The settings of the file are in use");
    done();
  };
  let body: ReactNode;
  if (!changes.length && !look) body = <p className="muted">Everything in this file is already set like this.</p>;
  else body = (
    <>
      <p className="muted">{changes.length ? `${changes.length} ${changes.length === 1 ? "setting changes" : "settings change"}${look ? ", and how this window and the editor look" : ""}.` : "Only how this window and the editor look changes."}</p>
      {loosens.length ? <p className="error-text">{`Gives more freedom than now: ${loosens.map(({ setting }) => setting.title).join(", ")}. Go on only if you know where this file is from.`}</p> : null}
      <div className="import-list">{changes.map(({ setting, value }) => <div key={setting.key} className="set-row-line changed-row"><span className="truncate grow">{setting.title}</span><span className="faint truncate">{showValue(setting, setting.value)}</span><Icon name="arrowRight" size={12} /><b className="truncate">{showValue(setting, value)}</b></div>)}</div>
    </>
  );
  return (
    <>
      <div className="dialog-head"><h1 className="grow" id="dialog-title">Bring in settings</h1><IconButton icon="x" label="Close (Esc)" onClick={close} /></div>
      <div className="dialog-body">{body}</div>
      <div className="dialog-foot"><span className="grow" /><button onClick={close}>Cancel</button><button className="primary" disabled={!changes.length && !look} onClick={() => void run()}>Use these settings</button></div>
    </>
  );
}
/** The settings the dialog compares with: it is drawn outside the page, where the page's context does not reach. */
const importContext: { current: SettingView[] | null } = { current: null };

export function BackupSection() {
  const { catalogue, history, reload, loaded } = useSettings();
  const pick = useRef<HTMLInputElement>(null);
  const changed = useChanged();
  const fileText = (): string => {
    const settings = Object.fromEntries((catalogue?.settings ?? []).filter((one) => one.type !== "text").map((one) => [one.key, one.value]));
    return JSON.stringify({ app: "switchyard-settings", version: 1, settings, window: prefs.get(), editor: code.get().settings } satisfies SettingsFile, null, 2);
  };
  const save = () => {
    const url = URL.createObjectURL(new Blob([fileText()], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `switchyard-settings-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  const read = async (picked: File | undefined) => {
    if (!picked || !catalogue) return;
    if (picked.size > 200_000) return toast("That file is too large to be settings.", "error");
    let file: SettingsFile;
    try { file = JSON.parse(await picked.text()) as SettingsFile; } catch { return toast("That file is not settings of Switchyard.", "error"); }
    if (file?.app !== "switchyard-settings" || !file.settings || typeof file.settings !== "object") return toast("That file is not settings of Switchyard.", "error");
    importContext.current = catalogue.settings;
    openDialog((close) => <ImportDialog file={file} close={close} done={reload} />, "medium");
  };
  return (
    <Section id="backup" title="Backup and history" text="Every change to the settings can be taken back, and the settings can go to another computer as a file.">
      <h3 className="set-sub">As a file</h3>
      <div className="table-box">
        <div className="set-row"><div className="text"><h2>Save these settings</h2><p>Everything that is set here, with the look of this window and the editor. Tokens, addresses, folders and your own models stay out of it.</p></div>
          <div className="row"><button disabled={!catalogue} onClick={() => void copyText(fileText(), "Settings copied")}><Icon name="copy" size={14} />Copy</button><button disabled={!catalogue} onClick={save}><Icon name="download" size={14} />Save a file</button></div></div>
        <div className="set-row"><div className="text"><h2>Bring in settings</h2><p>Shows what would change before anything does.</p></div>
          <input ref={pick} type="file" accept=".json,application/json" hidden onChange={(event) => { void read(event.target.files?.[0]); event.target.value = ""; }} />
          <button disabled={!catalogue} onClick={() => pick.current?.click()}><Icon name="open" size={14} />Choose a file</button></div>
      </div>
      <h3 className="set-sub">{`Changed from the default${changed.length ? ` (${changed.length})` : ""}`}</h3>
      <ChangedList />
      <h3 className="set-sub">Last changes</h3>
      {history?.length ? <div className="table-box"><ol className="history-list">{history.map((entry, index) => <HistoryRow key={entry.id} entry={entry} first={index === 0} />)}</ol></div>
        : <ListState kind="empty" title="No changes yet" text={loaded.config ? "The last 30 changes are listed here, from this window and from your phone." : undefined} />}
    </Section>
  );
}
