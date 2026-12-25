// The logins for registries, found where the docker command finds them: a program that keeps them
// (credHelpers for one registry, credsStore for all), or in the config file itself.
//
// A password is read when a pull or a push needs it, goes into that one request and is kept
// nowhere. No error made here has a word of what such a program printed.
import { join } from "node:path";
import { program } from "../toolbox/system/ps";
import { DESKTOP_DIR, docker as command, run } from "./cli";
import { dockerConfig } from "./contexts";
import { DockerError } from "./engine";
import type { Routes } from "./service";
import type { RegistryRow } from "./types";

/** Docker Hub's name in every place where logins are kept. */
export const HUB = "https://index.docker.io/v1/";

/** The registry a key of the config file or a helper's list means: "https://ghcr.io/v2/" is ghcr.io. */
function registryIn(key: string): string {
  const host = key.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
  return /^(?:index\.|registry-1\.)?docker\.io$/.test(host) ? HUB : host;
}

/** The registry an image's name leads to. A first part with a dot or a port is an address, anything else is Docker Hub's. */
export function registryOf(name: string): string {
  const [first = "", ...rest] = name.split("/");
  return rest.length && (/[.:]/.test(first) || first === "localhost") ? registryIn(first) : HUB;
}
export const registryName = (registry: string): string => (registry === HUB ? "Docker Hub" : registry);

/** Asks a program that keeps logins. Undefined when it is not there or knows nothing. */
async function helper(name: unknown, action: "get" | "list", input = ""): Promise<Record<string, string> | undefined> {
  if (typeof name !== "string" || !/^[\w.-]+$/.test(name)) return undefined;
  const path = program(`docker-credential-${name}`, [join(DESKTOP_DIR, "resources", "bin", `docker-credential-${name}.exe`)]);
  if (!path) return undefined;
  try {
    const { code, out } = await run([path, action], { input, timeoutMs: 15_000 });
    return code === 0 ? (JSON.parse(out) as Record<string, string>) : undefined;
  } catch {
    return undefined; // what went wrong is not told: the words could hold what it printed
  }
}

type Login = { username: string; password: string } | { identitytoken: string };
const TOKEN_USER = "<token>";

/** What the config file holds of a login itself: base64 of "user:password", or a token. */
function written(entry: any): Login | undefined {
  if (entry?.identitytoken) return { identitytoken: String(entry.identitytoken) };
  const [, username = "", password = ""] = /^([^:]*):([\s\S]*)$/.exec(Buffer.from(String(entry?.auth ?? ""), "base64").toString("utf8")) ?? ["", entry?.username ?? "", entry?.password ?? ""];
  return username && password ? { username, password: password.replace(/\0+$/, "") } : undefined;
}

const entryFor = (list: unknown, registry: string): unknown => Object.entries((list ?? {}) as Record<string, unknown>).find(([key]) => registryIn(key) === registry)?.[1];

/** The X-Registry-Auth header for a registry; undefined when there is no login for it. */
export async function registryAuth(registry: string): Promise<string | undefined> {
  const config = dockerConfig();
  const kept = await helper(entryFor(config.credHelpers, registry) ?? config.credsStore, "get", registry);
  const login: Login | undefined = kept?.Secret
    ? kept.Username === TOKEN_USER ? { identitytoken: kept.Secret } : { username: kept.Username ?? "", password: kept.Secret }
    : written(entryFor(config.auths, registry));
  // The engine reads base64 for addresses with its padding, which Node's "base64url" leaves out.
  return login && Buffer.from(JSON.stringify({ ...login, serveraddress: registry })).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

/** Which registries have a login, and whose. The helpers are asked for their lists, which hold no passwords. */
export async function accounts(): Promise<RegistryRow[]> {
  const config = dockerConfig();
  const found = new Map<string, string>();
  for (const [key, entry] of Object.entries((config.auths ?? {}) as Record<string, unknown>)) {
    const login = written(entry);
    if (login) found.set(registryIn(key), "username" in login ? login.username : "");
  }
  for (const [key, user] of Object.entries((await helper(config.credsStore, "list")) ?? {})) {
    // Docker Desktop keeps its own two tokens for Docker Hub beside the login.
    if (!/\/(?:access|refresh)-token$/.test(key)) found.set(registryIn(key), user === TOKEN_USER ? "" : String(user));
  }
  const own = Object.entries((config.credHelpers ?? {}) as Record<string, unknown>);
  const lists = new Map(await Promise.all([...new Set(own.map(([, name]) => name))].map(async (name) => [name, await helper(name, "list")] as const)));
  for (const [key, name] of own) found.set(registryIn(key), String(entryFor(lists.get(name), registryIn(key)) ?? ""));
  return [...found].map(([registry, user]) => ({ registry, name: registryName(registry), user })).sort((a, b) => Number(b.registry === HUB) - Number(a.registry === HUB) || a.name.localeCompare(b.name));
}

/** docker's own logout takes the login out of wherever it is kept. Without a name it means Docker Hub. */
export const logoutArgs = (registry: string): string[] => ["logout", ...(registry === HUB ? [] : [registry])];

export const routes: Routes = {
  "GET /registries": async () => ({ registries: await accounts() }),
  "POST /registries/logout": async (_docker, { body }) => {
    const row = (await accounts()).find((entry) => entry.registry === body.registry);
    if (!row) throw new DockerError("There is no login for that registry.", 404);
    await command("", logoutArgs(row.registry), { timeoutMs: 20_000 });
  },
};
