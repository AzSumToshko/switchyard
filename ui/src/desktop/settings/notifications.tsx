// Settings, Notifications: what you are told about, on the computer, on the phone or on both, the
// hours in which nothing is shown, how much a notification gives away, and at which mark a filling
// limit is worth a word. The rules themselves are in src/notify-rules.ts.
import { Icon } from "../../components/icons";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { useNow } from "../../lib/store";
import { putAt } from "../../lib/settings";
import { settingIn, useSettings } from "./draft";
import { NeedsNewer, SettingRow, useSetting } from "./controls";
import { Section } from "./fields";
import { openSettings } from "./place";

const TOPICS = ["approval", "finished", "failed", "plans", "limits", "stuck", "conflicts", "outside", "updates"].map((id) => `notifications.topics.${id}`);
export const NOTIFICATION_KEYS = ["notifications.desktop", "notifications.phone", ...TOPICS, "notifications.quiet_from", "notifications.quiet_to", "notifications.quiet_urgent", "notifications.hide_details", "notifications.warn_percent", "notifications.alarm_percent"];

type Place = "desktop" | "phone";
const has = (value: unknown, place: Place) => value === "both" || value === place;
/** The value of a topic once one of its two places was switched. */
const placed = (value: unknown, place: Place, on: boolean) => {
  const desktop = place === "desktop" ? on : has(value, "desktop"), phone = place === "phone" ? on : has(value, "phone");
  return desktop && phone ? "both" : desktop ? "desktop" : phone ? "phone" : "off";
};

