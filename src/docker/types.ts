// What the daemon says about Docker, and what it takes: the shapes shared by the service
// (src/docker), the desktop's Docker page (ui/src/desktop/docker) and the agents' tools
// (src/toolbox/docker). Types only: the interface imports this file.
//
// Times are milliseconds since 1970, sizes are bytes, rates are bytes a second.
// Every route is under /docker/ and answers the desktop app alone (ownerOnly in src/peer.ts):
// an inspected container shows its environment, which is where people keep passwords.

// ---------------- the engine ----------------

/** missing: Docker is not on this computer. unreachable: a context that is not this computer's Docker does not answer. */
export type EngineState = "running" | "starting" | "stopping" | "stopped" | "missing" | "unreachable";

export interface ContextRow {
  name: string;
  description: string;
  endpoint: string;
  current: boolean;
  /** Why it cannot be used from here (an ssh:// endpoint, say); empty when it can. */
  problem: string;
}

/** Docker Desktop, whose engine is used with its window closed. Null when it is not installed. */
export interface DesktopView {
  version: string | null;
  running: boolean;
  /** Its window is open (or kept ready in the background): the engine does not need it. */
  window: boolean;
  /** It starts without opening its window. Null when its settings could not be read. */
  quiet: boolean | null;
  /** It starts when the user signs in to Windows. */
  autostart: boolean | null;
}

export interface EngineView {
  state: EngineState;
  /** Why it is not running, in plain words. */
  problem: string;
  version: string;
  api: string;
  os: string;
  arch: string;
  kernel: string;
  cpus: number;
  memory: number;
  context: string;
  contexts: ContextRow[];
  desktop: DesktopView | null;
  /** When the engine began to answer, or when it began to start or stop. */
  since: number;
}

// ---------------- containers ----------------

export type ContainerState = "running" | "paused" | "restarting" | "exited" | "created" | "dead" | "removing";
export type Health = "healthy" | "unhealthy" | "starting";
export type ContainerAction = "start" | "stop" | "restart" | "pause" | "unpause" | "kill" | "remove";

export interface PortRow {
  /** The address it listens on ("0.0.0.0", "127.0.0.1"); empty when it is not published. */
  ip: string;
  host: number | null;
  container: number;
  proto: "tcp" | "udp" | "sctp";
}

export interface MountRow {
  type: "bind" | "volume" | "tmpfs" | "npipe" | "cluster" | "image";
  /** A volume's name; empty for the others. */
  name: string;
  source: string;
  target: string;
  writable: boolean;
}

export interface ContainerRow {
  id: string;
  name: string;
  image: string;
  imageId: string;
  command: string;
  createdAt: number;
  state: ContainerState;
  /** Docker's own words: "Up 6 days (healthy)". */
  status: string;
  health: Health | null;
  exitCode: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** How often Docker started it again by itself. */
  restarts: number;
  /** The system ended it because it used too much memory. */
  oom: boolean;
  ports: PortRow[];
  mounts: MountRow[];
  networks: string[];
  /** Its compose project and service; empty when it has none. */
  stack: string;
  service: string;
  /** What is being done to it right now, whoever asked: "stop" while it stops. */
  doing: ContainerAction | null;
  /** It ended badly, is unhealthy or keeps restarting. */
  problem: string;
}

export interface EnvRow { name: string; value: string; /** Its name or its value looks like a password, a key or a token. */ secret: boolean }

