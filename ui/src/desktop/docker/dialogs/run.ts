// What running an image is made of, without a page: reading an .env file and a command line as
// they are typed, the docker command that does the same, and which field an error is about.
import type { ContainerRow, ImageRow, RunSpec } from "../data";

/** An image's name as Docker keeps it: "nginx" and "docker.io/library/nginx" are nginx:latest. */
export function fullName(image: string): string {
  const name = image.trim().replace(/^(?:docker\.io|index\.docker\.io)\//, "").replace(/^library\//, "");
  return !name || name.includes("@") || name.lastIndexOf(":") > name.lastIndexOf("/") ? name : `${name}:latest`;
}
/** "ghcr.io/a/b:1.2" as "ghcr.io/a/b" and "1.2"; the tag is undefined while none was begun. */
export function splitImage(image: string): { repo: string; tag: string | undefined } {
  const at = image.lastIndexOf(":");
  return at > image.lastIndexOf("/") ? { repo: image.slice(0, at), tag: image.slice(at + 1) } : { repo: image, tag: undefined };
}
/** Whether a name leads to another registry than Docker Hub, which is the only one that can be searched. */
export const elsewhere = (image: string): boolean => /^(?:[^/]*[.:][^/]*|localhost)\//.test(image);
export const hereAs = (images: ImageRow[], image: string): ImageRow | undefined => { const name = fullName(image); return name ? images.find((row) => row.tags.includes(name) || row.digests.includes(name) || row.id === name) : undefined; };

/** Names that say their value is nobody else's business. The daemon looks closer (src/docker/rows.ts); this only marks a field. */
export const looksSecret = (name: string): boolean => /(?:^|_|-)(?:pass(?:word|wd|phrase)?|pwd|secret|token|api_?key|key|credentials?|auth|dsn)(?:$|_|-)/i.test(name) && !/_(?:FILE|URL|PATH)$/i.test(name);

/** The lines of an .env file. A value in double quotes may go on over several lines, as compose reads it. */
export function readEnv(text: string): { name: string; value: string }[] {
  const rows: { name: string; value: string }[] = [];
  const line = /^[ \t]*(?:export[ \t]+)?([^\s=#][^\s=]*)[ \t]*(?:=[ \t]*(?:"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'|([^\r\n]*)))?/gm;
  for (const found of text.matchAll(line)) {
    const [, name = "", double, single, plain = ""] = found;
    const value = double !== undefined ? double.replace(/\\([nrt"\\$])/g, (_all, letter: string) => ({ n: "\n", r: "\r", t: "\t" })[letter] ?? letter) : single ?? plain.replace(/(?:^|\s)#.*$/, "").trim();
    const known = rows.find((row) => row.name === name);
    // The last one of a name counts, as in a shell.
    if (known) known.value = value; else rows.push({ name, value });
  }
  return rows;
}

/** A command line as its words; what is between quotes is one word. */
export function readWords(text: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quote) { if (char === quote) quote = ""; else if (char === "\\" && quote === '"' && /["\\]/.test(text[at + 1] ?? "")) word += text[++at]!; else word += char; }
    else if (char === "'" || char === '"') { quote = char; word ??= ""; }
    else if (/\s/.test(char)) { if (word !== undefined) words.push(word); word = undefined; }
    else word = (word ?? "") + char;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** Single quotes are read the same way by PowerShell and by a Linux shell, double ones are not. A backslash is quoted too: Linux shells take it away. */
const plain = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

/** The docker command that does the same, an option at a time. */
export function asCommand(spec: RunSpec): string[] {
  const parts = ["docker run", spec.remove ? "-d --rm" : "-d"];
  if (spec.name) parts.push(`--name ${plain(spec.name)}`);
  for (const port of spec.ports ?? []) parts.push(`-p ${port.ip ? `${port.ip}:` : ""}${port.host ?? ""}${port.host || port.ip ? ":" : ""}${port.container}${port.proto === "udp" ? "/udp" : ""}`);
  for (const mount of spec.mounts ?? []) parts.push(`-v ${plain(`${mount.source}:${mount.target}${mount.readonly ? ":ro" : ""}`)}`);
  for (const entry of spec.env ?? []) parts.push(`-e ${plain(`${entry.name}=${entry.value}`)}`);
  if (spec.network) parts.push(`--network ${plain(spec.network)}`);
  if (spec.restart && spec.restart !== "no") parts.push(`--restart ${spec.restart}`);
  if (spec.memory) parts.push(`--memory ${spec.memory % 1024 ** 3 === 0 ? `${spec.memory / 1024 ** 3}g` : spec.memory % 1024 ** 2 === 0 ? `${spec.memory / 1024 ** 2}m` : `${spec.memory}b`}`);
  if (spec.cpus) parts.push(`--cpus ${spec.cpus}`);
  parts.push(plain(spec.image || "image"));
  if (spec.command?.length) parts.push(spec.command.map(plain).join(" "));
  return parts;
}

/** Who has a port of this computer already: a container that is up. Other programs only show when it is tried. */
export const portUser = (containers: ContainerRow[], host: number, proto: string): ContainerRow | undefined => containers.find((row) => (row.state === "running" || row.state === "paused" || row.state === "restarting") && row.ports.some((port) => port.host === host && port.proto === proto));
/** The next port nobody of these has. */
export function freePort(containers: ContainerRow[], from: number, proto: string, also: number[] = []): number {
  let port = from;
  while (port < 65_535 && (portUser(containers, port, proto) || also.includes(port))) port++;
  return port;
}

export type Place = "image" | "name" | "ports" | "mounts" | "env" | "more" | "";
/** Which field an error of Docker's is about, and what it says in plain words. */
export function errorAbout(message: string, spec: RunSpec): { place: Place; text: string; port?: number } {
  const port = Number(/(?:Bind for [^ ]*:|exposing port TCP [^ ]*:|listen (?:tcp|udp)[46]? [^ ]*:)(\d+)/i.exec(message)?.[1]) || undefined;
  if (/port is already allocated|address already in use|ports are not available|forbidden by its access permissions/i.test(message)) return { place: "ports", port, text: `${port ? `Port ${port}` : "One of these ports"} is taken by another program. Choose another one.` };
  if (/container name .* is already in use|name .* already in use/i.test(message)) return { place: "name", text: `There is already a container called ${spec.name ?? "that"}.` };
  if (/container's name/i.test(message)) return { place: "name", text: message };
  if (/no such image|pull access denied|manifest (?:for .* )?(?:unknown|not found)|repository does not exist|invalid reference|which image/i.test(message)) return { place: "image", text: /pull access denied|does not exist/i.test(message) ? "There is no such image, or it is private and Docker is not logged in there." : /manifest/i.test(message) ? `There is no ${spec.image}: its name or its tag is wrong.` : message };
  if (/is not a port/i.test(message)) return { place: "ports", text: message };
  if (/variable/i.test(message)) return { place: "env", text: message };
  if (/mount|volume|bind source|folder/i.test(message)) return { place: "mounts", text: message };
  if (/network|memory|cpu|restart|executable file not found|exec:/i.test(message)) return { place: "more", text: message };
  return { place: "", text: message };
}
