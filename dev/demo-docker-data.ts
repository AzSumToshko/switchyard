// The made-up facts behind dev/demo-docker.ts: stacks and what is in them, images, volumes,
// networks, builds. Every name, address and password here is invented. What follows from the facts
// (rows, compose files, sizes on the disk) is worked out, so it always agrees.
import { createHash } from "node:crypto";
import type { ContainerRow, Health, RunSpec } from "../src/docker/types";

export const MB = 1e6;
export const GB = 1e9;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The same id for the same words on every start, so a picture of the page can be compared with an older one. */
export const hex = (words: string): string => createHash("sha256").update(words).digest("hex");
/** A number from 0 to 1 that belongs to these words. */
export const lot = (words: string): number => parseInt(hex(words).slice(0, 8), 16) / 0xffffffff;

/** How a container's figures move. */
export type Load = "idle" | "web" | "api" | "worker" | "database" | "cache" | "metrics" | "full";
/** What its log looks like. */
export type LogStyle = "access" | "json" | "python" | "java" | "postgres" | "redis" | "logfmt" | "colour" | "plain";

export interface ServiceFact {
  name: string;
  image: string;
  command?: string;
  /** "8080:80", "127.0.0.1:5433:5432", "514:514/udp"; "9000" is only exposed. */
  ports?: string[];
  env?: Record<string, string>;
  /** A name is a volume of the stack, "" one that Docker names itself, "tmpfs" memory, anything with a slash a folder. */
  mounts?: [source: string, target: string, locked?: true][];
  networks?: string[];
  needs?: Record<string, "started" | "healthy" | "completed">;
  /** The command that tells whether it is well. */
  test?: string;
  restart?: RunSpec["restart"];
  /** The memory it may use and usually uses, in MB. */
  limit?: number;
  mem?: number;
  load?: Load;
  log?: LogStyle;
  replicas?: number;
  /** It is brought up only when this is asked for. */
  profile?: string;
  /** How it is when the demo begins: a number is the code it ended with. */
  is?: "running" | "paused" | "restarting" | "created" | number;
  health?: Health;
  oom?: boolean;
  /** What happens to it a while after it is started: seconds, and the code it ends with. */
  fate?: { after: number; code: number; oom?: boolean };
  /** It began (or ended) this long ago, in hours. */
  ago?: number;
  restarts?: number;
  /** It still runs from an image whose name has since gone to a newer one. */
  outdated?: boolean;
  tty?: boolean;
}

export interface StackFact {
  name: string;
  about: string;
  folder: string;
  files: string[];
  /** Its compose file is not there any more. */
  missing?: boolean;
  /** Its containers are gone; only its files are known. */
  down?: boolean;
  /** Networks other than the default one; internal ones reach nothing outside. */
  networks?: { name: string; internal?: boolean }[];
  /** How its services are when nothing else is said of them. */
  is: "running" | number;
  ago: number;
  services: ServiceFact[];
}

const etl = "warehouse/etl:2025.11";
const airflow = "apache/airflow:2.10.2-python3.12";
const once = (code: number, after = 4) => ({ is: code, fate: { after, code }, restart: "no" as const });

