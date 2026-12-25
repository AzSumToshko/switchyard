// Building an image from a folder: which one, by which Dockerfile, under what name, with what
// arguments.
import { useState } from "react";
import { openDialog } from "../../../components/overlay";
import { bridge } from "../../../lib/bridge";
import { saved } from "../../../lib/storage";
import { openRow, setFilter, showView } from "../data";
import { Check, Field, Form, PathField } from "./common";
import { filled, Pairs, type Pair } from "./Pairs";

export interface BuildDraft { folder: string; dockerfile?: string; tag?: string }

function NewBuild({ first, close }: { first: BuildDraft; close: () => void }) {
  const [folder, setFolder] = useState(first.folder);
  const [dockerfile, setDockerfile] = useState(first.dockerfile ?? "");
  const [tag, setTag] = useState(first.tag ?? "");
  const [target, setTarget] = useState("");
  const [args, setArgs] = useState<Pair[]>([]);
  const [noCache, setNoCache] = useState(false);
  const [pull, setPull] = useState(false);
  return (
    <Form title="Build an image" action="Build" disabled={!folder.trim()} close={close}
      run={async () => {
        const { job } = await bridge.post<{ job: string }>("/docker/builds/start", { folder: folder.trim(), dockerfile: dockerfile.trim(), tag: tag.trim(), target: target.trim(), args: filled(args), noCache, pull });
        saved.set("dockerBuildFolder", folder.trim());
        setFilter("builds", "all");
        showView("builds");
        openRow("builds", "build", `job:${job}`);
      }}>
      <PathField label="Folder" kind="folder" value={folder} onChange={setFolder} placeholder="C:\Projects\shop" help="Its files can be used by the build." autoFocus={!first.folder} />
      <div className="dialog-grid">
        <Field label="Dockerfile" help="Beside the files, or a path in the folder."><input type="text" value={dockerfile} placeholder="Dockerfile" spellCheck={false} onChange={(event) => setDockerfile(event.target.value)} /></Field>
        <Field label="Stage to build" help="The last one when it is empty."><input type="text" value={target} placeholder="production" spellCheck={false} onChange={(event) => setTarget(event.target.value)} /></Field>
      </div>
      <Field label="Name of the image" help="An image that has this name now loses it and becomes untagged."><input type="text" value={tag} placeholder="shop/web:1.4" spellCheck={false} onChange={(event) => setTag(event.target.value)} /></Field>
      <Pairs label="Arguments" rows={args} onChange={setArgs} example={["NODE_ENV", "production"]} add="Add an argument" help={args.length ? "Values that look like secrets are hidden in the log, but can still end up in the image." : undefined} />
      <Check checked={noCache} onChange={setNoCache} title="Build every step anew" text="Nothing is taken from the cache. Slower." />
      <Check checked={pull} onChange={setPull} title="Fetch newer base images" text="Looks in the registry for a newer version of what it is built from." />
    </Form>
  );
}
export const newBuild = (first: BuildDraft = { folder: saved.get("dockerBuildFolder", "") }): void => void openDialog((close) => <NewBuild first={first} close={close} />, "medium");
