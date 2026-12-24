import { Box, Text, render, renderToString, useApp, useInput, useWindowSize } from "ink";
import { useEffect, useRef, useState } from "react";
import { connect, type Client } from "./client";
import type { AgentInfo, Task, TaskSummary } from "./types";

const AGENT_COLORS: Record<string, string> = { claude: "#E08A5B", codex: "#4FC3F7", cursor: "#C792EA" };
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ACTIVE = new Set(["queued", "running", "needs_approval"]);

const agentColor = (id: string) => AGENT_COLORS[id] ?? "white";
const clip = (text: string, width: number) => (width <= 0 ? "" : text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`);

function elapsed(task: TaskSummary, now: number): string {
  const seconds = Math.max(0, Math.round(((task.endedAt ?? now) - (task.startedAt ?? task.createdAt)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}`;
  return `${Math.floor(seconds / 3600)}h${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}`;
}

function statusMark(status: string, frame: number): { icon: string; color: string } {
  switch (status) {
    case "running": return { icon: SPINNER[frame % SPINNER.length]!, color: "cyan" };
    case "queued": return { icon: "◌", color: "gray" };
    case "needs_approval": return { icon: "!", color: "yellow" };
    case "done": return { icon: "✓", color: "green" };
    case "failed": return { icon: "✗", color: "red" };
    default: return { icon: "⊘", color: "gray" };
  }
}

/** Orders tasks as a tree: newest top-level task first, sub-tasks under their manager's task. */
export function buildTree(tasks: TaskSummary[]): { task: TaskSummary; indent: number }[] {
  const ids = new Set(tasks.map((t) => t.id));
  const children = new Map<string, TaskSummary[]>();
  const roots: TaskSummary[] = [];
  for (const task of tasks) {
    if (task.parentId && ids.has(task.parentId)) children.set(task.parentId, [...(children.get(task.parentId) ?? []), task]);
    else roots.push(task);
  }
  const rows: { task: TaskSummary; indent: number }[] = [];
  const visit = (task: TaskSummary, indent: number) => {
    rows.push({ task, indent });
    for (const child of (children.get(task.id) ?? []).sort((a, b) => a.createdAt - b.createdAt)) visit(child, indent + 1);
  };
  for (const root of roots.sort((a, b) => b.createdAt - a.createdAt)) visit(root, 0);
  return rows;
}

interface Line {
  text: string;
  color?: string;
  dim?: boolean;
  bold?: boolean;
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    let rest = raw;
    if (!rest.length) out.push("");
    while (rest.length) {
      if (rest.length <= width) {
        out.push(rest);
        break;
      }
      const breakAt = rest.lastIndexOf(" ", width);
      const cut = breakAt > width * 0.5 ? breakAt : width;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
  }
  return out;
}

function activityLines(task: Task, width: number): Line[] {
  const lines: Line[] = [];
  for (const entry of task.log) {
    switch (entry.type) {
      case "user": {
        const wrapped = wrap(entry.text.trim(), width - 2);
        const shown = wrapped.slice(0, 6);
        if (lines.length) lines.push({ text: "" });
        shown.forEach((text, i) => lines.push({ text: `${i === 0 ? "▸" : " "} ${text}`, color: "white", bold: true }));
        if (wrapped.length > shown.length) lines.push({ text: `  … ${wrapped.length - shown.length} more lines`, dim: true });
        lines.push({ text: "" });
        break;
      }
      case "tool": {
        const mark = entry.status === "completed" ? "✓" : entry.status === "failed" ? "✗" : "…";
        lines.push({
          text: clip(`⚙ ${entry.text.replace(/\s+/g, " ")} ${mark}`, width),
          color: entry.status === "failed" ? "red" : "blue",
        });
        break;
      }
      case "thought": {
        const wrapped = wrap(entry.text.trim(), width - 2);
        wrapped.slice(-2).forEach((text) => lines.push({ text: `  ${text}`, dim: true }));
        break;
      }
      case "text":
        for (const text of wrap(entry.text.trim(), width)) lines.push({ text });
        break;
      case "info":
        lines.push({ text: clip(`· ${entry.text}`, width), dim: true });
        break;
      case "error":
        for (const text of wrap(`✗ ${entry.text}`, width)) lines.push({ text, color: "red" });
        break;
    }
  }
  return lines;
}

export interface DashboardProps {
  agents: AgentInfo[];
  tasks: TaskSummary[];
  detail?: Task;
  selectedId?: string;
  scroll: number;
  frame: number;
  now: number;
  columns: number;
  rows: number;
  offline?: string;
  notice?: string;
}