export const STACKS: StackFact[] = [
  {
    name: "checkout-platform", about: "The shop's checkout, for working on it locally.", folder: "C:\\Users\\dev\\Projects\\checkout-platform", files: ["compose.yaml", "compose.override.yaml"], is: "running", ago: 147,
    networks: [{ name: "frontend" }, { name: "backend", internal: true }],
    services: [
      { name: "web", image: "checkout/web:2.14.0", ports: ["8080:3000"], env: { NODE_ENV: "development", API_URL: "http://api:4000", PUBLIC_ORIGIN: "http://localhost:8080" }, mounts: [["C:\\Users\\dev\\Projects\\checkout-platform\\apps\\web\\src", "/app/src"]], networks: ["frontend"], needs: { api: "healthy" }, test: "wget -qO- http://127.0.0.1:3000/healthz", load: "web", log: "colour", mem: 184 },
      { name: "api", image: "checkout/api:2.14.0", command: "node dist/server.js", ports: ["4000:4000", "127.0.0.1:9229:9229"], env: { NODE_ENV: "development", DATABASE_URL: "postgres://checkout:made-up-password@postgres:5432/checkout", REDIS_URL: "redis://redis:6379/0", SESSION_SECRET: "made-up-session-secret", PAYMENT_PROVIDER: "sandbox", LOG_LEVEL: "debug" }, mounts: [["uploads", "/app/uploads"], ["C:\\Users\\dev\\Projects\\checkout-platform\\apps\\api\\src", "/app/src"]], networks: ["frontend", "backend"], needs: { postgres: "healthy", redis: "started", migrate: "completed" }, test: "curl -fsS http://127.0.0.1:4000/healthz", load: "api", log: "json", mem: 312, limit: 1024 },
      { name: "worker", image: "checkout/api:2.14.0", command: "node dist/worker.js --queues orders,emails,refunds", env: { NODE_ENV: "development", REDIS_URL: "redis://redis:6379/0", WORKER_CONCURRENCY: "8", MAIL_API_KEY: "made-up-mail-key" }, networks: ["backend"], needs: { redis: "started", migrate: "completed" }, load: "worker", log: "json", mem: 268, limit: 1024, ago: 21, restarts: 2 },
      { name: "postgres", image: "postgres:16-alpine", command: "postgres -c shared_buffers=256MB", ports: ["127.0.0.1:5432:5432"], env: { POSTGRES_USER: "checkout", POSTGRES_PASSWORD: "made-up-password", POSTGRES_DB: "checkout" }, mounts: [["postgres-data", "/var/lib/postgresql/data"]], networks: ["backend"], test: "pg_isready -U checkout", load: "database", log: "postgres", mem: 221 },
      { name: "redis", image: "redis:7.4-alpine", command: "redis-server --appendonly yes", ports: ["127.0.0.1:6379:6379"], mounts: [["redis-data", "/data"]], networks: ["backend"], load: "cache", log: "redis", mem: 14 },
      { name: "migrate", image: "checkout/api:2.14.0", command: "npm run db:migrate", env: { DATABASE_URL: "postgres://checkout:made-up-password@postgres:5432/checkout" }, networks: ["backend"], needs: { postgres: "healthy" }, log: "plain", ...once(0) },
      { name: "seed-catalog", profile: "seed", image: "checkout/api:2.14.0", command: "npm run db:seed -- --products 5000", networks: ["backend"], needs: { migrate: "completed" }, log: "plain", ...once(0, 6) },
    ],
  },
  {
    name: "observability", about: "Figures and logs of everything that runs here.", folder: "C:\\Users\\dev\\Projects\\observability", files: ["docker-compose.yml"], is: "running", ago: 620,
    services: [
      { name: "prometheus", image: "prom/prometheus:v2.54.1", command: "--config.file=/etc/prometheus/prometheus.yml --storage.tsdb.retention.time=15d", ports: ["9090:9090"], mounts: [["prometheus-data", "/prometheus"], ["C:\\Users\\dev\\Projects\\observability\\prometheus.yml", "/etc/prometheus/prometheus.yml", true]], test: "wget -qO- http://127.0.0.1:9090/-/healthy", load: "metrics", log: "logfmt", mem: 640 },
      { name: "grafana", image: "grafana/grafana:11.3.0", ports: ["3000:3000"], env: { GF_SECURITY_ADMIN_PASSWORD: "made-up-admin", GF_USERS_ALLOW_SIGN_UP: "false" }, mounts: [["grafana-data", "/var/lib/grafana"], ["C:\\Users\\dev\\Projects\\observability\\dashboards", "/etc/grafana/provisioning/dashboards", true]], needs: { prometheus: "healthy", loki: "started" }, test: "wget -qO- http://127.0.0.1:3000/api/health", load: "web", log: "logfmt", mem: 148 },
      { name: "loki", image: "grafana/loki:3.2.0", command: "-config.file=/etc/loki/local-config.yaml", ports: ["3100:3100"], mounts: [["loki-data", "/loki"]], load: "metrics", log: "logfmt", mem: 212 },
      { name: "alertmanager", image: "prom/alertmanager:v0.27.0", ports: ["9093:9093", "9094:9094/udp"], mounts: [["alertmanager-data", "/alertmanager"]], load: "idle", log: "logfmt", mem: 31 },
      { name: "provision", image: "alpine:3.20", command: "sh /provision.sh", mounts: [["C:\\Users\\dev\\Projects\\observability\\provision.sh", "/provision.sh", true]], needs: { grafana: "healthy" }, log: "plain", ...once(0) },
    ],
  },
  {
    name: "billing-suite", about: "Invoices, the ledger and what is told to other systems.", folder: "C:\\Users\\dev\\Projects\\billing-suite\\deploy\\local", files: ["docker-compose.yml"], is: "running", ago: 9,
    services: [
      { name: "api", image: "registry.example.com/billing/api:latest", command: "java -XX:MaxRAMPercentage=75 -jar /srv/billing-api.jar", ports: ["8443:8443", "9010"], env: { SPRING_PROFILES_ACTIVE: "local", DB_PASSWORD: "made-up-ledger-pass", JWT_SIGNING_KEY: "made-up-signing-key", JAVA_OPTS: "-Duser.timezone=UTC" }, needs: { postgres: "healthy" }, test: "curl -fsS http://127.0.0.1:8443/actuator/health", health: "unhealthy", load: "full", log: "java", mem: 493, limit: 512, outdated: true },
      { name: "postgres", image: "postgres:15-alpine", ports: ["127.0.0.1:5433:5432"], env: { POSTGRES_PASSWORD: "made-up-ledger-pass", POSTGRES_DB: "ledger" }, mounts: [["postgres-data", "/var/lib/postgresql/data"]], test: "pg_isready -U postgres", load: "database", log: "postgres", mem: 176 },
      { name: "webhook-dispatcher", image: "registry.example.com/billing/webhook-dispatcher:1.8.3", command: "python -m dispatcher", env: { TARGET_URL: "https://hooks.example.com/billing", SIGNING_SECRET: "made-up-hook-secret" }, needs: { api: "started" }, is: "restarting", restarts: 41, fate: { after: 3, code: 1 }, log: "python", ago: 0.004 },
      { name: "ledger-import", image: "registry.example.com/billing/api:latest", command: "java -jar /srv/billing-api.jar import --from /inbox", mounts: [["C:\\Users\\dev\\Projects\\billing-suite\\inbox", "/inbox", true]], needs: { postgres: "healthy" }, log: "java", ...once(1, 3), ago: 7.4 },
      { name: "invoice-renderer", image: "registry.example.com/billing/invoice-renderer:0.42.0-rc.3-build.20251118.1", mounts: [["invoices", "/out"]], log: "json", is: 143, ago: 8 },
      { name: "scheduler", image: "registry.example.com/billing/api:latest", command: "java -jar /srv/billing-api.jar schedule", needs: { postgres: "healthy" }, log: "java", is: 143, ago: 8 },
      { name: "web", image: "billing/web:5.1.0", ports: ["8444:80"], needs: { api: "healthy" }, log: "access", load: "web", is: 0, ago: 8 },
    ],
  },
  {
    name: "identity-gateway", about: "Signing in, in front of the other stacks.", folder: "C:\\Users\\dev\\Projects\\identity-gateway", files: ["compose.yaml"], is: "running", ago: 52,
    services: [
      { name: "proxy", image: "traefik:v3.1", command: "--providers.docker --entrypoints.web.address=:80 --entrypoints.websecure.address=:443", ports: ["80:80", "443:443", "127.0.0.1:8088:8080"], mounts: [["keys", "/certs", true]], needs: { sessions: "started", keygen: "completed" }, test: "traefik healthcheck --ping", load: "web", log: "access", mem: 61 },
      { name: "sessions", image: "valkey/valkey:8-alpine", mounts: [["sessions-data", "/data"]], load: "cache", log: "redis", mem: 9 },
      { name: "keygen", image: "alpine:3.20", command: "sh -c \"test -f /certs/local.key || openssl req -x509 -newkey rsa:2048 -nodes\"", mounts: [["keys", "/certs"]], log: "plain", ...once(0, 2) },
    ],
  },
  {
    name: "search-lab", about: "Trying out search over the catalogue: three nodes and what fills them.", folder: "C:\\Users\\dev\\Projects\\search-lab", files: ["docker-compose.yml"], is: 143, ago: 31,
    services: [
      ...[1, 2, 3].map((n): ServiceFact => ({ name: `opensearch-node-${n}`, image: "opensearchproject/opensearch:2.17.0", ...(n === 1 ? { ports: ["9200:9200", "9600"], is: 137, oom: true, fate: { after: 25, code: 137, oom: true }, mem: 1980 } : { mem: 1460 }), env: { "cluster.name": "search-lab", "node.name": `opensearch-node-${n}`, OPENSEARCH_JAVA_OPTS: "-Xms1g -Xmx1g", OPENSEARCH_INITIAL_ADMIN_PASSWORD: "made-up-Admin-1" }, mounts: [[`opensearch-data-${n}`, "/usr/share/opensearch/data"]], limit: 2048, load: "metrics", log: "java", test: "curl -fsS http://127.0.0.1:9200/_cluster/health" })),
      { name: "dashboards", image: "opensearchproject/opensearch-dashboards:2.17.0", ports: ["5601:5601"], needs: { "opensearch-node-1": "healthy" }, load: "web", log: "json", mem: 210 },
      { name: "indexer", image: "search-lab/indexer:dev", replicas: 3, env: { BATCH_SIZE: "500", KAFKA_BROKERS: "kafka:9092" }, needs: { "opensearch-node-1": "healthy", kafka: "started" }, load: "worker", log: "python", mem: 240 },
      { name: "embedder", image: "search-lab/embedder:dev-cuda", mounts: [["models", "/models"]], needs: { kafka: "started" }, load: "worker", log: "python", mem: 2200 },
      { name: "query-api", image: "search-lab/indexer:dev", command: "uvicorn app:api --host 0.0.0.0 --port 8000 --reload", ports: ["8000:8000"], mounts: [["C:\\Users\\dev\\Projects\\search-lab\\app", "/srv/app"]], needs: { "opensearch-node-1": "healthy" }, load: "api", log: "python", mem: 130 },
      { name: "kafka", image: "apache/kafka:3.8.0", ports: ["9092:9092"], mounts: [["kafka-data", "/var/lib/kafka/data"], ["", "/etc/kafka/secrets"]], load: "database", log: "java", mem: 580 },
    ],
  },
  {
    name: "data-warehouse-nightly-exports-and-reconciliation", about: "What runs at night: orders, customers and stock into the warehouse, then compared.",
    folder: "C:\\Users\\dev\\Documents\\Repositories\\internal-tools\\data-warehouse-nightly-exports-and-reconciliation\\deploy\\environments\\local-development", files: ["docker-compose.yml", "docker-compose.local-development.override.yml"], is: 0, ago: 13,
    services: [
      { name: "scheduler", image: airflow, command: "scheduler", needs: { "metadata-db": "healthy" }, mounts: [["airflow-logs", "/opt/airflow/logs"]], log: "python", load: "worker", mem: 340, is: 143 },
      { name: "webserver", image: airflow, command: "webserver", ports: ["8085:8080"], needs: { "metadata-db": "healthy", scheduler: "started" }, log: "access", load: "web", mem: 410, is: 143 },
      { name: "triggerer", image: airflow, command: "triggerer", needs: { "metadata-db": "healthy" }, log: "python", mem: 210, is: 143 },
      { name: "metadata-db", image: "postgres:16-alpine", env: { POSTGRES_PASSWORD: "made-up-airflow" }, mounts: [["metadata-db-data", "/var/lib/postgresql/data"]], test: "pg_isready", load: "database", log: "postgres", mem: 120 },
      { name: "clickhouse", image: "clickhouse/clickhouse-server:24.8", ports: ["8123:8123", "9440:9000"], mounts: [["clickhouse-data", "/var/lib/clickhouse"], ["lake", "/var/lib/lake"]], load: "database", log: "plain", mem: 890 },
      ...["orders", "customers", "stock"].map((what): ServiceFact => ({ name: `extract-${what}`, image: etl, command: `python -m etl.extract ${what} --since yesterday`, mounts: [["lake", "/lake"]], needs: { "metadata-db": "healthy" }, log: "python", ...once(0, 7) })),
      { name: "transform", image: etl, command: "python -m etl.transform", mounts: [["lake", "/lake"]], needs: { "extract-orders": "completed", "extract-customers": "completed", "extract-stock": "completed" }, log: "python", ...once(0, 5) },
      { name: "load", image: etl, command: "python -m etl.load --target clickhouse", mounts: [["lake", "/lake"]], needs: { transform: "completed", clickhouse: "started" }, log: "python", ...once(0, 5) },
      { name: "reconcile", image: etl, command: "python -m etl.reconcile --fail-over 0.1%", needs: { load: "completed" }, log: "python", ...once(0, 4) },
      { name: "report-mailer", image: etl, command: "python -m etl.mail", env: { SMTP_PASSWORD: "made-up-smtp" }, needs: { reconcile: "completed" }, log: "python", ...once(0, 2) },
    ],
  },
  {
    name: "legacy-reports", about: "", folder: "D:\\old-disk\\work\\2019\\legacy-reports", files: ["docker-compose.yml"], missing: true, is: 0, ago: 24 * 211,
    services: [
      { name: "web", image: "legacy-reports/web:php5.6", ports: ["8090:80"], needs: { db: "started" }, log: "access", load: "web" },
      { name: "db", image: "mysql:5.7", env: { MYSQL_ROOT_PASSWORD: "made-up-root" }, mounts: [["db-data", "/var/lib/mysql"]], log: "plain", load: "database" },
      { name: "cron", image: "busybox:1.36", command: "crond -f", log: "plain", is: 137 },
      { name: "pdf-renderer", image: "legacy-reports/web:php5.6", command: "php /srv/render.php", mounts: [["spool", "/spool"]], log: "plain" },
      { name: "ftp-bridge", image: "busybox:1.36", command: "tcpsvd -vE 0.0.0.0 21 ftpd /spool", ports: ["2121:21"], mounts: [["spool", "/spool", true]], log: "plain", is: 137 },
    ],
  },
  {
    name: "media-transcoder", about: "Turns uploaded clips into what a phone can play.", folder: "C:\\Users\\dev\\Projects\\media-transcoder", files: ["compose.yaml"], is: 143, ago: 24 * 12,
    services: [
      { name: "api", image: "media/worker:0.9.4", command: "serve --port 7000", ports: ["7000:7000"], needs: { queue: "healthy", storage: "started" }, load: "api", log: "json" },
      { name: "queue", image: "rabbitmq:3.13-management-alpine", ports: ["5672:5672", "15672:15672"], mounts: [["queue-data", "/var/lib/rabbitmq"]], test: "rabbitmq-diagnostics -q ping", load: "database", log: "plain", is: 0 },
      { name: "transcoder", image: "media/worker:0.9.4", command: "work transcode --threads 6", mounts: [["scratch", "/scratch"]], needs: { queue: "healthy" }, load: "worker", log: "json", is: 137 },
      { name: "thumbnailer", image: "media/worker:0.9.4", command: "work thumbnails", mounts: [["scratch", "/scratch"]], needs: { queue: "healthy" }, load: "worker", log: "json" },
      { name: "storage", image: "minio/minio:RELEASE.2025-09-07T16-13-09Z", command: "server /data --console-address :9001", ports: ["9001:9001", "9002:9000"], env: { MINIO_ROOT_USER: "demo", MINIO_ROOT_PASSWORD: "made-up-minio" }, mounts: [["", "/data"]], load: "database", log: "plain", is: 0 },
      { name: "cdn", image: "nginx:1.27-alpine", ports: ["7080:80"], mounts: [["C:\\Users\\dev\\Projects\\media-transcoder\\nginx.conf", "/etc/nginx/nginx.conf", true], ["tmpfs", "/var/cache/nginx"]], needs: { storage: "started" }, load: "web", log: "access", is: 0 },
      { name: "janitor", image: "alpine:3.20", command: "sh -c \"while true; do find /scratch -mtime +1 -delete; sleep 3600; done\"", mounts: [["scratch", "/scratch"]], log: "plain", is: 137 },
    ],
  },
  {
    name: "design-system-preview", about: "Every component on one page.", folder: "C:\\Users\\dev\\Projects\\design-system", files: ["compose.yaml"], down: true, is: "running", ago: 24 * 5,
    services: [
      { name: "storybook", image: "design-system-preview-storybook:latest", ports: ["6006:6006"], mounts: [["storybook-cache", "/app/node_modules/.cache"]], test: "wget -qO- http://127.0.0.1:6006", load: "web", log: "colour", mem: 420 },
      { name: "visual-tests", image: "design-system-preview-storybook:latest", command: "npm run test:visual", needs: { storybook: "healthy" }, log: "colour", ...once(0, 8) },
    ],
  },
];