/** GET /docker/containers/inspect?id=. With &size=1 also sizeRw, which takes Docker some seconds; without it that is null. */
export interface ContainerDetail {
  id: string;
  name: string;
  image: string;
  imageId: string;
  platform: string;
  command: string[];
  entrypoint: string[];
  workdir: string;
  user: string;
  hostname: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  error: string;
  oom: boolean;
  restarts: number;
  restartPolicy: string;
  /** Whether its image has been replaced by a newer one of the same name since it was made. */
  outdated: boolean;
  env: EnvRow[];
  labels: { name: string; value: string }[];
  ports: PortRow[];
  mounts: MountRow[];
  networks: { name: string; ip: string; ipv6: string; gateway: string; mac: string; aliases: string[] }[];
  health: { status: Health; failing: number; test: string; log: { at: number; exitCode: number; output: string }[] } | null;
  limits: { memory: number; cpus: number; pids: number };
  privileged: boolean;
  /** It runs a terminal: its output is one stream, with colours. */
  tty: boolean;
  logDriver: string;
  sizeRw: number | null;
  /** The whole answer of Docker, with secrets in it hidden, for the raw view. */
  raw: unknown;
}

/** What POST /docker/containers/action answers. An action that takes longer than the call may last goes on by itself. */
export interface ActionResult {
  done: string[];
  failed: { id: string; name: string; error: string }[];
  /** Still being carried out; the state says when it is done. */
  pending: string[];
}

export interface RunSpec {
  image: string;
  name?: string;
  command?: string[];
  env?: { name: string; value: string }[];
  ports?: { host: number | null; container: number; proto?: "tcp" | "udp"; ip?: string }[];
  mounts?: { type: "bind" | "volume"; source: string; target: string; readonly?: boolean }[];
  network?: string;
  restart?: "no" | "always" | "unless-stopped" | "on-failure";
  /** Bytes; 0 is no limit. */
  memory?: number;
  cpus?: number;
  /** Removed by itself when it ends. */
  remove?: boolean;
  /** Fetch the image first when it is not here. */
  pull?: boolean;
}

export interface ProcessRow { pid: string; user: string; cpu: string; memory: string; time: string; command: string }

// ---------------- stats ----------------

/** One container at one moment. cpu in percent of one processor (200 = two of them busy). */
export interface Stat { cpu: number; mem: number; limit: number; rx: number; tx: number; read: number; write: number; pids: number }
export interface StatSample { seq: number; at: number; /** By container id. */ by: Record<string, Stat> }
/** GET /docker/stats?after=<seq>&wait=1. after=0 gives the kept two minutes. */
export interface StatsAnswer { seq: number; samples: StatSample[] }

// ---------------- stacks (compose projects) ----------------

export type StackAction = "up" | "start" | "stop" | "restart" | "pull" | "build" | "recreate" | "down";

export interface ServiceRow {
  name: string;
  image: string;
  /** Ids of its containers. */
  containers: string[];
  running: number;
  /** What it waits for before it starts. */
  dependsOn: { service: string; condition: "started" | "healthy" | "completed" }[];
  ports: PortRow[];
  networks: string[];
  volumes: string[];
}

export interface StackRow {
  name: string;
  /** running: all of it; partial: some; stopped: none; down: it has no containers, only its files are known. */
  state: "running" | "partial" | "stopped" | "down";
  files: string[];
  folder: string;
  /** Its compose file is not where it was: it can be started and stopped, not brought up anew. */
  fileMissing: boolean;
  services: ServiceRow[];
  running: number;
  total: number;
  problems: number;
  networks: string[];
  volumes: string[];
  /** The running job on it, by id. */
  job: string | null;
}

/** GET /docker/stacks/files?name= */
export interface StackFiles { files: { path: string; text: string; problem: string }[] }
/** POST /docker/stacks/check {name, path, text}: what compose says of a file before it is saved. */
export interface StackCheck {
  ok: boolean;
  problem: string;
  services: string[];
  /** What compose remarks on and takes all the same: a variable that is not set. */
  warnings?: string[];
}

