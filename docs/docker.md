# Docker

The Docker page does what Docker Desktop's window is opened for: containers, compose stacks, logs,
images, volumes, networks, builds, disk use and events, and starting and stopping the engine itself.
Agents have the same through their [tools](#for-agents), and what they do shows on the page while it
happens.

The daemon's side is `src/docker/`, the page is `ui/src/desktop/docker/`, the agents' tools are
`src/toolbox/docker/`. `src/docker/types.ts` is the contract between them: every route, what it takes
and what it answers.

## Docker Desktop stays closed

Docker Desktop is two programs: a backend that runs the engine, and a window the backend starts when
somebody opens it. Switchyard needs only the first (`src/docker/desktop.ts`):

- **Start, stop and restart** the engine from the button at the top right of the page. Starting it
  starts the backend and sets it to keep its window closed.
- **Keep its window closed**: one click on the page's note, or in the same menu. It is Docker Desktop's
  own setting ("Open Docker Dashboard when Docker Desktop starts"), so it holds when Windows starts too.
- **Start with Windows** (Docker Desktop's setting) or **with Switchyard** (Switchyard's own).

Docker Desktop has to stay installed: it brings the engine. Its settings are read and written through
the pipe its own window uses while it runs, and in `settings-store.json` while it does not. Docker does
not describe either, so a setting that cannot be read is shown as unknown, never guessed.

Another engine can be chosen from the same menu: every Docker context that is a named pipe, a socket or
plain TCP. Contexts over ssh or TLS are listed and cannot be chosen yet.

## How it works

- **The engine is asked directly** (`engine.ts`), over the named pipe it listens on. An answer takes
  milliseconds where starting `docker.exe` takes a quarter of a second. Bun's `fetch` and `node:http`
  cannot open a Windows pipe, so the little of HTTP the engine speaks is written out there. The docker
  command (`cli.ts`) is used for compose, builds and Docker Desktop itself.
- **The state follows events** (`service.ts`). The first question opens the engine's event stream; each
  event reads again only the list it is about. `GET /docker/state?have=containers:12,images:3&wait=1`
  is held until something is newer than what the caller has, and answers with only that. Ninety seconds
  after the last question nothing is listened to any more.
- **Slow things are done aside.** Docker needs up to twenty seconds to measure volumes and disk use on
  a computer with a lot in it: the lists are there at once and the sizes come in later.
- **Figures** (`stats.ts`) are one stream for each running container, only while somebody looks, and the
  last two minutes are kept.
- **What takes long is a job** (`jobs.ts`): pulls, builds, stacks, clean-ups, backups. A job belongs to
  the daemon and goes on when the window is closed. It says how far it is and can be stopped.
- **Logs** (`logs.ts`) follow many containers at once, merged by time, over restarts. **Terminals**
  (`exec.ts`) end the shell in the container when they are closed; closing the connection alone leaves
  it running. **Files** (`files.ts`) are read in the container, or through the engine's archive when it
  has no shell or does not run. A volume no container uses is read through a small helper container that
  has no network, is never listed and is removed when it has been idle.
- **Stacks** (`stacks.ts`) are known from the labels compose puts on containers, and remembered in
  `~/.switchyard/docker.json`, so a stack is still listed, and can be brought up, after "down" took its
  containers away. A compose file is checked by compose before it is saved, and the text from before is
  kept in `~/.switchyard/docker/compose-backups`.
- **Secrets.** Environment values whose name or content looks like a password, a key or a token are
  marked; the page shows them only when asked to. Registry logins are read where docker keeps them, for
  the one pull or push that needs them, and are never kept or logged.

Everything under `/docker/` answers the desktop app alone (`ownerOnly` in `src/peer.ts`), reading
included.

## For agents

The `docker` part of the `switchyard-tools` server. Any program that speaks MCP can have only this part:
`switchyard tools mcp --only docker`.

| Tool | Risk | What it does |
| --- | --- | --- |
| `docker` | observe | `status`, `containers`, `stacks`, `images`, `volumes`, `networks`, `inspect`, `logs` (a container or a whole stack), `stats`, `top`, `events`, `disk`, `builds`, `why`, `jobs`, `job`, `search` |
| `docker_control` | act | `start`, `stop`, `restart` a container or a stack; `pause`, `unpause`, `kill`; `start_docker` |
| `docker_compose` | act, asks first | `up`, `pull`, `build`, `recreate`, `scale` a stack from its compose file |
| `docker_exec` | act, asks first | Runs a command in a container and gives its code and output |
| `docker_run` | act, asks first | Makes a container from an image and starts it |
| `docker_image` | act | `pull`, `tag`, `scan` |
| `docker_build` | act, asks first | Builds an image from a Dockerfile in the project |
| `docker_push` | outward, asks first | Sends an image to its registry |
| `docker_files` | observe; writing act | `list`, `read`, `write`, `copy_out`, `copy_in`, in a container or a volume |
| `docker_volume` | act; replacing system | `create`, `backup`, `restore`, `clone` |
| `docker_remove` | system | A container, image, volume, network or stack; or `stopped_containers`, `untagged_images`, `unused_images`, `build_cache`, `unused_networks` |

```
docker { action: "why", name: "checkout-api-1" }        state, health, exit code, what it waits for, its last lines
docker { action: "logs", stack: "shop", since: "10m", contains: "error" }
docker_exec { name: "shop-db-1", command: ["psql", "-U", "app", "-c", "select count(*) from orders"] }
docker_volume { action: "backup", name: "shop_pgdata" }  before a migration
docker_run { image: "postgres:17-alpine", name: "scratch-db", ports: ["5433:5432"], remove: true }
```

- They ask the same routes as the page (`DockerService.handle`), so there is one way things are done.
  A job an agent starts carries its name, and the page shows it.
- Files of this computer are read from and written to the caller's own project only, and only its
  folders can be mounted into a container. That holds inside containers too: a path that leads, by a
  link or a mount, to a folder of this computer outside the project is refused. Ports are opened to this computer, not to the network,
  unless the call names an address.
- What looks like a secret is hidden in inspections, logs, files and the output of commands.
- `docker_exec`, `docker_run`, `docker_compose` and `docker_build` run programs as freely as a shell does:
  they ask the user first until a rule allows them, and they follow what was set for the agent's own
  shell. That is why bringing a stack up is a tool apart from starting and stopping one, and why a push
  is one apart from a build: what the user allows is remembered for a tool. The kill switch stops the jobs agents started; the user's go on.

"Ask an agent" on the page works the other way round: it opens a new task with what an agent needs to
find out why a container or a stack fails (`brief.ts`), in the folder of its compose file.

## Working on it

```
DEMO=1 bun dev/ui-dev.ts            the page with a made-up Docker that reacts (dev/demo-docker.ts); open /index.html#docker
                                    ?docker=stopped, starting, missing, unreachable, empty, slow or error chooses a state
DOCKER=live DEMO=1 bun dev/ui-dev.ts   the page on this computer's real Docker: a stop there really stops a container
bun dev/look.ts <url> click:… shot:…   clicks through a page and takes pictures; for pages that wait for news, where dev/shot.ts does not end
bun test tests/docker*.test.ts      on a made-up engine (tests/docker-fake.ts)
DOCKER_LIVE=1 bun test tests/docker*.test.ts   also on the real one, with containers of its own that it removes
```

A trap in the tests: after `await expect(promise).rejects.toThrow()` on a promise that waited for a socket,
bun 1.3.11 ends with a segmentation fault once every test has passed. Use `failure()` from `tests/docker-fake.ts`.

## Not built

- Kubernetes, extensions, Docker's model runner and its AI: Docker Desktop has them, this page does not.
- Contexts over ssh and TLS.
- Making Docker's disk file smaller. The page says how much larger the file is than what is in it; Windows
  gives the difference back only when the file is compacted, which needs Docker stopped and an administrator.
- An engine without Docker Desktop. The service speaks to any engine it is pointed at, but installing and
  looking after one in WSL is not part of it.