export function Dashboard(props: DashboardProps) {
  const { agents, tasks, detail, selectedId, frame, now, columns, rows } = props;
  const tree = buildTree(tasks);
  const leftWidth = Math.max(30, Math.min(56, Math.floor(columns * 0.4)));
  const rightWidth = columns - leftWidth;
  const bodyHeight = Math.max(6, rows - 4);
  const listHeight = bodyHeight - 2;

  const selectedIndex = Math.max(0, tree.findIndex((row) => row.task.id === selectedId));
  const listStart = Math.max(0, Math.min(selectedIndex - Math.floor(listHeight / 2), tree.length - listHeight));
  const visible = tree.slice(listStart, listStart + listHeight);
  const running = tasks.filter((t) => ACTIVE.has(t.status)).length;

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      <Box paddingX={1} justifyContent="space-between">
        <Box gap={3}>
          <Text bold color="#FFC857">SWITCHYARD</Text>
          {agents.filter((a) => a.enabled).map((a) => (
            <Text key={a.id}>
              <Text color={a.available ? agentColor(a.id) : "gray"}>{a.available ? "●" : "○"} {a.label}</Text>
              <Text dimColor> {a.available ? (a.running ? `${a.running} working` : "idle") : "not installed"}</Text>
            </Text>
          ))}
        </Box>
        <Text dimColor>{running} active · {tasks.length - running} finished</Text>
      </Box>

      <Box height={bodyHeight}>
        <Box flexDirection="column" width={leftWidth} borderStyle="round" borderColor="gray" paddingX={1}>
          {tree.length === 0 && <Text dimColor>No tasks yet. Ask an agent to delegate, or run: switchyard run "..."</Text>}
          {visible.map(({ task, indent }) => {
            const selected = task.id === selectedId;
            const mark = statusMark(task.status, frame);
            const time = elapsed(task, now);
            const prefix = indent ? `${"  ".repeat(indent - 1)}└ ` : "";
            const who = `${task.manager} → ${task.agent}`;
            const titleWidth = leftWidth - 4 - prefix.length - 2 - who.length - 2 - time.length - 1;
            return (
              <Box key={task.id} justifyContent="space-between">
                <Text inverse={selected} wrap="truncate">
                  <Text dimColor>{prefix}</Text>
                  <Text color={mark.color}>{mark.icon} </Text>
                  <Text color={agentColor(task.manager)}>{task.manager}</Text>
                  <Text dimColor> → </Text>
                  <Text color={agentColor(task.agent)} bold>{task.agent}</Text>
                  <Text>  {clip(task.title, titleWidth)}</Text>
                </Text>
                <Text dimColor> {time}</Text>
              </Box>
            );
          })}
        </Box>

        <Box flexDirection="column" width={rightWidth} borderStyle="round" borderColor={detail ? agentColor(detail.agent) : "gray"} paddingX={1}>
          {detail ? <Detail task={detail} width={rightWidth - 4} height={listHeight} scroll={props.scroll} frame={frame} now={now} /> : <Text dimColor>Select a task to see what the agent is doing.</Text>}
        </Box>
      </Box>

      <Box paddingX={1} justifyContent="space-between">
        {props.offline ? (
          <Text color="red">{props.offline}</Text>
        ) : detail?.status === "needs_approval" ? (
          <Text color="yellow" bold>{clip(`Approve "${detail.pendingPermission?.title}"?  a approve · d deny`, columns - 4)}</Text>
        ) : (
          <Text dimColor>↑↓ select · PgUp/PgDn scroll · c cancel · x clear finished · q quit</Text>
        )}
        <Text color="yellow">{props.notice ?? ""}</Text>
      </Box>
    </Box>
  );
}

function Detail({ task, width, height, scroll, frame, now }: { task: Task; width: number; height: number; scroll: number; frame: number; now: number }) {
  const mark = statusMark(task.status, frame);
  const usage = task.usage;
  const facts = [
    `${task.status.replace("_", " ")} ${elapsed(task, now)}`,
    `${task.toolCalls} tool calls`,
    usage?.used && usage.size ? `${Math.round(usage.used / 1000)}k/${Math.round(usage.size / 1000)}k context` : undefined,
    usage?.cost ? `$${usage.cost.toFixed(2)}` : undefined,
    task.turns > 1 ? `${task.turns} turns` : undefined,
  ].filter(Boolean).join(" · ");

  const plan = (task.plan ?? []).slice(0, 5);
  const files = task.filesChanged.slice(-3);
  const headerRows = 4 + plan.length + (files.length ? 1 : 0);
  const room = Math.max(1, height - headerRows);
  const lines = activityLines(task, width);
  const maxScroll = Math.max(0, lines.length - room);
  const offset = Math.min(scroll, maxScroll);
  const shown = lines.slice(Math.max(0, lines.length - room - offset), lines.length - offset);

  return (
    <>
      <Text bold wrap="truncate">{task.title}</Text>
      <Text wrap="truncate">
        <Text color={agentColor(task.manager)}>{task.manager}</Text>
        <Text dimColor> manages </Text>
        <Text color={agentColor(task.agent)} bold>{task.agent}</Text>
        <Text dimColor>  ·  {task.routeReason}{task.depth > 1 ? `  ·  depth ${task.depth}` : ""}</Text>
      </Text>
      <Text wrap="truncate"><Text color={mark.color}>{mark.icon} </Text>{facts}</Text>
      <Text dimColor wrap="truncate">{clip(task.cwd, width)}</Text>
      {plan.map((entry, i) => (
        <Text key={i} wrap="truncate" dimColor={entry.status === "completed"}>
          {entry.status === "completed" ? "☑" : entry.status === "in_progress" ? "◐" : "☐"} {entry.content}
        </Text>
      ))}
      {files.length > 0 && <Text color="green" wrap="truncate">± {files.map((f) => f.split(/[\\/]/).pop()).join(", ")}{task.filesChanged.length > 3 ? ` +${task.filesChanged.length - 3}` : ""}</Text>}
      {shown.map((line, i) => (
        <Text key={i} color={line.color} dimColor={line.dim} bold={line.bold} wrap="truncate">{line.text || " "}</Text>
      ))}
      {offset > 0 && <Text dimColor>↓ {offset} more lines</Text>}
    </>
  );
}

