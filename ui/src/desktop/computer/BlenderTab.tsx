// The Blenders agents work in: a picture of each scene as it was last looked at, what is being
// done in it, and the renders on their way. Everything here only shows and stops; a scene is
// changed by its agent, or by the user in a Blender of their own.
import { useEffect, useState } from "react";
import { ListState, Ticking } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { baseName, formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import { readComputer, useComputer, useWho, type BlenderJob, type BlenderSession } from "./data";
import { Group, Missing, WhoLabel } from "./parts";

/** A picture the daemon keeps for a scene or a render, read again when `stamp` changes. */
function usePicture(query: string, stamp: unknown): string | null {
  const [picture, setPicture] = useState<string | null>(null);
  useEffect(() => {
    let here = true;
    void bridge.get<{ data: string | null; mime: string }>(`/tools/area/blender/picture?${query}`).then((got) => {
      if (here) setPicture(got?.data && /^image\/(png|jpeg)$/.test(got.mime) ? `data:${got.mime};base64,${got.data}` : null);
    }).catch(() => {});
    return () => { here = false; };
  }, [query, stamp]);
  return picture;
}

const act = async (path: string, body: object, done: string) => {
  if (await attempt(() => bridge.post(`/tools/area/blender/${path}`, body), done)) void readComputer();
};

function SessionCard({ session }: { session: BlenderSession }) {
  useNow(60_000);
  const who = useWho()(session.key, session.owner);
  const picture = usePicture(`key=${encodeURIComponent(session.key)}`, session.picture);
  const working = session.state === "working" || session.state === "starting";
  return (
    <div className="computer-browser">
      <div className="computer-row">
        <div className="text">
          <h2 className="truncate" title={session.file}>{session.file ? baseName(session.file) : "A scene not saved yet"}</h2>
          <p className="row"><WhoLabel who={who} /><span className="faint truncate">{[`Blender ${session.version}`, `${session.objects} ${session.objects === 1 ? "object" : "objects"}`, session.window ? "in a window" : "", session.unsaved ? "unsaved changes" : ""].filter(Boolean).join(" · ")}</span></p>
        </div>
        <div className={`state status ${working ? "ok" : "idle"}`}>{working ? <span className="num">{`${session.doing ? session.doing[0]!.toUpperCase() + session.doing.slice(1) : "Working"} `}{session.since ? <Ticking start={session.since} /> : null}</span> : `Used ${formatAgo(session.usedAt)}`}</div>
        <div className="actions">
          {session.state === "working" ? <button className="small" title="Stops what runs now. The agent is told, and the scene stays as it was before." onClick={() => void act("stop", { key: session.key }, "Told to stop")}><Icon name="stop" size={14} />Stop this step</button> : null}
          <button className="small danger" onClick={() => confirmAction("Close this Blender?", "The scene is kept as it is now, and opens again when the agent goes on.", "Close it", () => act("close", { key: session.key }, "Blender closed"))}>Close</button>
        </div>
      </div>
      {picture ? <div className="computer-picture"><img src={picture} alt={`The scene of ${who.name}, as it was last looked at`} /></div> : null}
    </div>
  );
}

const STATES: Record<BlenderJob["state"], [string, string]> = { waiting: ["idle", "Waiting"], rendering: ["ok", "Rendering"], done: ["idle", "Finished"], failed: ["bad", "Failed"], stopped: ["warn", "Stopped"] };

function JobRow({ job }: { job: BlenderJob }) {
  useNow(60_000);
  const who = useWho()(job.key, job.owner);
  const [open, setOpen] = useState(false);
  const [tone, label] = STATES[job.state];
  const live = job.state === "rendering" || job.state === "waiting";
  const share = job.total ? Math.min((job.done + job.part) / job.total, 1) : 0;
  const picture = usePicture(`job=${job.id}`, open ? job.files.length + job.done : "");
  return (
    <div className="computer-browser">
      <div className="computer-row">
        <div className="text">
          <h2 className="truncate">{job.name}</h2>
          <p className="row"><WhoLabel who={who} /><span className="faint truncate">{[job.what, job.device].filter(Boolean).join(" · ")}</span></p>
          {job.state === "failed" && job.error ? <p className="truncate" title={job.error}>{job.error.split("\n")[0]}</p> : null}
          {job.state === "rendering" ? <div className="computer-progress" role="progressbar" aria-label={`Rendering ${job.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}><i style={{ width: `${share * 100}%` }} /></div> : null}
        </div>
        <div className={`state status ${tone}`}><span className="num">{label}{job.total > 1 ? ` ${job.done} of ${job.total}` : ""}{job.state === "rendering" && job.startedAt ? <> <Ticking start={job.startedAt} /></> : job.endedAt ? ` ${formatAgo(job.endedAt)}` : ""}</span></div>
        <div className="actions">
          {job.files.length ? <button className="small" aria-pressed={open} onClick={() => setOpen(!open)}><Icon name="review" size={14} />{open ? "Hide" : "Show"}</button> : null}
          {live ? <button className="small danger" onClick={() => void act("stop-render", { id: job.id }, "Render stopped")}><Icon name="stop" size={14} />Stop</button> : null}
        </div>
      </div>
      {open && picture ? <div className="computer-picture"><img src={picture} alt={`Render ${job.name}`} /></div> : null}
    </div>
  );
}

export function BlenderTab() {
  const blender = useComputer((s) => s.blender);
  if (blender && !blender.sessions.length && !blender.jobs.length) {
    return blender.installed.length
      ? <ListState kind="empty" title="No agent works in Blender" text={`Ask an agent for a 3D model: it builds the scene in a Blender of its own (${blender.installed.map((one) => one.version).filter(Boolean).join(", ") || "installed"}), and you see it here as it grows.`} />
      : <ListState kind="empty" title="Blender is not installed" text="Agents can model, animate and render once it is. Get it from blender.org, or let an agent install it for you." />;
  }
  return (
    <>
      <Group title="Scenes" text="Each agent has a Blender of its own. The picture is the last one the agent took of its work.">
        {!blender ? <Missing what="Blender is" /> : blender.sessions.length ? <div className="table-box">{blender.sessions.map((one) => <SessionCard key={one.key} session={one} />)}</div> : <div className="note">No scene is open.</div>}
      </Group>
      <Group title="Renders" text="Finished pictures and videos, made one after the other so they do not share the graphics card.">
        {!blender ? <Missing what="Renders are" /> : blender.jobs.length ? <div className="table-box">{blender.jobs.map((job) => <JobRow key={job.id} job={job} />)}</div> : <div className="note">None.</div>}
      </Group>
    </>
  );
}