/** Containers of no stack. Stopping the first one always fails, so an error can be looked at. */
export const STUBBORN = "stubborn-legacy-app";
export const LOOSE: ServiceFact[] = [
  { name: STUBBORN, image: "legacy/monolith:7.2.1-sp3", command: "/opt/app/bin/run.sh --foreground", ports: ["8181:8080"], env: { LICENSE_KEY: "made-up-license" }, restart: "always", is: "running", ago: 24 * 40, load: "idle", log: "java", mem: 702 },
  { name: "load-generator", image: "grafana/k6:0.54.0", command: "run --vus 50 --duration 30m /scripts/checkout.js", mounts: [["C:\\Users\\dev\\Projects\\checkout-platform\\load-tests", "/scripts", true]], is: "paused", ago: 3, load: "worker", log: "plain", mem: 95 },
  { name: "sleepy_lantern", image: "ubuntu:24.04", command: "bash", mounts: [["", "/work"]], is: 0, ago: 24 * 3, tty: true, log: "plain", fate: { after: 60, code: 0 } },
  { name: "upgrade-check-postgres-15-to-16-can-be-deleted-after-the-migration", image: "postgres:16-alpine", env: { POSTGRES_PASSWORD: "made-up-check" }, mounts: [["", "/var/lib/postgresql/data"]], is: "created", ago: 24 * 9, load: "database", log: "postgres" },
];