function App() {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const clientRef = useRef<Client | undefined>(undefined);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [detail, setDetail] = useState<Task | undefined>();
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [scroll, setScroll] = useState(0);
  const [frame, setFrame] = useState(0);
  const [offline, setOffline] = useState<string | undefined>("Connecting to the Switchyard daemon…");
  const [notice, setNotice] = useState<string | undefined>();
  const selectedRef = useRef<string | undefined>(undefined);
  selectedRef.current = selectedId;

  useEffect(() => {
    let stopped = false;
    let tick = 0;
    const poll = async () => {
      try {
        clientRef.current ??= await connect();
        const client = clientRef.current;
        if (tick++ % 6 === 0) setAgents(await client.agents());
        const list = await client.tasks();
        if (stopped) return;
        setTasks(list);
        let current = selectedRef.current;
        if (!current || !list.some((t) => t.id === current)) {
          current = buildTree(list)[0]?.task.id;
          setSelectedId(current);
        }
        setDetail(current ? await client.task(current) : undefined);
        setOffline(undefined);
      } catch (err) {
        clientRef.current = undefined;
        setOffline(`Daemon offline, reconnecting… (${(err as Error).message})`);
      }
    };
    void poll();
    const pollTimer = setInterval(poll, 700);
    const frameTimer = setInterval(() => setFrame((f) => f + 1), 120);
    return () => {
      stopped = true;
      clearInterval(pollTimer);
      clearInterval(frameTimer);
    };
  }, []);

  const act = async (label: string, run: (client: Client) => Promise<unknown>) => {
    try {
      if (clientRef.current) await run(clientRef.current);
      setNotice(label);
    } catch (err) {
      setNotice((err as Error).message);
    }
    setTimeout(() => setNotice(undefined), 2500);
  };

  useInput((input, key) => {
    const tree = buildTree(tasks);
    const index = tree.findIndex((row) => row.task.id === selectedId);
    const move = (delta: number) => {
      const next = tree[Math.max(0, Math.min(tree.length - 1, index + delta))];
      if (next) {
        setSelectedId(next.task.id);
        setScroll(0);
      }
    };
    if (input === "q" || (key.ctrl && input === "c")) exit();
    else if (key.upArrow || input === "k") move(-1);
    else if (key.downArrow || input === "j") move(1);
    else if (key.pageUp) setScroll((s) => s + 10);
    else if (key.pageDown) setScroll((s) => Math.max(0, s - 10));
    else if (input === "c" && selectedId) void act("cancel requested", (c) => c.cancel(selectedId));
    else if (input === "x") void act("cleared finished tasks", (c) => c.clear());
    else if ((input === "a" || input === "d") && detail?.pendingPermission) {
      const wanted = input === "a" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
      // Once before always: a plan's approval lists "allow, and stop asking" first.
      const options = detail.pendingPermission.options;
      const option = options.find((o) => o.kind === wanted[0]) ?? options.find((o) => o.kind === wanted[1]);
      void act(input === "a" ? "approved" : "denied", (c) => c.permission(detail.id, option?.optionId ?? null));
    }
  });

  return (
    <Dashboard
      agents={agents} tasks={tasks} detail={detail?.id === selectedId ? detail : undefined} selectedId={selectedId}
      scroll={scroll} frame={frame} now={Date.now()} columns={columns} rows={rows} offline={offline} notice={notice}
    />
  );
}

export async function runUi(): Promise<void> {
  if (process.argv.includes("--snapshot")) {
    // Prints one frame and exits; used to check the layout without a terminal.
    const client = await connect();
    const [agents, tasks] = await Promise.all([client.agents(), client.tasks()]);
    const pick = process.argv[process.argv.indexOf("--snapshot") + 1];
    const selectedId = tasks.find((t) => t.id === pick)?.id ?? buildTree(tasks)[0]?.task.id;
    const detail = selectedId ? await client.task(selectedId) : undefined;
    console.log(renderToString(
      <Dashboard agents={agents} tasks={tasks} detail={detail} selectedId={selectedId} scroll={0} frame={0} now={Date.now()} columns={130} rows={32} />,
      { columns: 130 },
    ));
    return;
  }
  const app = render(<App />, { alternateScreen: true, exitOnCtrlC: false });
  await app.waitUntilExit();
}
