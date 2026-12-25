// What is inside a made-up container of dev/demo-docker.ts: what it logs, its files, and a small
// shell to try the terminal with. Everything is invented and nothing is run.
import type { ProcessRow } from "../src/docker/types";
import { DAY, HOUR, type LogStyle } from "./demo-docker-data";

export type Random = () => number;
const pick = <T,>(random: Random, list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
const whole = (random: Random, from: number, to: number) => Math.floor(from + random() * (to - from + 1));

// ---------------- logs ----------------

export interface Said { err: boolean; text: string }
const out = (text: string): Said[] => [{ err: false, text }];
const err = (...lines: string[]): Said[] => lines.map((text) => ({ err: true, text }));

/** How long a service of each kind is quiet between two things it says. */
export const PACE_MS: Record<LogStyle, number> = { access: 900, json: 700, python: 1300, java: 1700, postgres: 9000, redis: 14_000, logfmt: 4000, colour: 2600, plain: 6000 };

const PATHS = ["/", "/cart", "/products/8812", "/products?category=lamps&page=3", "/api/v2/search?q=desk+lamp&limit=24", "/checkout/address", "/assets/app-4f1c9.js", "/assets/theme-9d02.css", "/healthz", "/api/v2/orders/48213", "/images/large/8812-front.webp"] as const;
const dash = (at: number) => new Date(at).toISOString();
const spaced = (at: number) => dash(at).replace("T", " ").replace("Z", "");

/** One thing a service says at a moment: a line, or a stack trace over several. */
export function saying(style: LogStyle, at: number, random: Random): Said[] {
  const chance = random();
  const status = chance < 0.03 ? 502 : chance < 0.09 ? 404 : chance < 0.15 ? 304 : 200;
  const ms = status === 502 ? whole(random, 9000, 10_002) : whole(random, 2, 240);
  switch (style) {
    case "access": {
      const [, day, month, year, clock] = /\w+, (\d+) (\w+) (\d+) ([\d:]+)/.exec(new Date(at).toUTCString())!;
      return out(`172.20.0.${whole(random, 2, 9)} - - [${day}/${month}/${year}:${clock} +0000] "${chance > 0.9 ? "POST" : "GET"} ${pick(random, PATHS)} HTTP/1.1" ${status} ${status === 304 ? 0 : whole(random, 180, 48_000)} "-" "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" ${(ms / 1000).toFixed(3)}`);
    }
    case "json": {
      if (chance < 0.02) return err(JSON.stringify({ level: "error", time: dash(at), msg: "payment provider did not answer", orderId: whole(random, 48_000, 49_000), attempt: 3, err: { type: "TimeoutError", message: "no answer within 10000 ms", stack: "TimeoutError: no answer within 10000 ms\n    at Timeout.<anonymous> (/app/dist/payments/client.js:88:19)\n    at process.processTimers (node:internal/timers:523:7)" } }));
      if (chance < 0.07) return out(JSON.stringify({ level: "warn", time: dash(at), msg: "slow query", ms: whole(random, 480, 2100), sql: "select * from orders where customer_id = $1 order by created_at desc" }));
      if (chance < 0.3) return out(JSON.stringify({ level: "debug", time: dash(at), msg: "cache hit", key: `product:${whole(random, 100, 9999)}` }));
      if (chance < 0.5) return out(JSON.stringify({ level: "info", time: dash(at), msg: "job done", queue: pick(random, ["orders", "emails", "refunds"]), id: whole(random, 90_000, 99_999), ms }));
      return out(JSON.stringify({ level: "info", time: dash(at), msg: "request completed", req: { method: "GET", url: pick(random, PATHS) }, res: { status }, ms }));
    }
    case "python": {
      const head = `${spaced(at).replace(".", ",")}`;
      if (chance < 0.015) return err(`${head} ERROR etl.source: could not read page ${whole(random, 2, 40)}`, "Traceback (most recent call last):", '  File "/srv/app/etl/source.py", line 142, in pages', "    yield self.client.get(url, timeout=30).json()", '  File "/usr/local/lib/python3.12/site-packages/httpx/_client.py", line 1054, in get', "    return self.request(", "httpx.ReadTimeout: The read operation timed out");
      if (chance < 0.06) return err(`${head} WARNING etl.source: retrying in ${whole(random, 2, 30)} s (attempt ${whole(random, 2, 4)} of 5)`);
      return out(`${head} INFO ${pick(random, ["etl.extract: fetched 500 rows", "etl.sink: wrote part-0" + whole(random, 100, 999) + ".parquet (4.2 MB)", "app.index: 500 documents, " + whole(random, 80, 600) + " ms", "app.api: GET /search?q=lamp 200"])}`);
    }
    case "java": {
      const head = (level: string, thread: string, where: string) => `${dash(at)} ${level.padStart(5)} 1 --- [${thread.padStart(15)}] ${where.padEnd(40)} : `;
      if (chance < 0.03) return err(`${head("ERROR", `nio-8443-exec-${whole(random, 1, 9)}`, "c.e.billing.web.InvoiceController")}Could not issue invoice INV-${whole(random, 10_000, 10_999)}`, "java.lang.IllegalStateException: the ledger is locked for closing", "\tat com.example.billing.ledger.Ledger.append(Ledger.java:214)", "\tat com.example.billing.invoice.InvoiceService.issue(InvoiceService.java:97)", "\tat com.example.billing.web.InvoiceController.create(InvoiceController.java:51)", "\tat java.base/java.lang.Thread.run(Thread.java:1583)", "Caused by: java.sql.SQLTransientException: lock wait timeout exceeded", "\tat org.postgresql.jdbc.PgStatement.execute(PgStatement.java:498)", "\t... 41 more");
      if (chance < 0.14) return out(`${head("WARN", "GC-monitor", "c.e.billing.health.MemoryWatch")}Heap is ${whole(random, 91, 99)}% full after collection, pause ${whole(random, 180, 900)} ms`);
      return out(`${head(chance < 0.25 ? "DEBUG" : "INFO", `nio-8443-exec-${whole(random, 1, 9)}`, "c.e.billing.invoice.InvoiceService")}Invoice INV-${whole(random, 10_000, 10_999)} issued in ${ms} ms`);
    }
    case "postgres": {
      const head = `${spaced(at)} UTC [${whole(random, 40, 900)}] `;
      if (chance < 0.06) return err(`${head}ERROR:  duplicate key value violates unique constraint "orders_idempotency_key_key"`, `${head}DETAIL:  Key (idempotency_key)=(c1f0-${whole(random, 1000, 9999)}) already exists.`, `${head}STATEMENT:  insert into orders (customer_id, idempotency_key) values ($1, $2)`);
      return err(chance < 0.5 ? `${head}LOG:  checkpoint starting: time` : `${head}LOG:  checkpoint complete: wrote ${whole(random, 12, 900)} buffers (0.${whole(random, 1, 9)}%); 0 WAL file(s) added, 0 removed, 1 recycled; write=${(random() * 9).toFixed(3)} s, sync=0.012 s`);
    }
    case "redis": {
      const [, day, month, year, clock] = /\w+, (\d+) (\w+) (\d+) ([\d:]+)/.exec(new Date(at).toUTCString())!;
      return out(`1:M ${day} ${month} ${year} ${clock}.${String(at % 1000).padStart(3, "0")} ${chance < 0.04 ? "# WARNING Memory overcommit must be enabled! Without it, a background save may fail under low memory condition." : chance < 0.5 ? `* ${whole(random, 10, 400)} changes in 60 seconds. Saving...` : "* Background saving terminated with success"}`);
    }
    case "logfmt": {
      const level = chance < 0.03 ? "error" : chance < 0.12 ? "warn" : "info";
      const line = level === "error" ? 'component=notifier msg="Error sending alerts" err="context deadline exceeded" alertmanager=http://alertmanager:9093' : level === "warn" ? 'component="scrape manager" scrape_pool=billing msg="Scrape failed" target=http://billing-api:8443/metrics' : pick(random, ['component=tsdb msg="Head GC completed" duration=48.2ms', 'component=tsdb msg="write block" mint=1766620800000 maxt=1766628000000 duration=1.94s', 'logger=context userId=1 msg="Request Completed" method=GET path=/api/ds/query status=200 duration=31ms', 'component=table-manager msg="uploading tables" index=boltdb-shipper']);
      return (level === "info" ? out : err)(`ts=${dash(at)} level=${level} ${line}`);
    }
    case "colour": {
      const clock = `\x1b[2m${dash(at).slice(11, 19)}\x1b[0m`;
      if (chance < 0.05) return err(`${clock} \x1b[41;97m ERROR \x1b[0m \x1b[31mCannot read properties of undefined (reading 'price')\x1b[0m`, "    at \x1b[36mCartRow\x1b[0m (\x1b[2msrc/cart/CartRow.tsx:31:22\x1b[0m)", "    at renderWithHooks (\x1b[2mreact-dom.development.js:16305:18\x1b[0m)");
      if (chance < 0.14) return out(`${clock} \x1b[33mwarn\x1b[0m  Image with src "/images/hero.webp" has no \x1b[1mwidth\x1b[0m`);
      if (chance < 0.3) return out(`${clock} \x1b[32m✓\x1b[0m Compiled \x1b[1m/checkout\x1b[0m in \x1b[36m${whole(random, 80, 900)}ms\x1b[0m`);
      return out(`${clock} \x1b[35mGET\x1b[0m ${pick(random, PATHS)} \x1b[${status >= 500 ? 31 : status >= 400 ? 33 : 32}m${status}\x1b[0m in ${ms}ms`);
    }
    case "plain":
      return out(pick(random, ["checked, nothing to do", "ready to accept connections", `processed ${whole(random, 3, 900)} entries`, "running (12m03s), 50/50 VUs, 18233 complete and 0 interrupted iterations", "Note: a page wider than the window, to see how a long line is shown: " + "lorem ipsum dolor sit amet ".repeat(12).trim()]));
  }
}

/** The end of the log of what ended badly: why. */
export function lastWords(service: string, at: number): Said[] {
  if (service === "webhook-dispatcher") return err(`${spaced(at)} ERROR dispatcher: could not start`, "Traceback (most recent call last):", '  File "<frozen runpy>", line 198, in _run_module_as_main', '  File "/srv/dispatcher/__main__.py", line 23, in <module>', "    main()", '  File "/srv/dispatcher/config.py", line 41, in load', '    retry_limit=int(os.environ["RETRY_LIMIT"]),', '  File "<frozen os>", line 685, in __getitem__', "KeyError: 'RETRY_LIMIT'");
  if (service === "ledger-import") return err('Exception in thread "main" java.nio.file.NoSuchFileException: /inbox/bank-statement.csv', "\tat java.base/sun.nio.fs.UnixException.translateToIOException(UnixException.java:92)", "\tat com.example.billing.imports.StatementReader.open(StatementReader.java:38)", "\tat com.example.billing.imports.Import.main(Import.java:27)");
  if (service === "opensearch-node-1") return err(`[${dash(at).slice(0, 23)}][ERROR][o.o.b.OpenSearchUncaughtExceptionHandler] fatal error in thread [opensearch[node-1][write][T#4]], exiting`, "java.lang.OutOfMemoryError: Java heap space", "\tat org.apache.lucene.util.fst.BytesStore.writeByte(BytesStore.java:89)", "\tat org.apache.lucene.codecs.lucene90.Lucene90PostingsWriter.finishTerm(Lucene90PostingsWriter.java:421)");
  return out("done");
}

// ---------------- files ----------------

export interface Node { kind: "file" | "folder" | "link" | "other"; mode: string; modifiedAt: number; text: string; /** Its size when it is not the text's: something that is not text. */ bytes?: number; link: string; children: Map<string, Node> }
export const folder = (children: Record<string, Node> = {}, mode = "rwxr-xr-x"): Node => ({ kind: "folder", mode, modifiedAt: Date.now() - 6 * DAY, text: "", link: "", children: new Map(Object.entries(children)) });
export const file = (text: string, mode = "rw-r--r--"): Node => ({ kind: "file", mode, modifiedAt: Date.now() - 5 * HOUR, text, link: "", children: new Map() });
const binary = (bytes: number, mode = "rwxr-xr-x"): Node => ({ ...file("", mode), bytes, modifiedAt: Date.now() - 40 * DAY });
const link = (to: string): Node => ({ kind: "link", mode: "rwxrwxrwx", modifiedAt: Date.now() - 40 * DAY, text: "", link: to, children: new Map() });
export const sizeOf = (node: Node): number => node.bytes ?? (node.kind === "file" ? Buffer.byteLength(node.text) : 0);

/** Everything a container holds. `workdir` has the program; `more` is what is mounted, by its place. */
export function containerFiles(host: string, workdir: string): Node {
  const program = folder({
    "package.json": file(`{\n  "name": "made-up-service",\n  "version": "2.14.0",\n  "private": true,\n  "scripts": {\n    "start": "node dist/server.js",\n    "db:migrate": "node dist/migrate.js"\n  }\n}\n`),
    "README.md": file("# A made-up service\n\nNothing here is real: this file belongs to the interface's dev server.\n"),
    ".env.example": file("DATABASE_URL=\nREDIS_URL=\nLOG_LEVEL=info\n"),
    dist: folder({ "server.js": file(`import { createServer } from "node:http";\n\nconst port = Number(process.env.PORT ?? 4000);\n\ncreateServer((req, res) => {\n  if (req.url === "/healthz") return res.end("ok");\n  res.statusCode = 404;\n  res.end("not found");\n}).listen(port, () => console.log(\`listening on \${port}\`));\n`), "server.js.map": file(`{"version":3,"sources":["../src/server.ts"],"mappings":"${"AAAA;".repeat(900)}"}\n`) }),
    // More than a list shows at once.
    node_modules: folder(Object.fromEntries(Array.from({ length: 2600 }, (_, n) => [`made-up-package-${String(n + 1).padStart(4, "0")}`, folder({ "index.js": file("module.exports = {};\n") })]))),
    "file with spaces and a ünïcode näme.txt": file("Names like this one exist too.\n"),
  });
  const root = folder({
    app: folder(), bin: folder({ busybox: binary(824_984), sh: link("/bin/busybox"), ls: link("/bin/busybox"), cat: link("/bin/busybox") }), dev: folder({ null: { ...file("", "rw-rw-rw-"), kind: "other" } }),
    etc: folder({ hostname: file(`${host}\n`), hosts: file(`127.0.0.1\tlocalhost\n172.20.0.5\t${host}\n`), "os-release": file('NAME="Alpine Linux"\nID=alpine\nVERSION_ID=3.20.3\nPRETTY_NAME="Alpine Linux v3.20"\n'), passwd: file("root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1000::/home/node:/bin/sh\n"), shadow: file("root:*::0:::::\n", "rw-r-----"), ssl: folder({ certs: folder() }) }),
    home: folder({ node: folder() }), proc: folder(), root: folder({ ".ash_history": file("ls -la\ncat /etc/hosts\n", "rw-------") }, "rwx------"), tmp: folder({}, "rwxrwxrwx"),
    usr: folder({ bin: folder({ node: binary(98_213_440), env: link("/bin/busybox") }), local: folder({ bin: folder() }) }),
    var: folder({ log: folder({ "app.log": file(Array.from({ length: 9000 }, (_, n) => `line ${n + 1}: something happened and was written down here`).join("\n") + "\n"), "app.log.1.gz": binary(48_211, "rw-r--r--") }), lib: folder(), www: link("/app") }),
  });
  if (workdir === "/") for (const [name, node] of program.children) root.children.get("app")!.children.set(name, node);
  else mount(root, workdir, program);
  return root;
}

/** What a volume holds. */
export const volumeFiles = (name: string): Node => /postgres|metadata-db/.test(name)
  ? folder({ PG_VERSION: file("16\n", "rw-------"), "postgresql.conf": file("listen_addresses = '*'\nmax_connections = 100\nshared_buffers = 128MB\n", "rw-------"), "postmaster.pid": file("1\n/var/lib/postgresql/data\n", "rw-------"), base: folder({ "1": folder({ "112": binary(8192, "rw-------"), "1255": binary(794_624, "rw-------") }, "rwx------"), "16384": folder({ "2619": binary(262_144, "rw-------") }, "rwx------") }, "rwx------"), pg_wal: folder({ "000000010000000000000001": binary(16_777_216, "rw-------") }, "rwx------") }, "rwx------")
  : folder({ "README.txt": file("Files of a made-up volume.\n"), "index.db": binary(1_204_224, "rw-r--r--"), exports: folder({ "orders.csv": file(`id,customer,total\n${Array.from({ length: 400 }, (_, n) => `${48_000 + n},${1000 + ((n * 37) % 400)},${(((n * 7919) % 20_000) / 100).toFixed(2)}`).join("\n")}\n`), "settings.json": file('{\n  "currency": "EUR",\n  "rounding": "half-even"\n}\n') }), current: link("exports"), "lost+found": folder({}, "rwx------") });

/** Puts something at a place, with the folders above it. */
export function mount(root: Node, path: string, node: Node): void {
  const parts = split(path);
  const name = parts.pop();
  if (!name) return;
  let at = root;
  for (const part of parts) { const next = at.children.get(part) ?? folder(); at.children.set(part, next); at = next; }
  at.children.set(name, node);
}

export const split = (path: string): string[] => path.split("/").reduce<string[]>((parts, part) => { if (part === "..") parts.pop(); else if (part && part !== ".") parts.push(part); return parts; }, []);
export const clean = (path: string): string => `/${split(path).join("/")}`;

/** The thing at a path, links followed; undefined when there is none. */
export function find(root: Node, path: string, last = true, depth = 0): Node | undefined {
  let at: Node | undefined = root;
  const parts = split(path);
  for (const [index, part] of parts.entries()) {
    const next: Node | undefined = at?.children.get(part);
    const here = parts.slice(0, index).join("/");
    at = next?.kind === "link" && (last || index < parts.length - 1) && depth < 8 ? find(root, next.link.startsWith("/") ? next.link : `${here}/${next.link}`, true, depth + 1) : next;
    if (!at) return undefined;
  }
  return at;
}

export const processes = (command: string, random: Random): ProcessRow[] => [
  { pid: "1", user: "root", cpu: "0.0", memory: "0.1", time: "0:00", command: "/sbin/docker-init -- " + command },
  { pid: "7", user: "node", cpu: (random() * 9).toFixed(1), memory: "2.4", time: "3:41", command },
  ...Array.from({ length: 3 }, (_, n) => ({ pid: String(23 + n * 7), user: "node", cpu: (random() * 4).toFixed(1), memory: "0.6", time: `0:1${n}`, command: `${command.split(" ")[0]} (child ${n + 1})` })),
];

// ---------------- a shell ----------------

/** The other end of a terminal: it draws a prompt, repeats what is typed, and knows a dozen commands. */
export class Shell {
  private line = "";
  private cwd: string;
  private past: string[] = [];
  private back = 0;
  private code = 0;
  constructor(private readonly root: Node, private readonly about: { host: string; user: string; env: string[]; cwd: string; command: string }, private readonly say: (text: string) => void, private readonly end: (code: number) => void) {
    this.cwd = find(root, about.cwd) ? about.cwd : "/";
    this.prompt();
  }

  private prompt(): void { this.say(`\x1b[1;32m${this.about.user}@${this.about.host}\x1b[0m:\x1b[1;34m${this.cwd}\x1b[0m${this.about.user === "root" ? "#" : "$"} `); }

  write(data: string): void {
    // Keys that are not letters come as an escape and some more; pasted text comes as many letters at once.
    for (const key of data.match(/\x1b\[[\d;]*[A-Za-z~]|\x1bO[A-Z]|[\s\S]/gu) ?? []) this.key(key);
  }

  private key(key: string): void {
    if (key === "\r" || key === "\n") { this.say("\r\n"); this.run(this.line.trim()); return; }
    if (key === "\x7f" || key === "\b") { if (this.line) { this.line = [...this.line].slice(0, -1).join(""); this.say("\b \b"); } return; }
    if (key === "\x03") { this.line = ""; this.say("^C\r\n"); this.prompt(); return; }
    if (key === "\x04") { if (!this.line) { this.say("exit\r\n"); this.end(this.code); } return; }
    if (key === "\x0c") { this.say("\x1b[H\x1b[2J"); this.prompt(); this.say(this.line); return; }
    if (key === "\t") return this.complete();
    if (key === "\x1b[A" || key === "\x1b[B" || key === "\x1bOA" || key === "\x1bOB") {
      this.back = Math.max(0, Math.min(this.past.length, this.back + (key.endsWith("A") ? 1 : -1)));
      this.say("\b \b".repeat(this.line.length));
      this.line = this.back ? this.past[this.past.length - this.back]! : "";
      this.say(this.line);
      return;
    }
    if (key < " " || key.startsWith("\x1b")) return;
    this.line += key;
    this.say(key);
  }

  private at(path: string): string { return clean(path.startsWith("/") ? path : `${this.cwd}/${path}`); }

  private complete(): void {
    const word = /\S*$/.exec(this.line)![0];
    const [, before = "", begin = ""] = /^(.*\/)?([^/]*)$/.exec(word) ?? [];
    const found = [...(find(this.root, this.at(before || ".")) ?? this.root).children].filter(([name]) => name.startsWith(begin));
    if (!found.length) return;
    // With several it goes as far as they are the same.
    let same = found[0]![0];
    for (const [name] of found) while (!name.startsWith(same)) same = same.slice(0, -1);
    const rest = same.slice(begin.length) + (found.length > 1 ? "" : found[0]![1].kind === "folder" ? "/" : " ");
    this.line += rest;
    this.say(rest);
  }

  private run(text: string): void {
    this.line = "";
    this.back = 0;
    if (text) this.past.push(text);
    const [name = "", ...args] = text.split(/\s+/);
    const paths = args.filter((arg) => !arg.startsWith("-"));
    const flags = args.filter((arg) => arg.startsWith("-")).join("");
    const lines: string[] = [];
    this.code = 0;
    const fail = (words: string, code = 1) => { lines.push(words); this.code = code; };
    switch (name) {
      case "": break;
      case "help": lines.push("A made-up shell. It knows: ls cat cd pwd env echo whoami hostname ps date uname seq clear exit"); break;
      case "pwd": lines.push(this.cwd); break;
      case "whoami": lines.push(this.about.user); break;
      case "hostname": lines.push(this.about.host); break;
      case "uname": lines.push(flags.includes("a") ? `Linux ${this.about.host} 6.6.87.2-made-up #1 SMP x86_64 Linux` : "Linux"); break;
      case "date": lines.push(new Date().toUTCString()); break;
      case "echo": lines.push(args.join(" ").replace(/^(["'])(.*)\1$/, "$2")); break;
      case "env": case "printenv": lines.push(...this.about.env, `HOSTNAME=${this.about.host}`, `PWD=${this.cwd}`, "TERM=xterm-256color"); break;
      case "ps": lines.push("PID   USER     TIME  COMMAND", `    1 root      3:41 ${this.about.command}`, "   77 root      0:00 sh", "   84 root      0:00 ps"); break;
      case "seq": lines.push(...Array.from({ length: Math.min(20_000, Number(args[0]) || 0) }, (_, n) => String(n + 1))); break;
      case "clear": this.say("\x1b[H\x1b[2J"); break;
      case "exit": return this.end(Number(args[0] ?? 0) || 0);
      case "cd": {
        const to = this.at(paths[0] ?? "/root");
        const node = find(this.root, to);
        if (!node) fail(`sh: cd: can't cd to ${paths[0]}: No such file or directory`, 2); else if (node.kind !== "folder") fail(`sh: cd: can't cd to ${paths[0]}: Not a directory`, 2); else this.cwd = to;
        break;
      }
      case "cat":
        for (const path of paths) {
          const node = find(this.root, this.at(path));
          if (!node) fail(`cat: can't open '${path}': No such file or directory`); else if (node.kind === "folder") fail(`cat: read error: Is a directory`); else lines.push(...(node.bytes !== undefined ? ["\x7fELF\u0002\u0001\u0001 (not text)"] : node.text.replace(/\n$/, "").split("\n")));
        }
        break;
      case "ls": {
        const node = find(this.root, this.at(paths[0] ?? "."));
        if (!node) { fail(`ls: ${paths[0]}: No such file or directory`); break; }
        const rows = node.kind === "folder" ? [...node.children].filter(([entry]) => flags.includes("a") || !entry.startsWith(".")).sort(([a], [b]) => a.localeCompare(b)) : [[paths[0]!, node] as const];
        const shown = ([entry, one]: readonly [string, Node]) => (one.kind === "folder" ? `\x1b[1;34m${entry}\x1b[0m` : one.kind === "link" ? `\x1b[1;36m${entry}\x1b[0m` : one.mode.includes("x") ? `\x1b[1;32m${entry}\x1b[0m` : entry);
        if (flags.includes("l")) lines.push(`total ${rows.length}`, ...rows.map((row) => `${row[1].kind === "folder" ? "d" : row[1].kind === "link" ? "l" : "-"}${row[1].mode}    1 root     root     ${String(sizeOf(row[1])).padStart(9)} ${new Date(row[1].modifiedAt).toUTCString().slice(5, 16)} ${shown(row)}${row[1].link ? ` -> ${row[1].link}` : ""}`));
        else if (rows.length) lines.push(rows.map(shown).join("  "));
        break;
      }
      default: fail(`sh: ${name}: not found`, 127);
    }
    if (lines.length) this.say(`${lines.join("\r\n")}\r\n`);
    this.prompt();
  }
}