/** Images with a name: its size in MB and its age in days. */
export const IMAGES: Record<string, [mb: number, days: number]> = {
  "checkout/web:2.14.0": [412, 6], "checkout/api:2.14.0": [387, 6], "postgres:16-alpine": [276, 40], "redis:7.4-alpine": [41, 52],
  "prom/prometheus:v2.54.1": [283, 118], "grafana/grafana:11.3.0": [486, 64], "grafana/loki:3.2.0": [97, 98], "prom/alertmanager:v0.27.0": [71, 290], "alpine:3.20": [8, 75],
  "registry.example.com/billing/api:latest": [534, 1], "postgres:15-alpine": [272, 40], "registry.example.com/billing/webhook-dispatcher:1.8.3": [198, 22], "registry.example.com/billing/invoice-renderer:0.42.0-rc.3-build.20251118.1": [1240, 37], "billing/web:5.1.0": [63, 22],
  "traefik:v3.1": [186, 130], "valkey/valkey:8-alpine": [43, 60],
  "opensearchproject/opensearch:2.17.0": [1380, 95], "opensearchproject/opensearch-dashboards:2.17.0": [1520, 95], "search-lab/indexer:dev": [655, 2], "search-lab/embedder:dev-cuda": [8940, 3], "apache/kafka:3.8.0": [392, 140],
  [airflow]: [1870, 88], "clickhouse/clickhouse-server:24.8": [942, 110], [etl]: [713, 24],
  "legacy-reports/web:php5.6": [421, 1800], "mysql:5.7": [501, 740], "busybox:1.36": [4, 500],
  "media/worker:0.9.4": [1105, 14], "rabbitmq:3.13-management-alpine": [188, 70], "minio/minio:RELEASE.2025-09-07T16-13-09Z": [175, 109], "nginx:1.27-alpine": [48, 55],
  "legacy/monolith:7.2.1-sp3": [2310, 980], "grafana/k6:0.54.0": [102, 81], "ubuntu:24.04": [78, 45],
  // From here on nothing uses them.
  "design-system-preview-storybook:latest": [1180, 5], "checkout/web:2.13.2": [409, 27], "checkout/api:2.13.2": [384, 27], "node:22-alpine": [161, 30], "python:3.12-slim": [124, 33], "golang:1.23": [838, 58], "mcr.microsoft.com/dotnet/sdk:8.0": [863, 47],
};
/** Images that lost their name to a newer build: size and age. The first one is what the outdated container still runs from. */
export const UNTAGGED: [mb: number, days: number][] = [[529, 11], [655, 4], [652, 5], [8938, 9], [411, 8], [386, 8], [1177, 12]];
export const OLD_IMAGE = hex("untagged-0");

