// Whether something is worth a notification right now, on this computer or on the phone, and what
// it may say: the rules of Settings > Notifications. The daemon applies them before it tells the
// phone, and sends the desktop app the answer for this moment with its state, so the app has no
// rules of its own.
import { NOTIFY_TOPICS, readNotifications, type Config, type NotifyTopic } from "./config";
import type { Alert } from "./alerts";
import type { PhoneEvent } from "./remote";

export type Channel = "desktop" | "phone";
/** Where a notification for the phone travels: to the app over the tailnet, or through an ntfy server. */
export type PhoneRoute = "app" | "ntfy";

/** Which setting an alert falls under. None for what is always shown (a reply the user asked for by voice). */
export function topicOfAlert(kind: Alert["kind"]): NotifyTopic | null {
  switch (kind) {
    case "outside": case "report": return "outside";
    case "collision": return "conflicts";
    case "forecast": return "limits";
    case "stuck": return "stuck";
    case "update": return "updates";
    case "agent": return "approval";
    default: return null;
  }
}

/** Which setting an event for the phone falls under. A test is always sent: it is how the settings are tried. */
export function topicOfEvent(event: Pick<PhoneEvent, "kind" | "alert" | "taskId">): NotifyTopic | null {
  switch (event.kind) {
    case "approval": return "approval";
    // The report of a session started elsewhere arrives as "finished"; its id tells it apart.
    case "finished": return event.taskId?.startsWith("out-") ? "outside" : "finished";
    case "failed": return "failed";
    case "loop": case "plan": return "plans";
    case "app": return "updates";
    case "alert": return event.alert ? topicOfAlert(event.alert) : null;
    default: return null;
  }
}

/** Whether `now` lies between the two times of the day; the time may pass midnight. */
export function inQuietHours(from: string, to: string, now = new Date()): boolean {
  if (!from || !to || from === to) return false;
  const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
  const at = now.getHours() * 60 + now.getMinutes(), start = minutes(from), end = minutes(to);
  return start < end ? at >= start && at < end : at >= start || at < end;
}

/** Whether a notification about this is shown there, now. */
export function mayNotify(config: Config, topic: NotifyTopic | null, channel: Channel, now = new Date()): boolean {
  if (!topic) return true;
  const rules = readNotifications(config.notifications);
  if (!rules[channel]) return false;
  const place = rules.topics[topic];
  if (place !== "both" && place !== channel) return false;
  if (inQuietHours(rules.quiet_from, rules.quiet_to, now) && !(topic === "approval" && rules.quiet_urgent)) return false;
  return true;
}

/** Whether what a notification says is left out there. ntfy counts as the phone, and is told less unless details are shown everywhere. */
export const hidesDetails = (config: Config, channel: Channel | "ntfy"): boolean => {
  const hide = readNotifications(config.notifications).hide_details;
  return hide === "all" || (hide === "phone" && channel !== "desktop") || (hide === "ntfy" && channel === "ntfy");
};

const PLAIN: Record<NotifyTopic, string> = {
  approval: "An agent needs your approval", finished: "A task finished", failed: "A task failed", plans: "A plan or a review loop needs a look", limits: "A usage limit is running out",
  stuck: "A task may be stuck", conflicts: "Two agents are in the same file", outside: "News from an agent started elsewhere", updates: "An update is ready",
};

/**
 * The event as the phone may show it. Without details it says only what kind of thing happened,
 * and an approval loses its buttons: nobody should allow what they cannot read.
 */
export function phoneWords<E extends Omit<PhoneEvent, "seq" | "at">>(config: Config, event: E, route: PhoneRoute = "app"): E {
  const topic = topicOfEvent(event);
  if (!topic || !hidesDetails(config, route === "ntfy" ? "ntfy" : "phone")) return event;
  // An approval without its words goes as a plain notice of the same topic: the Android app draws
  // Allow and Deny for an approval and takes the notification back when its request id is not one
  // it waits for, so a hidden approval used to vanish at once, or fail when tapped.
  const plain = event.kind === "approval" ? { kind: "alert" as const, alert: "agent" as const } : {};
  return { ...event, ...plain, title: PLAIN[topic], body: "Open Switchyard to see it.", task: undefined, askId: undefined, request: undefined, command: undefined, whole: undefined };
}

/** What the desktop app needs to know to show its own notifications: the answer per topic for this moment. */
export function desktopRules(config: Config, now = new Date()): { topics: Record<NotifyTopic, boolean>; hide: boolean; warn: number; alarm: number } {
  const rules = readNotifications(config.notifications);
  return {
    topics: Object.fromEntries(NOTIFY_TOPICS.map((topic) => [topic, mayNotify(config, topic, "desktop", now)])) as Record<NotifyTopic, boolean>,
    hide: hidesDetails(config, "desktop"), warn: rules.warn_percent / 100, alarm: rules.alarm_percent / 100,
  };
}
