// The Cleanup page: what agents left behind. Servers still listening on a port, and working
// copies and branches that nothing uses any more.
import { useEffect } from "react";
import { IconButton, ListState, StaleNote } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { baseName, formatAgo } from "../../lib/format";
import { createStore, useNow, useStore } from "../../lib/store";
import type { LeftoverCopy, Leftovers } from "../../../../src/leftovers";
import { app } from "../state";
import { useKeptScroll } from "./kept-scroll";

/** GET /leftovers: the last look, and whether a new one is under way. */
type LeftoversAnswer = Leftovers & { scanning: boolean };

// Kept between visits, so the page shows the last look at once while it asks again.
const cleanup = createStore({ data: null as LeftoversAnswer | null, loading: false, error: "", open: new Set<string>(), readAt: 0 });
let cleanupTimer: ReturnType<typeof setTimeout> | undefined;

/** Shows the last look at once and keeps asking while a new one is under way: looking takes a while on a busy machine. */
function loadCleanup(fresh = false): void {
  clearTimeout(cleanupTimer);
  // A new look was asked for: the button says so at once, and cannot be pressed again until it is over.
  if (fresh) cleanup.set({ loading: true });
  bridge.get<LeftoversAnswer>(`/leftovers${fresh ? "?fresh=1" : ""}`).then((data) => {
    cleanup.set({ data, readAt: Date.now(), error: "", loading: data.scanning });
    if (data.scanning && app.get().view === "cleanup") cleanupTimer = setTimeout(() => loadCleanup(), 2000);
  }).catch((err) => {
    cleanup.set({ error: String(err.message ?? err), loading: false });
  });
}

/** Does something about a leftover and shows the list the daemon answers with. */
async function act(request: () => Promise<LeftoversAnswer>, done: string): Promise<void> {
  const result = await attempt(request, done);
  if (result?.copies) cleanup.set({ data: result });
}

const nameOf = (copy: LeftoverCopy): string => copy.branch || baseName(copy.path);
// Only uncommitted files can be lost: the daemon deletes a branch only when its commits are also on
// another branch, a tag or a remote, and keeps it otherwise (keepsBranch).
const holdsOf = (copy: LeftoverCopy): string => (copy.uncommitted ? `${copy.uncommitted} uncommitted ${copy.uncommitted === 1 ? "file" : "files"}` : "");
const removedOf = (copy: LeftoverCopy): string => (copy.keepsBranch ? `Its folder is deleted. Its branch ${copy.branch} is kept.` : "Its folder and branch are deleted.");
const remove = (copy: LeftoverCopy) => bridge.post<LeftoversAnswer>("/leftovers/remove", { repo: copy.repo, path: copy.path, branch: copy.branch });

function CopyRow({ copy, now }: { copy: LeftoverCopy; now: number }) {
  const holds = holdsOf(copy);
  return (
    <div className="set-row compact">
      <div className="text">
        <h2 className="mono truncate">{nameOf(copy)}</h2>
        {/* What would be lost is the one thing to read on a copy that holds work. */}
        {holds ? <p className="status warn">{`Holds ${holds}.`}</p>
          : <p className="truncate">{copy.stray ? "What is left of a Switchyard task's copy that was not fully deleted" : copy.origin === "claude" ? "A sub-agent's copy" : "A Switchyard task's copy"}{copy.path ? "" : " (branch only, its folder is gone)"}{copy.lastChange ? ` · last changed ${formatAgo(copy.lastChange, now)}` : ""}</p>}
      </div>
      {copy.path ? <IconButton icon="folder" label="Open the folder" onClick={() => void bridge.invoke("open_folder", { path: copy.path }).catch(() => {})} /> : null}
      <button className={`small ${holds ? "danger" : ""}`} onClick={() => confirmAction(`Remove ${nameOf(copy)}?`, holds ? `${removedOf(copy)} It holds ${holds}. They are deleted with it and cannot be brought back.` : `${removedOf(copy)} No work is lost.`, "Remove",
        () => act(() => remove(copy), "Removed"))}>Remove</button>
    </div>
  );
}

