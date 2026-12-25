// The logs of all containers of a stack as one stream (logs/LogView.tsx).
import { useMemo } from "react";
import { ListState } from "../../../components/basics";
import { useDocker, type StackRow } from "../data";
import { LogView, type LogNames } from "../logs/LogView";
import { stackDo } from "./deeds";

export function StackLogs({ stack }: { stack: StackRow }) {
  const containers = useDocker((state) => state.containers);
  // As a text, so that a figure that changes does not open every stream again.
  const own = JSON.stringify(containers.filter((row) => row.stack === stack.name).map((row) => [row.id, row.name, row.service]).sort((a, b) => a[1]!.localeCompare(b[1]!)));
  const [ids, names] = useMemo(() => {
    const rows = JSON.parse(own) as [string, string, string][];
    return [rows.map(([id]) => id), Object.fromEntries(rows.map(([id, name, service]) => [id, { name, service }])) as LogNames] as const;
  }, [own]);
  if (!ids.length) return <ListState kind="empty" title="No logs" text="The stack is down, and its logs went with its containers." action={stack.fileMissing ? null : { label: "Bring it up", icon: "playCircle", run: () => void stackDo(stack.name, "up") }} />;
  return <LogView ids={ids} names={names} />;
}
