// Starting and stopping the engine itself, and which engine is asked.
import { closeDesktopWindow, desktopInstalled, desktopSettings, desktopView, startDesktop, stopDesktop } from "./desktop";
import { DockerError } from "./engine";
import type { JobHandle } from "./jobs";
import { pause, type DockerService, type Routes } from "./service";

const START_MS = 180_000;

async function start(docker: DockerService, job: JobHandle): Promise<string> {
  const since = Date.now();
  docker.engineIs("starting");
  job.say("Starting Docker's engine");
  await startDesktop(true);
  while (Date.now() - since < START_MS) {
    await pause(1000, job.signal);
    if (job.signal.aborted) throw new DockerError("Stopped waiting. Docker goes on starting by itself.");
    if (await docker.look()) return `Running after ${Math.round((Date.now() - since) / 1000)} seconds`;
  }
  docker.engineIs("stopped", "It was started and did not answer within three minutes. Docker Desktop may be asking something in its window.");
  throw new DockerError("Docker was started but does not answer yet. It may be asking something in its own window.");
}

async function stop(docker: DockerService, job: JobHandle): Promise<void> {
  docker.engineIs("stopping");
  job.say("Stopping Docker's engine and its containers");
  try {
    await stopDesktop(job.signal);
  } catch (err) {
    await docker.look();
    throw err;
  }
  docker.engineIs("stopped");
}

/** One at a time: a start asked for twice is the same start. */
function engineJob(docker: DockerService, title: string, work: (job: JobHandle) => Promise<string | void>): { job: string } {
  if (!desktopInstalled()) throw new DockerError("Docker Desktop is not on this computer, so its engine cannot be started or stopped from here.");
  const running = docker.jobs.running().find((job) => job.kind === "engine");
  return { job: running?.id ?? docker.jobs.start({ kind: "engine", title, target: { type: "engine", id: "engine" } }, work).id };
}

export const startEngine = (docker: DockerService) => engineJob(docker, "Start Docker", (job) => start(docker, job));

export const routes: Routes = {
  "POST /engine/start": (docker) => startEngine(docker),
  "POST /engine/stop": (docker) => engineJob(docker, "Stop Docker", (job) => stop(docker, job)),
  "POST /engine/restart": (docker) => engineJob(docker, "Restart Docker", async (job) => { await stop(docker, job); return start(docker, job); }),
  /** quiet: Docker Desktop's window stays closed. autostart: with Windows. withSwitchyard: with Switchyard. */
  "POST /engine/settings": async (docker, { body }) => {
    if (typeof body.withSwitchyard === "boolean") docker.save({ startEngine: body.withSwitchyard });
    await desktopSettings({ quiet: body.quiet, autostart: body.autostart });
    await docker.look();
  },
  "GET /engine/settings": async (docker) => ({ withSwitchyard: docker.settings.startEngine === true, desktop: await desktopView() }),
  "POST /engine/window/close": async (docker) => { const closed = await closeDesktopWindow(); await pause(400); await docker.look(); return { closed }; },
  "POST /engine/context": (docker, { body }) => docker.setContext(String(body.name ?? "")),
};
