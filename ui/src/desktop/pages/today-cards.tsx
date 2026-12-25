// The two cards at the top of the Today page: what changed against the day before, and what is
// waiting for the user's answer right now (permission requests and agents' questions), answered
// in place. The cards are components/kit's; this file says what goes in them.
import { useEffect, useState } from "react";
import { ChangeSummary, type Change } from "../../components/kit/ChangeSummary";
import { DecisionInbox, type Decision } from "../../components/kit/DecisionInbox";
import { attempt } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { agentName, formatTokens } from "../../lib/format";
import type { Ask } from "../code/agent";
import { navigate } from "../navigate";
import { useApp } from "../state";
import { inAnswerOrder } from "../../lib/answers";

/** What a day's digest is summed up by here (Digest in src/digest.ts). */
interface DayTotals {
  projects: { tasks: { status: string }[] }[];
  totals: { sessions: number; tasks: number; commits: number; tokens: number };
}

const failedIn = (day: DayTotals) => day.projects.reduce((sum, project) => sum + project.tasks.filter((task) => task.status === "failed").length, 0);

/** One figure against the day before. `worse` says which way is bad news, for the few figures where one is. */
function change(label: string, now: number, before: number | null, show: (n: number) => string = String, worse?: "up" | "down"): Change {
  if (before === null) return { label, text: show(now) };
  const direction = now > before ? "up" : now < before ? "down" : undefined;
  const text = direction ? `${show(now)}, ${direction} from ${show(before)}` : `${show(now)}, as the day before`;
  return { label, text, direction, tone: !direction || !worse ? undefined : direction === worse ? "bad" : "ok" };
}

export function ChangesCard({ day, before, isToday }: { day: DayTotals; before: DayTotals | null; isToday: boolean }) {
  const was = (read: (d: DayTotals) => number) => (before ? read(before) : null);
  return (
    <ChangeSummary title="What changed" period={before ? (isToday ? "Against yesterday" : "Against the day before") : undefined} changes={[
      change("Conversations", day.totals.sessions, was((d) => d.totals.sessions)),
      change("Tasks that ended", day.totals.tasks, was((d) => d.totals.tasks)),
      change("Tasks that failed", failedIn(day), was(failedIn), String, "up"),
      change("Commits", day.totals.commits, was((d) => d.totals.commits)),
      change("Tokens", day.totals.tokens, was((d) => d.totals.tokens), (n) => formatTokens(n) || "0"),
    ]} />
  );
}

const sent = (done: Promise<unknown>) => done.then(Boolean);

/** What waits for an answer now. Questions are looked for every few seconds while the page is open; permission requests come with the tasks. */
export function InboxCard() {
  const tasks = useApp((s) => s.tasks);
  const [asks, setAsks] = useState<Ask[]>([]);
  useEffect(() => {
    let live = true;
    const look = () => {
      if (document.hidden) return;
      bridge.get<{ asks?: Ask[] } | null>("/tools/view").then((view) => { if (live) setAsks((view?.asks ?? []).filter((ask) => ask.answer === undefined)); }).catch(() => {});
    };
    look();
    const timer = setInterval(look, 3000);
    return () => { live = false; clearInterval(timer); };
  }, []);

  const decisions: Decision[] = [
    ...tasks.flatMap((task): Decision[] => {
      const pending = task.pendingPermission;
      if (!pending) return [];
      return [{
        id: `permission:${pending.id}`, title: pending.title, detail: pending.detail, from: `${agentName(task.agent)} asks for permission · ${task.title}`,
        answers: [
          ...inAnswerOrder(pending.options).map((option) => ({
            label: option.name, look: option.kind === "allow_once" ? "primary" as const : option.kind.startsWith("allow") ? undefined : "danger" as const,
            send: () => sent(attempt(() => bridge.post(`/tasks/${task.id}/permission`, { optionId: option.optionId, askId: pending.id }))),
          })),
          { label: "Open the task", open: () => navigate(`task:${task.id}`) },
        ],
      }];
    }),
    ...asks.map((ask): Decision => ({
      id: `ask:${ask.id}`, title: ask.question, detail: ask.detail, from: `${ask.from} asks`,
      answers: [
        ...ask.options.map((option, index) => ({ label: option, look: index === 0 ? "primary" as const : undefined, send: () => sent(attempt(() => bridge.post("/tools/asks/answer", { id: ask.id, answer: option }), "Answer sent")) })),
        // An answer of one's own is typed where the question is shown in full.
        ...(ask.freeText || !ask.options.length ? [{ label: "Type an answer", open: () => (ask.taskId ? navigate(`task:${ask.taskId}`) : navigate("settings:tools")) }] : []),
      ],
    })),
  ];
  return <DecisionInbox decisions={decisions} />;
}
