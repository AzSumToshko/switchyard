// Networks: which there are, who is on one, and putting a container on it.
import { redact } from "../reportkit";
import { DockerError, ref } from "./engine";
import { LABEL, networkRow } from "./rows";
import { each, type DockerService, type Routes } from "./service";
import type { ActionResult, NetworkDetail, NetworkRow } from "./types";
import { listed, pairs } from "./volumes";

/** A network by its id, the beginning of it, or its name. */
async function networkOf(docker: DockerService, given: unknown): Promise<NetworkRow> {
  const text = String(given ?? "").trim();
  if (!text) throw new DockerError("Name a network.");
  await docker.now();
  const find = () => docker.networks().find((row) => row.id === text || row.name === text) ?? (/^[0-9a-f]{6,}$/.test(text) ? docker.networks().find((row) => row.id.startsWith(text)) : undefined);
  const row = find() ?? (await docker.readNetworks(), find());
  if (!row) throw new DockerError(`There is no network called ${text.slice(0, 80)}.`, 404);
  return row;
}

async function detail(docker: DockerService, given: unknown): Promise<NetworkDetail> {
  const row = await networkOf(docker, given);
  const raw = await docker.engine().get<any>(`/networks/${row.id}`);
  const list = (of: Record<string, string> | null | undefined) => Object.entries(of ?? {}).map(([name, value]) => ({ name, value: redact(value) })).sort((a, b) => a.name.localeCompare(b.name));
  const on = (raw.Containers ?? {}) as Record<string, { IPv4Address?: string; IPv6Address?: string; MacAddress?: string }>;
  const bare = (address: string | undefined) => (address ?? "").replace(/\/\d+$/, "");
  const { usedBy: _ids, ...rest } = networkRow(raw, []);
  return {
    ...rest, attachable: raw.Attachable === true, ipv6: raw.EnableIPv6 === true, stack: raw.Labels?.[LABEL.project] ?? "", labels: list(raw.Labels), options: list(raw.Options),
    // Docker says only who runs on it. The stopped ones belong to it as well: they come back on it.
    containers: docker.containers().filter((container) => on[container.id] || container.networks.includes(row.name)).map((container) => { const at = on[container.id]; return { id: container.id, name: container.name, state: container.state, ipv4: bare(at?.IPv4Address), ipv6: bare(at?.IPv6Address), mac: at?.MacAddress ?? "" }; }),
  };
}

/** Four numbers, or a colon and what goes with it. Docker says itself what else is wrong with one. */
const ADDRESS = /^(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-f:]*:[0-9a-f:.]*)$/i;

async function create(docker: DockerService, body: any): Promise<{ id: string; name: string }> {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!/^[a-zA-Z0-9][\w.-]{0,200}$/.test(name)) throw new DockerError("A network's name has letters, digits, dots, dashes and underscores, and starts with a letter or a digit.");
  const driver = body.driver === undefined || body.driver === "" ? "bridge" : String(body.driver);
  if (!/^[\w./:-]{1,100}$/.test(driver)) throw new DockerError("That is not the name of a network driver.");
  const subnet = String(body.subnet ?? "").trim();
  const gateway = String(body.gateway ?? "").trim();
  const [address = "", length = ""] = subnet.split("/");
  if (subnet && (!ADDRESS.test(address) || !/^\d{1,3}$/.test(length))) throw new DockerError("A subnet looks like 172.30.0.0/16.");
  if (gateway && !ADDRESS.test(gateway)) throw new DockerError("A gateway looks like 172.30.0.1.");
  if (gateway && !subnet) throw new DockerError("A gateway needs a subnet to be in.");
  await docker.now();
  if (docker.networks().some((row) => row.name === name)) throw new DockerError(`There is a network called ${name} already.`, 409);
  const made = await docker.engine().post<{ Id: string }>("/networks/create", {
    Name: name, Driver: driver, Internal: body.internal === true, Labels: pairs(body.labels, "label"),
    ...(subnet ? { IPAM: { Driver: "default", Config: [{ Subnet: subnet, ...(gateway ? { Gateway: gateway } : {}) }] } } : {}),
  });
  await docker.readNetworks();
  return { id: made.Id, name };
}

async function remove(docker: DockerService, body: any): Promise<ActionResult> {
  const given = Array.isArray(body.ids) ? body.ids : [body.id];
  if (!given.length) throw new DockerError("Name a network.");
  const result: ActionResult = { done: [], failed: [], pending: [] };
  const rows = new Map<string, NetworkRow>();
  for (const id of given) { const row = await networkOf(docker, id); rows.set(row.id, row); }
  await each([...rows.values()], 8, async (row) => {
    try {
      if (row.builtin) throw new DockerError("It belongs to Docker and cannot be removed.");
      await docker.engine().remove(`/networks/${row.id}`);
      result.done.push(row.id);
    } catch (err) {
      // Docker lets go of a network whose containers are stopped; those then cannot start until compose makes it anew.
      const on = docker.containers().filter((container) => container.state === "running" && container.networks.includes(row.name)).map((container) => container.name);
      const inUse = err instanceof DockerError && /active endpoints|in use/i.test(err.message) && on.length;
      result.failed.push({ id: row.id, name: row.name, error: inUse ? `${listed(on)} ${on.length === 1 ? "is" : "are"} on it. Disconnect or stop ${on.length === 1 ? "it" : "them"} first.` : (err as Error).message });
    }
  });
  await docker.readNetworks().catch(() => {});
  return result;
}

async function link(docker: DockerService, body: any, how: "connect" | "disconnect"): Promise<void> {
  const network = await networkOf(docker, body.network);
  const container = docker.container(body.container);
  if (how === "connect" && container.networks.includes(network.name)) throw new DockerError(`${container.name} is on ${network.name} already.`, 409);
  await docker.engine().post(`/networks/${ref(network.id, "network")}/${how}`, { Container: container.id });
  // The engine tells of the network; which networks a container has is in the containers' list.
  await Promise.all([docker.readNetworks(), docker.readContainers()]);
}

export const routes: Routes = {
  "GET /networks/detail": (docker, { query }) => detail(docker, query.get("id")),
  "POST /networks/create": (docker, { body }) => create(docker, body),
  "POST /networks/remove": (docker, { body }) => remove(docker, body),
  "POST /networks/connect": (docker, { body }) => link(docker, body, "connect"),
  "POST /networks/disconnect": (docker, { body }) => link(docker, body, "disconnect"),
};
