// The standing answers agents hold now: every "Allow for this task", "Allow on github.com for this
// session" and "Allow for npm commands" the user gave (src/policygate.ts, GET /policy/grants), grouped
// by who holds them, each with a way to take it back. They end with the task or session anyway;
// this is for taking one back sooner.
//
// What an agent wrote (a site, a folder, a command's program) is shown as text, never as markup.
import { useState } from "react";
import { ListState, StaleNote } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo } from "../../lib/format";
import { createStore, useNow, useStore } from "../../lib/store";
import type { GrantView } from "../../../../src/policygate";
import { usePoll, useWho } from "./data";
import { Group, WhoLabel } from "./parts";

interface Grants {
  grants: GrantView[] | null;
  error: string;
  readAt: number;
}
const state = createStore<Grants>({ grants: null, error: "", readAt: 0 });

async function read(): Promise<void> {
  try {
    const answer = await bridge.get<{ grants?: GrantView[] }>("/policy/grants");
    if (!Array.isArray(answer?.grants)) throw new Error("The background service is older than this window and cannot list what agents were allowed.");
    state.set({ grants: answer.grants, error: "", readAt: Date.now() });
  } catch (err) {
    state.set({ error: String((err as Error)?.message ?? err) });
  }
}

async function revoke(caller: string, id?: string): Promise<void> {
  const done = await attempt(() => bridge.post<{ grants?: GrantView[] }>("/policy/grants/revoke", { caller, ...(id ? { id } : {}) }), id ? "Taken back" : "All taken back");
  if (done && typeof done === "object" && Array.isArray(done.grants)) state.set({ grants: done.grants, readAt: Date.now() });
  else void read();
}

const RISKS: Record<string, string> = { observe: "looking", act: "acting", system: "changing the computer", outward: "reaching outside" };
const KINDS: Record<string, string> = { site: "Site", app: "Program on the screen", folder: "Folder", program: "Program", repo: "GitHub repository" };
/** A tool by its short name: Switchyard's own alone, others with whose they are. */
const toolName = (tool: string) => tool.replace(/^mcp:switchyard(?:-tools)?:/, "").replace(/^builtin:([\w-]+):(.+)$/, "$2 ($1)").replace(/^mcp:([^:]+):(.+)$/, "$2 ($1)");

/** In words, what one answer lets through. */
function what(grant: GrantView): string {
  const where = grant.scope ? ` ${grant.scope.label}` : " anywhere";
  return `${grant.title}${where}, up to ${RISKS[grant.risk] ?? grant.risk}${grant.shell ? ", as commands" : ""}`;
}

function GrantRow({ grant }: { grant: GrantView }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`computer-action computer-grant ${open ? "open" : ""}`}>
      <div className="grant-line">
        <button className="line" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
          <span className="what truncate"><b>{toolName(grant.capability)}</b> <span className="muted">{grant.scope ? grant.scope.label : "anywhere"}</span></span>
          <span className="num faint">{formatAgo(grant.at)}</span>
        </button>
        <button className="small danger" onClick={() => confirmAction("Take this back?", `${what(grant)}. The agent is asked again the next time.`, "Take it back", () => revoke(grant.caller, grant.id))}>Take back</button>
      </div>
      {open ? (
        <div className="details selectable">
          <dl>
            <dt>Allows</dt><dd className="text">{what(grant)}</dd>
            <dt>Tool</dt><dd className="mono">{grant.capability}</dd>
            {grant.scope ? <><dt>{KINDS[grant.scope.kind] ?? "Place"}</dt><dd className="mono text">{grant.scope.value}</dd></> : null}
            {grant.secrets?.length ? <><dt>Stored secrets</dt><dd className="text">{grant.secrets.join(", ")}</dd></> : null}
          </dl>
        </div>
      ) : null}
    </div>
  );
}

export function PermissionsTab() {
  const { grants, error, readAt } = useStore(state, (s) => s);
  const who = useWho();
  useNow(60_000);
  usePoll(read, 4000);
  const holders = new Map<string, GrantView[]>();
  for (const grant of grants ?? []) holders.set(grant.caller, [...(holders.get(grant.caller) ?? []), grant]);
  return (
    <section>
      <div className="section-head"><div className="grow"><h2>Standing permissions</h2><p>What you allowed for more than one use, for each task or session. Each ends with its task or session; take one back here to be asked again sooner.</p></div></div>
      {error && readAt ? <StaleNote readAt={readAt} retry={() => void read()} /> : null}
      {!grants ? error ? <ListState kind="error" title="The standing permissions could not be loaded" text={error} action={{ label: "Try again", icon: "refresh", run: () => void read() }} /> : <ListState kind="loading" text="Reading what agents were allowed." />
        : !grants.length ? <div className="note">No agent holds a standing permission. Each question you answer with "Allow once" or "Deny" leaves nothing here.</div>
        : [...holders.entries()].map(([caller, list]) => {
          const holder = who(caller, list[0]!.who);
          return (
            <Group key={caller} title={holder.name} text={<WhoLabel who={holder} />} actions={<button className="small danger" onClick={() => confirmAction(`Take back everything ${holder.name} was allowed?`, `${list.length} standing ${list.length === 1 ? "permission goes" : "permissions go"}. It is asked again the next time.`, "Take all back", () => revoke(caller))}><Icon name="stop" size={14} />Take all back</button>}>
              <div className="table-box computer-log">{list.map((grant) => <GrantRow key={grant.id} grant={grant} />)}</div>
            </Group>
          );
        })}
    </section>
  );
}
