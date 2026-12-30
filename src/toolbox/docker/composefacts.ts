// What the user is told about a compose file before docker_compose brings it up: the parts of it
// that reach out of the containers into this computer. A compose file can mount any folder, run a
// container with every privilege, or share the computer's network and processes; asked "May the
// agent bring up this stack?", the user should see that, not only the stack's name.
//
// The file is the project's, written by whoever wrote the project (the agent among them): what is
// read from it is shown as data, cut short, and never decides anything by itself.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { existsSync } from "../../files";

const NAMES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];
const OVERRIDES = ["compose.override.yml", "compose.override.yaml", "docker-compose.override.yml", "docker-compose.override.yaml"];
const MAX_FILE = 512 * 1024;
const MAX_ABOUT = 2000;

type Service = Record<string, unknown>;

/** A bind mount's source as compose writes it: a path, not a volume's name. */
const isPath = (source: string) => /^(?:[.~/\\]|[a-z]:[\\/]|\$)/i.test(source);

/** What of one service reaches this computer, in short phrases. */
export function serviceReach(service: Service): string[] {
  const out: string[] = [];
  if (service.privileged === true || service.privileged === "true") out.push("privileged (every power over this computer's kernel)");
  for (const key of ["network_mode", "pid", "ipc", "userns_mode", "uts"]) {
    const value = service[key];
    if (typeof value === "string" && /^host$/i.test(value.trim())) out.push(`${key}: host`);
  }
  if (Array.isArray(service.cap_add) && service.cap_add.length) out.push(`cap_add: ${service.cap_add.map(String).join(", ")}`);
  if (Array.isArray(service.devices) && service.devices.length) out.push(`devices: ${service.devices.map((one) => (typeof one === "string" ? one : JSON.stringify(one))).join(", ")}`);
  if (Array.isArray(service.security_opt) && service.security_opt.some((one) => /unconfined|disable/i.test(String(one)))) out.push(`security_opt: ${service.security_opt.map(String).join(", ")}`);
  const user = service.user;
  if (typeof user === "string" || typeof user === "number") {
    if (/^(?:root|0)(?::|$)/.test(String(user))) out.push("runs as root");
  }
  const mounts: string[] = [];
  for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
    if (typeof volume === "string") {
      // "src:dst[:mode]", a drive letter's colon included in src.
      const match = /^((?:[a-z]:)?[^:]*):([^:]+)(?::(\w+))?$/i.exec(volume.trim());
      if (match && isPath(match[1]!)) mounts.push(`${match[1]} -> ${match[2]}${match[3] ? ` (${match[3]})` : ""}`);
      else if (/docker\.sock|\/\/\.\/pipe\/docker_engine/i.test(volume)) mounts.push(volume);
    } else if (volume && typeof volume === "object") {
      const one = volume as Record<string, unknown>;
      if (one.type === "bind" || (typeof one.source === "string" && isPath(one.source))) mounts.push(`${String(one.source)} -> ${String(one.target)}${one.read_only ? " (ro)" : ""}`);
    }
  }
  if (mounts.length) out.push(`mounts ${mounts.join(", ")}`);
  return out;
}

/**
 * The compose files of a folder, as compose reads them by default, and what each service of them
 * reaches. Undefined when there is none or it cannot be read; a file that does not parse is said to.
 */
export function composeReach(folder: string): string | undefined {
  const main = NAMES.map((name) => join(folder, name)).find((path) => existsSync(path));
  if (!main) return undefined;
  const files = [main, ...OVERRIDES.map((name) => join(folder, name)).filter((path) => existsSync(path))];
  const lines: string[] = [];
  for (const file of files) {
    let parsed: unknown;
    try {
      if (statSync(file).size > MAX_FILE) {
        lines.push(`${file} is too large to read here; look at it before allowing this.`);
        continue;
      }
      parsed = Bun.YAML.parse(readFileSync(file, "utf8"));
    } catch {
      lines.push(`${file} could not be read; look at it before allowing this.`);
      continue;
    }
    const services = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).services : undefined;
    if (!services || typeof services !== "object") continue;
    for (const [name, service] of Object.entries(services as Record<string, unknown>)) {
      if (!service || typeof service !== "object") continue;
      const reach = serviceReach(service as Service);
      if (reach.length) lines.push(`${name}: ${reach.join("; ")}`);
    }
  }
  const text = lines.length ? `What the compose file gives its containers of this computer:\n${lines.join("\n")}` : `The compose file (${files.join(", ")}) mounts no folder of this computer and asks for no special powers.`;
  return text.length > MAX_ABOUT ? `${text.slice(0, MAX_ABOUT - 60)}\n… more in the file itself; look at it before allowing this.` : text;
}