/** GET /docker/stacks/graph?name=: how a stack is put together. Names are Docker's own, as in the other lists. No values of the environment. */
export interface StackGraph {
  name: string;
  /** file: as its compose files say now. labels: from its containers, when the files are gone or compose does not take them. */
  from: "file" | "labels";
  /** Why its files were not used; empty when they were. */
  problem: string;
  services: StackGraphService[];
  networks: { key: string; name: string; driver: string; external: boolean; internal: boolean }[];
  volumes: { key: string; name: string; driver: string; external: boolean }[];
}
export interface StackGraphService {
  name: string;
  image: string;
  /** Its image is built from this project's own files. */
  build: boolean;
  replicas: number;
  /** It is started only when one of these is asked for; empty for one that always is. */
  profiles: string[];
  dependsOn: { service: string; condition: "started" | "healthy" | "completed" }[];
  networks: string[];
  volumes: { name: string; target: string; writable: boolean }[];
  binds: { source: string; target: string; writable: boolean }[];
  ports: PortRow[];
}

// ---------------- images, volumes, networks ----------------

export interface ImageRow {
  id: string;
  /** "postgres:16-alpine"; empty for an untagged one. */
  tags: string[];
  digests: string[];
  createdAt: number;
  size: number;
  /** Ids of the containers made from it. */
  usedBy: string[];
  dangling: boolean;
}

export interface ImageLayer { id: string; createdAt: number; command: string; size: number; comment: string }
export interface ImageDetail {
  id: string;
  tags: string[];
  digests: string[];
  createdAt: number;
  size: number;
  os: string;
  arch: string;
  author: string;
  command: string[];
  entrypoint: string[];
  workdir: string;
  user: string;
  env: EnvRow[];
  exposed: string[];
  volumes: string[];
  labels: { name: string; value: string }[];
  layers: ImageLayer[];
  raw: unknown;
}

export interface HubRow { name: string; description: string; stars: number; official: boolean }
/** GET /docker/images/tags?repo= gives {tags}, newest first. size is what is downloaded for this kind of computer. */
export interface HubTag { name: string; size: number; updatedAt: number }

/** What Docker Scout found in an image. GET /docker/images/scan?ref= gives {scan}, null when it was not looked at since Switchyard started. */
export interface ImageScan {
  ref: string;
  id: string;
  at: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  /** Known, and nobody has rated them. */
  unrated: number;
  /** How many of all of them a newer version of a package takes away. */
  fixable: number;
  /** The packages to update, the worst first, at most 20. fixedIn takes away all that is known of it. */
  packages: { name: string; version: string; fixedIn: string; critical: number; high: number; medium: number; low: number }[];
}

/** GET /docker/registries gives {registries}: where the docker command is logged in. Never the password. */
export interface RegistryRow { /** As docker names it; what logout takes. */ registry: string; /** For people: "Docker Hub". */ name: string; /** Empty when a token stands for the user. */ user: string }

export interface VolumeRow {
  name: string;
  driver: string;
  createdAt: number | null;
  /** Null until Docker has measured it, which takes it some seconds for all of them. */
  size: number | null;
  /** Ids of the containers that mount it, stopped ones included. */
  usedBy: string[];
  /** Docker named it (64 letters and digits): made for one container, not by a person. */
  anonymous: boolean;
  stack: string;
  labels: { name: string; value: string }[];
}

export interface NetworkRow {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  subnets: string[];
  gateways: string[];
  createdAt: number | null;
  stack: string;
  usedBy: string[];
  /** bridge, host and none belong to Docker and cannot be removed. */
  builtin: boolean;
}

/** GET /docker/volumes/detail?name= */
export interface VolumeDetail {
  name: string;
  driver: string;
  scope: string;
  createdAt: number | null;
  size: number | null;
  stack: string;
  anonymous: boolean;
  /** Where it is inside Docker's own Linux; not a place on this computer. */
  mountpoint: string;
  labels: { name: string; value: string }[];
  options: { name: string; value: string }[];
  usedBy: { id: string; name: string; state: ContainerState; target: string; writable: boolean }[];
}

/** GET /docker/networks/detail?id= */
export interface NetworkDetail {
  id: string;
  name: string;
  driver: string;
  scope: string;
  createdAt: number | null;
  internal: boolean;
  attachable: boolean;
  ipv6: boolean;
  builtin: boolean;
  stack: string;
  subnets: string[];
  gateways: string[];
  labels: { name: string; value: string }[];
  options: { name: string; value: string }[];
  /** A container that does not run has no address. */
  containers: { id: string; name: string; state: ContainerState; ipv4: string; ipv6: string; mac: string }[];
}