function Matrix() {
  const context = useSettings();
  const { edit } = context;
  const desktop = useSetting("notifications.desktop"), phone = useSetting("notifications.phone");
  const topics = TOPICS.map((key) => settingIn(context, key)).filter((one) => one !== null);
  if (!desktop || !phone || !topics.length) return null;
  const mains = { desktop, phone };
  const head = (place: Place, title: string, icon: "screen" | "phone") => (
    <th scope="col"><label className="notify-head"><Icon name={icon} size={14} /><span>{title}</span>
      <span className="switch"><input type="checkbox" role="switch" aria-label={`Notifications on the ${title.toLowerCase()}`} checked={mains[place].setting.value === true} onChange={(event) => mains[place].set(event.target.checked)} /><i /></span></label></th>
  );
  const box = (key: string, title: string, value: unknown, place: Place) => {
    const off = mains[place].setting.value !== true;
    return (
      <td className={off ? "is-off" : undefined}>
        <label className="tick" title={off ? `Notifications on the ${place === "desktop" ? "computer" : "phone"} are off` : undefined}>
          <input type="checkbox" disabled={off} aria-label={`${title}, on the ${place === "desktop" ? "computer" : "phone"}`} checked={has(value, place)} onChange={(event) => { const next = placed(value, place, event.target.checked); edit((d) => putAt(d.config, key, next)); }} />
          <i><Icon name="check" size={12} /></i>
        </label>
      </td>
    );
  };
  return (
    <div className="table-box">
      <table className="notify-matrix">
        <thead><tr><th scope="col"><span className="label">Tell me when</span></th>{head("desktop", "Computer", "screen")}{head("phone", "Phone", "phone")}</tr></thead>
        <tbody>
          {topics.map((topic) => (
            <tr key={topic.key} className="set-row-line" data-setting={topic.key}>
              <th scope="row"><h2>{topic.title}</h2><p>{topic.text}</p></th>
              {box(topic.key, topic.title, topic.value, "desktop")}{box(topic.key, topic.title, topic.value, "phone")}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const minutes = (time: string): number | null => (/^\d\d:\d\d$/.test(time) ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) : null);

/** A day from midnight to midnight with the quiet hours filled in and a line at the time it is. */
function DayBar({ from, to }: { from: number | null; to: number | null }) {
  const now = new Date(useNow(60_000));
  const at = (now.getHours() * 60 + now.getMinutes()) / 14.4;
  const parts: [number, number][] = from === null || to === null || from === to ? [] : from < to ? [[from, to]] : [[0, to], [from, 1440]];
  return (
    <div className="quiet-day" aria-hidden="true">
      <div className="day-track">{parts.map(([start, end]) => <i key={start} style={{ left: `${start / 14.4}%`, width: `${(end - start) / 14.4}%` }} />)}<b style={{ left: `${at}%` }} /></div>
      <div className="day-hours num"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
    </div>
  );
}

function QuietHours() {
  const from = useSetting("notifications.quiet_from"), to = useSetting("notifications.quiet_to");
  if (!from || !to) return null;
  const start = String(from.setting.value), end = String(to.setting.value);
  const on = Boolean(start && end);
  return (
    <div className="set-row is-block" data-setting="notifications.quiet_from">
      <div className="text"><h2>Quiet hours</h2><p>Nothing is shown between these two times. What happened is in the app when you come back.</p></div>
      <div className="quiet-times">
        {on ? (
          <>
            <input type="time" className="time-field" aria-label="Quiet from" value={start} onChange={(event) => { if (event.target.value) from.set(event.target.value); }} /><span className="muted">until</span>
            <input type="time" className="time-field" aria-label="Quiet until" value={end} onChange={(event) => { if (event.target.value) to.set(event.target.value); }} />
          </>
        ) : null}
        <button className="small" onClick={() => { from.set(on ? "" : "22:00"); to.set(on ? "" : "07:00"); }}>{on ? "Turn off" : "Set quiet hours"}</button>
      </div>
      {on ? <DayBar from={minutes(start)} to={minutes(end)} /> : null}
    </div>
  );
}

/** What a notification looks like with the present choice, on each side. */
function Preview() {
  const hide = String(useSetting("notifications.hide_details")?.setting.value ?? "ntfy");
  const ntfy = Boolean(useSettings().loaded.config.notify_url);
  const card = (where: string, hidden: boolean, icon: "screen" | "phone") => (
    <figure className="notify-card">
      <figcaption className="help"><Icon name={icon} size={12} />{where}</figcaption>
      <b>{hidden ? "A task finished" : "Finished: Fix the login redirect"}</b>
      <span className="muted">{hidden ? "Open Switchyard to see it." : "3 files changed, tests pass."}</span>
    </figure>
  );
  return (
    <div className="notify-cards" aria-label="What a notification shows">
      {card("On the computer", hide === "all", "screen")}
      {card("In the phone app", hide === "phone" || hide === "all", "phone")}
      {ntfy ? card("Through ntfy", hide !== "show", "phone") : null}
    </div>
  );
}

/** The two marks on a bar like the ones usage is shown with. */
function MarksBar() {
  const warn = Number(useSetting("notifications.warn_percent")?.setting.value ?? 80), alarm = Math.max(warn, Number(useSetting("notifications.alarm_percent")?.setting.value ?? 95));
  return <div className="marks-bar" aria-hidden="true"><i style={{ width: `${warn}%` }} /><i className="is-warn" style={{ width: `${alarm - warn}%` }} /><i className="is-bad" style={{ width: `${100 - alarm}%` }} /></div>;
}

export function NotificationsSection() {
  const { loaded } = useSettings();
  const ntfy = Boolean(loaded.config.notify_url);
  const quiet = Boolean(useSetting("notifications.quiet_from")?.setting.value && useSetting("notifications.quiet_to")?.setting.value);
  return (
    <Section id="notifications" title="Notifications" keys={NOTIFICATION_KEYS} text="What you are told about, where, and when not."
      actions={ntfy ? <button className="small" onClick={() => void attempt(() => bridge.post("/notify-test"), "Test sent to the phone")}>Send a test to the phone</button> : <button className="small" onClick={() => openSettings("phone")}>Set up the phone</button>}>
      <NeedsNewer />
      <Matrix />
      <h3 className="set-sub">When not to disturb</h3>
      <div className="table-box">
        <QuietHours />
        <SettingRow k="notifications.quiet_urgent" off={!quiet && "Used in the quiet hours."} />
      </div>
      <h3 className="set-sub">What others may see</h3>
      <div className="table-box">
        <SettingRow k="notifications.hide_details"><Preview /></SettingRow>
      </div>
      <h3 className="set-sub">Filling limits</h3>
      <div className="table-box">
        <SettingRow k="notifications.warn_percent"><MarksBar /></SettingRow>
        <SettingRow k="notifications.alarm_percent" />
      </div>
    </Section>
  );
}