/** Volumes nothing uses. The first belongs to the stack that is down. */
export const SPARE_VOLUMES: [name: string, mb: number, days: number][] = [["design-system-preview_storybook-cache", 212, 5], ["old-postgres-15-before-upgrade", 1840, 9], ["npm-cache-shared-between-projects", 2630, 160], ["playground_scratch", 0, 75], ["temp-import-final-final-2", 734, 96]];
export const SPARE_ANONYMOUS: [mb: number, days: number][] = [[48, 9], [0, 14], [312, 20], [5, 33], [1190, 41], [0, 60], [87, 122]];
/** What the volumes in use hold, in MB. */
export const VOLUME_MB: Record<string, number> = {
  "checkout-platform_postgres-data": 1480, "checkout-platform_redis-data": 38, "checkout-platform_uploads": 612, "observability_prometheus-data": 6240, "observability_grafana-data": 54, "observability_loki-data": 3120, "observability_alertmanager-data": 1,
  "billing-suite_postgres-data": 2950, "billing-suite_invoices": 418, "identity-gateway_keys": 0.02, "identity-gateway_sessions-data": 3, "search-lab_opensearch-data-1": 4110, "search-lab_opensearch-data-2": 4080, "search-lab_opensearch-data-3": 4095, "search-lab_models": 11_700, "search-lab_kafka-data": 890,
  "data-warehouse-nightly-exports-and-reconciliation_airflow-logs": 1260, "data-warehouse-nightly-exports-and-reconciliation_metadata-db-data": 96, "data-warehouse-nightly-exports-and-reconciliation_clickhouse-data": 14_300, "data-warehouse-nightly-exports-and-reconciliation_lake": 9870,
  "legacy-reports_db-data": 740, "legacy-reports_spool": 61, "media-transcoder_queue-data": 12, "media-transcoder_scratch": 5480,
};
/** Docker says the size of this one some seconds later than of the others. */
export const SLOW_VOLUME = "search-lab_models";

