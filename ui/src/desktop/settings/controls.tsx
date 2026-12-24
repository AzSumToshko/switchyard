// The controls of a setting that the daemon describes (src/settings.ts): a switch, a number with
// steps, a choice, a time or a list of words, each with its name, what it does, and a way back to
// the default once it was changed. They edit the page's working copy; Save changes sends it.
import { useEffect, useState, type ReactNode } from "react";
import { IconButton, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { putAt, showValue } from "../../lib/settings";
import type { SettingValue, SettingView } from "../../lib/types";
import { settingIn, useSettings } from "./draft";
import { TagInput } from "./fields";

/** A few choices side by side, the chosen one filled. For two to four short ones; more go in a select. */
export function Segmented<T extends string | number>({ value, items, onChange, label, disabled }: { value: T; items: { value: T; label: string }[]; onChange: (value: T) => void; label: string; disabled?: boolean }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {items.map((item) => <button key={item.value} type="button" className={item.value === value ? "on" : ""} aria-pressed={item.value === value} disabled={disabled} onClick={() => onChange(item.value)}>{item.label}</button>)}
    </div>
  );
}

/**
 * A number with a button for less and one for more. Only a number inside the limits is passed on,
 * so the field can be typed in; leaving it shows the value in use.
 */
export function NumberField({ value, min = 0, max = Number.MAX_SAFE_INTEGER, step = 1, unit, zero, label, disabled, onChange }: { value: number; min?: number; max?: number; step?: number; unit?: string; zero?: string; label: string; disabled?: boolean; onChange: (value: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const typed = Number(text);
  const fits = text.trim() !== "" && Number.isInteger(typed) && typed >= min && typed <= max;
  const move = (by: number) => {
    // From a value between two steps, the first press goes to the next step and not past it.
    const next = by > 0 ? Math.floor(value / step) * step + step : Math.ceil(value / step) * step - step;
    onChange(Math.min(max, Math.max(min, next)));
  };
  return (
    <div className="number-field">
      {!fits ? <span className="error-text" role="alert">{`${min} to ${max}`}</span> : value === 0 && zero ? <span className="help">{zero}</span> : null}
      <div className="stepper" aria-disabled={disabled}>
        <button type="button" aria-label={`Less: ${label}`} disabled={disabled || value <= min} onClick={() => move(-1)}><Icon name="minus" size={14} /></button>
        <input inputMode="numeric" aria-label={label} aria-invalid={!fits} disabled={disabled} value={text}
          onChange={(event) => { setText(event.target.value); const next = Number(event.target.value); if (event.target.value.trim() !== "" && Number.isInteger(next) && next >= min && next <= max) onChange(next); }}
          onBlur={() => setText(String(value))}
          onKeyDown={(event) => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); move(event.key === "ArrowUp" ? 1 : -1); } }} />
        {unit ? <span className="unit">{unit}</span> : null}
        <button type="button" aria-label={`More: ${label}`} disabled={disabled || value >= max} onClick={() => move(1)}><Icon name="plus" size={14} /></button>
      </div>
    </div>
  );
}

/** Whether a choice is short enough to be shown side by side. */
const sideBySide = (setting: SettingView) => (setting.choices?.length ?? 0) <= 4 && (setting.choices ?? []).reduce((sum, choice) => sum + choice.label.length, 0) <= 42;

export function SettingControl({ setting, onChange, disabled }: { setting: SettingView; onChange: (value: SettingValue) => void; disabled?: boolean }) {
  const { value, title } = setting;
  switch (setting.type) {
    case "switch": return <Toggle checked={value === true} disabled={disabled} label={title} onChange={onChange} />;
    case "number": return <NumberField value={Number(value)} min={setting.min} max={setting.max} step={setting.step} unit={setting.unit} zero={setting.zero} label={title} disabled={disabled} onChange={onChange} />;
    case "time": return <input type="time" className="time-field" aria-label={title} disabled={disabled} value={String(value)} onChange={(event) => onChange(event.target.value)} />;
    case "words": return <TagInput values={Array.isArray(value) ? value : []} onChange={onChange} placeholder="Add a kind of work" label={title} />;
    case "text": return <input aria-label={title} disabled={disabled} spellCheck={false} value={String(value)} onChange={(event) => onChange(event.target.value)} />;
    case "choice":
      if (sideBySide(setting)) return <Segmented value={String(value)} items={setting.choices ?? []} label={title} disabled={disabled} onChange={onChange} />;
      return (
        <select aria-label={title} disabled={disabled} value={String(value)} onChange={(event) => onChange(event.target.value)}>
          {(setting.choices ?? []).map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
          {setting.choices?.some((choice) => choice.value === value) ? null : <option value={String(value)}>{value ? `${value} (no longer offered)` : "Not set"}</option>}
        </select>
      );
  }
}

/** Reads and changes one setting of the working copy by name. Null when the service does not know it. */
export function useSetting(key: string): { setting: SettingView & { changed: boolean }; set: (value: SettingValue) => void } | null {
  const context = useSettings();
  const setting = settingIn(context, key);
  return setting ? { setting, set: (value) => context.edit((d) => putAt(d.config, key, value)) } : null;
}

/** A setting as a row: its name, what it does, its control, and once it was changed a button that puts it back. `off` greys it out and says why. */
export function SettingRow({ k, title, text, off, children }: { k: string; title?: string; text?: ReactNode; off?: string | false; children?: ReactNode }) {
  const found = useSetting(k);
  if (!found) return null;
  const { setting, set } = found;
  const wide = setting.type === "words" || setting.type === "text";
  return (
    <div className={`set-row${wide ? " is-wide" : ""}${off ? " is-off" : ""}`} data-setting={k}>
      <div className="text"><h2>{title ?? setting.title}</h2><p>{off || (text ?? setting.text)}</p>{children}</div>
      <div className="set-control">
        {setting.changed ? <IconButton icon="undo" className="quiet small set-reset" label={`Put back to the default: ${showValue(setting, setting.default)}`} onClick={() => set(setting.default)} /> : null}
        <SettingControl setting={{ ...setting, title: title ?? setting.title }} onChange={set} disabled={Boolean(off)} />
      </div>
    </div>
  );
}

/** Said in place of a section's rows when the service that is running does not have these settings yet. */
export function NeedsNewer() {
  const { catalogue } = useSettings();
  return catalogue ? null : <p className="note">The background service that is running is older than this window and does not have these settings yet. Restart it under Maintenance.</p>;
}