// ---------------- jobs ----------------

export type JobKind = "pull" | "push" | "build" | "stack" | "prune" | "save" | "load" | "backup" | "restore" | "clone" | "run" | "copy" | "engine" | "scan";

/** current of total is how far the layer is, downloading and extracting together; 0 of 0 when its size is not known yet. */
export interface JobLayer { id: string; status: string; current: number; total: number }

/** Something that takes a while. It belongs to the daemon and goes on when the window is closed. */
export interface JobRow {
  id: string;
  kind: JobKind;
  title: string;
  state: "running" | "done" | "failed" | "cancelled";
  startedAt: number;
  endedAt: number | null;
  /** 0 to 1; null when there is no telling. */
  progress: number | null;
  /** The last thing it said. */
  line: string;
  /** A pull's or push's layers, in bytes; a stack's containers and images, in steps of its own. */
  layers: JobLayer[];
  /** What it is about, so a page can show it at that row: {type: "stack", id: "shop"}. */
  target: { type: "container" | "stack" | "image" | "volume" | "engine" | "build"; id: string } | null;
  error: string;
  /** What came of it, when there is something to say: "Freed 3.2 GB". */
  result: string;
  /** Who asked: empty for the user, else the agent's name. */
  by: string;
}

/** GET /docker/jobs/output?id=&after=<seq>&wait=1 */
export interface JobOutput { seq: number; lines: string[]; state: JobRow["state"] }

// ---------------- everything at once ----------------

/**
 * GET /docker/state?have=containers:12,images:3&wait=1. Each part has a number that grows when it
 * changes; the answer holds only the parts whose number is not the one the caller has. With wait
 * the answer is held (at most 20 s) until there is one.
 */
export interface DockerState {
  revs: Record<StatePart, number>;
  engine?: EngineView;
  containers?: ContainerRow[];
  stacks?: StackRow[];
  images?: ImageRow[];
  volumes?: VolumeRow[];
  networks?: NetworkRow[];
  jobs?: JobRow[];
}
export type StatePart = "engine" | "containers" | "stacks" | "images" | "volumes" | "networks" | "jobs";

// ---------------- logs ----------------

export type LogLevel = "error" | "warn" | "info" | "debug";
export interface LogLine {
  seq: number;
  /** The container's id. */
  c: string;
  at: number;
  err: boolean;
  /** Read from the text; null when it does not say. */
  level: LogLevel | null;
  /** The text, with its colour codes. */
  text: string;
}
/** POST /docker/logs/open {ids, tail, since?}. The stream is closed when nobody has read it for a minute. */
export interface LogOpened { id: string }
/** GET /docker/logs/read?id=&after=<seq>&wait=1 */
export interface LogRead {
  seq: number;
  lines: LogLine[];
  /** Lines that came and went before they were read. */
  dropped: number;
  /** Containers whose stream has ended (they stopped). */
  ended: string[];
}
/**
 * GET /docker/logs/older?ids=a,b&before=<ms>&lines=: lines from before that time, numbered below zero.
 * before may be one time for each container ("1000,2000"), since each has its own oldest line.
 */
export interface LogOlder { lines: LogLine[]; /** There are still older ones. */ more: boolean }
/** POST /docker/logs/save {ids, folder?}. Logs of many gigabytes are still being written (done is false): the job tells when they are. */
export interface LogSaved { path: string; job: string; done: boolean }

// ---------------- a terminal in a container ----------------

/** POST /docker/exec/open {container, shell?, user?, cols, rows} */
export interface ExecOpened { id: string; shell: string }
/** GET /docker/exec/read?id=&after=<seq>&wait=1 */
export interface ExecRead { seq: number; data: string; alive: boolean; exitCode: number | null }
/** GET /docker/exec/list?container=: the terminals that are open, so a page that comes back finds them. */
export interface ExecRow { id: string; container: string; shell: string; user: string; startedAt: number; alive: boolean; exitCode: number | null }
export interface ExecList { sessions: ExecRow[] }