/** Builds, newest first: what was built, how it ended, minutes ago, seconds it took, steps and how many of them were there already. */
export const BUILDS: [name: string, status: "completed" | "error" | "canceled", ago: number, seconds: number, steps: number, cached: number][] = [
  ["registry.example.com/billing/api", "completed", 1420, 94, 17, 6], ["registry.example.com/billing/api", "error", 1436, 41, 11, 6], ["search-lab/indexer:dev", "completed", 2900, 38, 14, 9], ["search-lab/indexer:dev", "completed", 5800, 212, 14, 0], ["search-lab/embedder:dev-cuda", "completed", 4400, 611, 19, 4],
  ["search-lab/embedder:dev-cuda", "canceled", 4460, 308, 12, 4], ["search-lab/indexer:dev", "error", 7230, 9, 5, 4], ["design-system-preview-storybook", "completed", 7200, 87, 12, 7], ["checkout/web:2.14.0", "completed", 8700, 126, 21, 8], ["checkout/api:2.14.0", "completed", 8740, 98, 18, 8],
  ["checkout/api:2.14.0", "error", 8800, 57, 13, 8], ["checkout/web:2.14.0-rc.1", "completed", 11_500, 131, 21, 5], ["checkout/api:2.14.0-rc.1", "completed", 11_540, 104, 18, 5], ["search-lab/embedder:dev-cuda", "completed", 13_000, 742, 19, 0], ["design-system-preview-storybook", "completed", 17_300, 91, 12, 5],
  ["media/worker:0.9.4", "completed", 20_200, 340, 24, 11], ["media/worker:0.9.4", "error", 20_260, 22, 8, 7], ["media/worker:0.9.3", "completed", 24_000, 402, 24, 0], ["billing/web:5.1.0", "completed", 31_700, 44, 11, 3], ["registry.example.com/billing/webhook-dispatcher:1.8.3", "completed", 31_760, 61, 13, 2],
  ["warehouse/etl:2025.11", "completed", 34_600, 118, 15, 6], ["checkout/web:2.13.2", "completed", 38_900, 122, 21, 9], ["checkout/api:2.13.2", "completed", 38_940, 95, 18, 9], ["warehouse/etl:2025.10", "canceled", 49_000, 15, 6, 5], ["registry.example.com/billing/invoice-renderer:0.42.0-rc.3-build.20251118.1", "completed", 53_300, 530, 27, 3],
];

