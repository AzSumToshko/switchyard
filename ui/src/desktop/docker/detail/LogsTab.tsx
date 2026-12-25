// The log of one container, in its panel: the same view as on the Logs page, for one.
import { useMemo } from "react";
import type { ContainerRow } from "../data";
import { LogView } from "../logs/LogView";

export function LogsTab({ row }: { row: ContainerRow }) {
  const ids = useMemo(() => [row.id], [row.id]);
  const names = useMemo(() => ({ [row.id]: { name: row.name, service: row.service } }), [row.id, row.name, row.service]);
  return <LogView ids={ids} names={names} compact />;
}