// ---------------- files in a container or a volume ----------------

export interface FileRow {
  name: string;
  kind: "file" | "folder" | "link" | "other";
  size: number;
  modifiedAt: number | null;
  /** "rwxr-xr-x" */
  mode: string;
  /** Where a link leads. */
  link: string;
}
/** GET /docker/files?container=|volume=&path= */
export interface FileList { path: string; entries: FileRow[]; /** Only the first ones are listed. */ more: boolean; /** Why not everything is there, when there is a reason to give: the container is stopped and the folder is large. */ note?: string }
/** GET /docker/files/read?container=|volume=&path= */
export interface FileText { path: string; size: number; text: string; binary: boolean; truncated: boolean }

// ---------------- builds ----------------

export interface BuildRow {
  ref: string;
  name: string;
  status: "running" | "completed" | "error" | "canceled";
  createdAt: number;
  duration: number | null;
  steps: number;
  cached: number;
}
export interface BuildDetail { ref: string; name: string; context: string; dockerfile: string; platforms: string[]; error: string; log: string; raw: unknown }
export interface CacheRow { id: string; kind: string; description: string; size: number; createdAt: number; lastUsedAt: number | null; inUse: boolean; shared: boolean }

// ---------------- disk ----------------

export interface DiskPart { count: number; active: number; size: number; reclaimable: number }
/** What each kind of cleaning would remove. */
export interface DiskPlan {
  /** Stopped ones, whatever they were. */
  containers: { count: number; size: number };
  /** Untagged images nothing uses. */
  dangling: { count: number; size: number };
  /** Every image no container uses. */
  unused: { count: number; size: number };
  /** Volumes Docker named itself, that no container uses, not even a stopped one. */
  anonymous: { count: number; size: number };
  volumes: { count: number; size: number };
  /** Those no running container is on. A stopped container does not keep its network. */
  networks: { count: number };
  /** Without what an image still shares ("unused" in PruneRequest). */
  cache: { count: number; size: number };
}
/**
 * GET /docker/disk answers at once with what is known; `measuring` says that Docker is adding it
 * up, and GET /docker/disk?fresh=1 waits for that (at most 20 s). Asked again it measures anew.
 */
export interface DiskView {
  /** When it was measured; 0 when it has not been yet and this is worked out from the lists. */
  at: number;
  measuring?: boolean;
  images: DiskPart;
  containers: DiskPart;
  volumes: DiskPart;
  cache: DiskPart;
  /** What each kind of cleaning would remove, on its own. */
  plan: DiskPlan;
  /** The same once the stopped containers are gone: what only they used is no longer kept. This is what cleaning does when containers are part of it. */
  afterContainers?: DiskPlan;
  /** The build cache with everything in it ("all" in PruneRequest). */
  cacheAll?: { count: number; size: number };
  /** The virtual disk Docker keeps everything in, on this computer; null when it was not found. */
  file: { path: string; size: number; free: number } | null;
}
/** POST /docker/prune. Runs as a job. */
export interface PruneRequest { containers?: boolean; images?: "dangling" | "unused"; volumes?: "anonymous" | "all"; networks?: boolean; cache?: "unused" | "all" }

// ---------------- events ----------------

export interface EventRow { seq: number; at: number; type: "container" | "image" | "volume" | "network" | "builder" | "daemon"; action: string; id: string; name: string; stack: string; /** Exit code, signal, health: what the event says besides. */ detail: string }
/** GET /docker/events?after=<seq>&wait=1 */
export interface EventsAnswer { seq: number; events: EventRow[] }

// ---------------- handing something to an agent ----------------

/** GET /docker/brief?container=|stack=, and &line= for a line of the log that is meant: what an agent needs to look into it, with secrets hidden. */
export interface DockerBrief { title: string; prompt: string; cwd: string }