export function CleanupPage() {
  const { data, loading, error, open: opened, readAt } = useStore(cleanup, (s) => s);
  // Redrawn once a minute, so "5m ago" stays true; the time itself is read when it is drawn.
  useNow(60_000);
  const now = Date.now();
  const body = useKeptScroll("cleanup");
  useEffect(() => loadCleanup(), []);

  const looked = data?.scannedAt ? data : null;
  // A look is under way: one that was asked for, or the first one, which the page waits for.
  const looking = loading || (!looked && !error);
  const count = looked ? looked.copies.length + looked.servers.length : 0;
  const byRepo = new Map<string, LeftoverCopy[]>();
  for (const copy of looked?.copies ?? []) byRepo.set(copy.repo, [...(byRepo.get(copy.repo) ?? []), copy]);
  const toggleRepo = (repo: string) => { const next = new Set(opened); if (!next.delete(repo)) next.add(repo); cleanup.set({ open: next }); };
  return (
    <>
      <header className="page-head">
        <h1>Cleanup</h1>
        <span className="faint" id="cleanup-count">{looked ? `${count ? `${count} ${count === 1 ? "thing" : "things"} left behind · ` : ""}${loading ? "looking again…" : `looked ${formatAgo(looked.scannedAt, now)}`}` : ""}</span>
        <span className="grow" />
        <button disabled={looking} onClick={() => loadCleanup(true)}>{looking ? <span className="spinner" /> : <Icon name="refresh" size={14} />}{looking ? "Looking…" : "Look again"}</button>
      </header>
      <div className="page-body padded" ref={body}>
        <div className="narrow" id="cleanup-body">
          {!looked ? (error ? <ListState full kind="error" title="Could not look through your projects" text={error} action={{ label: "Try again", icon: "refresh", run: () => loadCleanup(true) }} />
            : <ListState full kind="loading" text="Looking through your projects. This takes a little while when the computer is busy." />)
            : (
              <>
                {error ? <StaleNote readAt={readAt} retry={() => loadCleanup(true)} /> : null}
                <section>
                  <div className="section-head"><div><h2>Servers still running</h2>
                    <p>Programs that listen on a port and were started from one of your project folders, often a dev server an agent started and never stopped. Ones whose starter has ended are marked.</p></div></div>
                  {looked.servers.length ? (
                    <div className="table-box">
                      {looked.servers.map((server) => {
                        const program = server.name.replace(/\.exe$/i, "");
                        return (
                          <div key={server.pid} className="set-row">
                            <div className="text">
                              <h2>{`${program} on port ${server.ports.join(", ")}`}{server.orphan ? <span className="kind margin-left-8px">nothing watching it</span> : null}</h2>
                              <p className="truncate">{`${baseName(server.project)}${server.startedAt ? ` · started ${formatAgo(server.startedAt, now)}` : ""}`}</p>
                              <p className="mono truncate" title={server.command}>{server.command}</p>
                            </div>
                            <button className="small danger" onClick={() => confirmAction(`Stop ${program} on port ${server.ports.join(", ")}?`, `${server.name} (port ${server.ports.join(", ")}) and everything it started will be stopped. If you are using it, you will have to start it again.`, "Stop it",
                              () => act(() => bridge.post<LeftoversAnswer>("/leftovers/stop", { pid: server.pid }), "Stopped"))}><Icon name="stop" size={14} />Stop</button>
                          </div>
                        );
                      })}
                    </div>
                  ) : <div className="note">None found.</div>}
                </section>
                <section>
                  <div className="section-head"><div><h2>Working copies and branches</h2>
                    <p>Copies of your repositories that agents worked in and that nothing uses now: sub-agents' copies under .claude/worktrees, and copies of Switchyard tasks that no longer exist. Removing one deletes its folder and its branch.</p></div></div>
                  {byRepo.size ? [...byRepo].map(([repo, copies]) => {
                    // Copies that hold work are each a decision; the ones that hold nothing are one decision together.
                    const risky = copies.filter((copy) => copy.unmerged || copy.uncommitted);
                    const safe = copies.filter((copy) => !copy.unmerged && !copy.uncommitted);
                    const open = opened.has(repo);
                    const rowKey = (copy: LeftoverCopy) => `${copy.path}|${copy.branch}`;
                    return (
                      <div key={repo} className="stack cleanup-repo">
                        <div className="row"><b>{baseName(repo)}</b><span className="faint mono truncate">{repo}</span></div>
                        {risky.length ? <div className="table-box">{risky.map((copy) => <CopyRow key={rowKey(copy)} copy={copy} now={now} />)}</div> : null}
                        {safe.length ? (
                          <div className="table-box">
                            <div className="set-row compact">
                              <div className="text">
                                <h2>{`${safe.length} ${safe.length === 1 ? "copy" : "copies"} with nothing to lose`}</h2>
                                <p className="truncate">Everything in them is already in your current branch.</p>
                              </div>
                              <button className="small quiet" aria-expanded={open || undefined} onClick={() => toggleRepo(repo)}>{open ? "Hide" : "Show"}</button>
                              <button className="small" onClick={() => confirmAction(safe.length === 1 ? `Remove ${nameOf(safe[0]!)}?` : `Remove ${safe.length} copies of ${baseName(repo)}?`, "Their folders and branches are deleted. None of them holds work that is missing from your current branch.", safe.length === 1 ? "Remove" : "Remove all", async () => {
                                for (const copy of safe) await remove(copy).catch(() => {});
                                loadCleanup(true);
                              })}>{safe.length === 1 ? "Remove" : "Remove all"}</button>
                            </div>
                            {open ? safe.map((copy) => <CopyRow key={rowKey(copy)} copy={copy} now={now} />) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  }) : <div className="note">None found.</div>}
                </section>
              </>
            )}
        </div>
      </div>
    </>
  );
}