/** What the builder keeps: kind, what it was, size in MB, days since it was used, in use, shared with an image. */
export const CACHE: [kind: string, what: string, mb: number, days: number, inUse?: boolean, shared?: boolean][] = [
  ["regular", "[deps 3/4] RUN npm ci --ignore-scripts", 612, 6], ["regular", "[build 2/5] RUN npm run build", 143, 6], ["regular", "[deps 2/4] COPY package.json package-lock.json ./", 1, 6, false, true], ["exec.cachemount", "/root/.npm", 1240, 1], ["exec.cachemount", "/root/.m2", 2210, 1, true],
  ["regular", "[build 4/7] RUN mvn -B -DskipTests package", 388, 1], ["regular", "[stage-1 2/4] RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libvips42", 402, 14, false, true], ["regular", "[3/14] RUN pip install --no-cache-dir -r requirements.txt", 534, 2, false, true], ["regular", "[4/19] RUN pip install torch --index-url https://download.example.com/cu124", 6120, 3, false, true],
  ["source.local", "local source for context", 36, 1], ["source.local", "local source for dockerfile", 0.01, 1], ["source.local", "local source for .dockerignore", 0.01, 1], ["regular", "[base 1/2] FROM docker.io/library/node:22-alpine", 161, 6, false, true], ["regular", "[base 1/2] FROM docker.io/library/python:3.12-slim", 124, 2, false, true],
  ["regular", "[build 1/7] FROM docker.io/library/maven:3.9-eclipse-temurin-21", 498, 1], ["exec.cachemount", "/root/.cache/pip", 1870, 3], ["regular", "[test 1/2] RUN npm test -- --ci", 58, 27], ["frontend", "docker-image://docker.io/docker/dockerfile:1.10", 14, 6], ["regular", "[5/19] COPY models/ /models/", 940, 9], ["regular", "[export] merge", 77, 24],
];

/** What the search of Docker Hub finds. */
export const HUB: [name: string, about: string, stars: number, official?: boolean][] = [
  ["postgres", "The PostgreSQL object-relational database system provides reliability and data integrity.", 14_200, true], ["postgis/postgis", "PostGIS is a spatial database extender for PostgreSQL.", 720], ["bitnami/postgresql", "PostgreSQL packaged for containers.", 330], ["postgrest/postgrest", "REST API for any Postgres database", 96],
  ["redis", "Redis is the world's fastest data platform for caching, vector search, and NoSQL databases.", 13_400, true], ["redis/redis-stack", "Redis with modules for search and documents.", 210], ["nginx", "Official build of Nginx.", 20_900, true], ["nginx/nginx-prometheus-exporter", "NGINX Prometheus Exporter", 52],
  ["node", "Node.js is a JavaScript-based platform for server-side and networking applications.", 14_000, true], ["python", "Python is an interpreted, interactive, object-oriented, open-source programming language.", 10_100, true], ["ubuntu", "Ubuntu is a Debian-based Linux operating system based on free software.", 17_600, true], ["alpine", "A minimal Docker image based on Alpine Linux with a complete package index and only 5 MB in size!", 11_300, true],
  ["mysql", "MySQL is a widely used, open-source relational database management system (RDBMS).", 15_800, true], ["mongo", "MongoDB document databases provide high availability and easy scalability.", 10_500, true], ["rabbitmq", "RabbitMQ is an open source multi-protocol messaging broker.", 5200, true], ["grafana/grafana", "The official Grafana docker container", 3600], ["hello-world", "Hello World! (an example of minimal Dockerization)", 2400, true],
];

const file = (stack: StackFact, name: string) => `${stack.folder}\\${name}`;
export const stackFiles = (stack: StackFact): string[] => stack.files.map((name) => file(stack, name));

const quote = (value: string) => (/[:#{}[\],&*?|<>=!%@`"' ]|^\d|^(true|false|yes|no)$/i.test(value) ? JSON.stringify(value) : value);

/** The compose file these facts would have been written in. */
function composeText(stack: StackFact): string {
  const out: string[] = [];
  const volumes = new Set<string>();
  if (stack.about) out.push(`# ${stack.about}`);
  out.push(`name: ${stack.name}`, "", "services:");
  for (const service of stack.services) {
    out.push(`  ${service.name}:`, `    image: ${service.image}`);
    if (service.profile) out.push(`    profiles: [${service.profile}]`);
    if (service.command) out.push(`    command: ${quote(service.command)}`);
    out.push(`    restart: ${service.restart === "no" ? '"no"' : service.restart ?? "unless-stopped"}`);
    if (service.ports) out.push("    ports:", ...service.ports.filter((port) => port.includes(":")).map((port) => `      - "${port}"`));
    if (service.env) out.push("    environment:", ...Object.entries(service.env).map(([name, value]) => `      ${name}: ${quote(value)}`));
    if (service.mounts) {
      out.push("    volumes:");
      for (const [source, target, readonly] of service.mounts) {
        const from = source.startsWith(`${stack.folder}\\`) ? `./${source.slice(stack.folder.length + 1).replace(/\\/g, "/")}` : source;
        if (source === "tmpfs") out.push(`      - type: tmpfs`, `        target: ${target}`);
        else if (/^[A-Z]:\\/.test(from)) out.push("      - type: bind", `        source: ${quote(from)}`, `        target: ${target}`);
        else out.push(`      - ${from ? `${from}:` : ""}${target}${readonly ? ":ro" : ""}`);
        if (source && source !== "tmpfs" && !source.includes("\\")) volumes.add(source);
      }
    }
    if (service.networks) out.push(`    networks: [${service.networks.join(", ")}]`);
    if (service.needs) out.push("    depends_on:", ...Object.entries(service.needs).flatMap(([name, when]) => [`      ${name}:`, `        condition: service_${when === "completed" ? "completed_successfully" : when}`]));
    if (service.test) out.push("    healthcheck:", `      test: ["CMD-SHELL", ${JSON.stringify(service.test)}]`, "      interval: 10s", "      timeout: 3s", "      retries: 5");
    if (service.limit || service.replicas) out.push("    deploy:", ...(service.replicas ? [`      replicas: ${service.replicas}`] : []), ...(service.limit ? ["      resources:", "        limits:", `          memory: ${service.limit}m`] : []));
    out.push("");
  }
  if (stack.networks) out.push("networks:", ...stack.networks.flatMap((network) => [`  ${network.name}:`, ...(network.internal ? ["    internal: true"] : [])]), "");
  if (volumes.size) out.push("volumes:", ...[...volumes].map((name) => `  ${name}:`), "");
  return out.join("\n");
}

/** What is written in a stack's files, by path. The second file changes a little of the first, as such files do. */
export function filesOf(stack: StackFact): Map<string, string> {
  return new Map(stackFiles(stack).map((path, index) => [path, index === 0 ? composeText(stack) : `# Only on this computer: what is easier to reach while working on it.\nservices:\n  ${stack.services[0]!.name}:\n    environment:\n      LOG_LEVEL: debug\n    extra_hosts:\n      - "host.docker.internal:host-gateway"\n`]));
}

export const DOCKERFILE = `# syntax=docker/dockerfile:1.10
FROM node:22-alpine AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

FROM deps AS build
COPY . .
RUN npm run build && npm prune --omit=dev

FROM base
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
`;

/** "8080:80", "127.0.0.1:5432:5432", "514:514/udp" and "9000" as rows. */
export function portsOf(ports: string[] | undefined): ContainerRow["ports"] {
  return (ports ?? []).map((text) => {
    const [address = "", proto = "tcp"] = text.split("/");
    const parts = address.split(":");
    const container = Number(parts.at(-1));
    const host = parts.length > 1 ? Number(parts.at(-2)) : null;
    return { ip: host === null ? "" : parts.length === 3 ? parts[0]! : "0.0.0.0", host, container, proto: proto === "udp" ? "udp" as const : "tcp" as const };
  });
}
