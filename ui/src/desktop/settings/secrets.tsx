// Settings, Secrets: the passwords, keys and tokens agents may use by name, and who may use each.
//
// A value goes one way: from the password field into the one request that saves it. It is never
// component state, never in a store, and the field is emptied as soon as it was sent. The daemon
// gives no value back (src/toolbox/secrets), so there is none to show.
import { useCallback, useEffect, useId, useRef, useState, type RefObject } from "react";
import { ListState, Toggle } from "../../components/basics";
import { Icon } from "../../components/icons";
import { attempt, confirmAction, openDialog } from "../../components/overlay";
import { bridge } from "../../lib/bridge";
import { formatAgo } from "../../lib/format";
import { useNow } from "../../lib/store";
import type { SecretKind, SecretMeta, SecretRequest } from "../../../../src/toolbox/secrets/broker";
import { said } from "./access";
import { LimitField, useNames, type NameLists } from "./access-parts";
import { Section, TagInput } from "./fields";
import { shieldWait, useScreenShield } from "./shield";

/** One secret as GET /tools/area/secrets/list has it. `stored` is false when Windows no longer has the value. */
type Secret = SecretMeta & { stored: boolean };
interface SecretsView { secrets: Secret[]; requests: SecretRequest[] }

const AREA = "/tools/area/secrets";
const KINDS: Record<SecretKind, string> = { password: "Password", api_key: "API key", token: "Token", login: "User name and password", text: "Other" };

/** The field a value is typed into. It keeps the value itself: what is typed is read from it once, when it is sent. */
function ValueField({ label, input, onFilled }: { label: string; input: RefObject<HTMLInputElement | null>; onFilled: (filled: boolean) => void }) {
  const id = useId();
  const [lines, setLines] = useState(false);
  // What is typed must not reach a screen picture: the field's own button that would show it is
  // hidden by the stylesheet, and the field is there only once the window is hidden from them too.
  const shield = useScreenShield();
  const shown = shield === "hidden";
  // Nothing typed stays behind when the dialog goes away. Run again when the field appears.
  useEffect(() => { const field = input.current; return () => { if (field) field.value = ""; }; }, [input, shown]);
  return (
    <div className="field">
      <label className="label" htmlFor={id}>{label}</label>
      {shown ? (
        <>
          <input id={id} ref={input} type="password" autoComplete="new-password" spellCheck={false} onInput={(event) => onFilled(event.currentTarget.value.length > 0)}
            onPaste={(event) => {
              // The field would join the lines without a word, and a key file stored that way no longer works.
              const several = /[\r\n]/.test(event.clipboardData.getData("text").trim());
              if (several) event.preventDefault();
              setLines(several);
            }} />
          <span className={`help${lines ? " error-text" : ""}`}>{lines ? "That has more than one line, which cannot be stored here." : "At least 4 characters. Kept by Windows, and not shown again."}</span>
        </>
      ) : <span className={`help${shield === "failed" ? " error-text" : ""}`}>{shieldWait(shield)}</span>}
    </div>
  );
}

/** Who may use a secret, and where: the same fields for a new one and one that is there. */
interface Rules { description: string; agents: string[] | null; projects: string[] | null; hosts: string[]; ask: boolean }
const limit = (values: string[] | undefined) => (values?.length ? values : null);
const rulesOf = (from?: Partial<SecretMeta>): Rules => ({ description: from?.description ?? "", agents: limit(from?.agents), projects: limit(from?.projects), hosts: from?.hosts ?? [], ask: from?.ask ?? true });
const rulesReady = (rules: Rules) => rules.agents?.length !== 0 && rules.projects?.length !== 0;
const rulesBody = (rules: Rules) => ({ description: rules.description.trim(), agents: rules.agents ?? [], projects: rules.projects ?? [], hosts: rules.hosts, ask: rules.ask });

function RulesFields({ rules, names, onChange }: { rules: Rules; names: NameLists; onChange: (rules: Rules) => void }) {
  const set = (change: Partial<Rules>) => onChange({ ...rules, ...change });
  return (
    <>
      <label className="field"><span className="label">What it is for</span><input value={rules.description} maxLength={500} onChange={(event) => set({ description: event.target.value })} placeholder="Agents read this to know when to use it" /></label>
      <div className="field"><span className="label">Sites it may be used on</span>
        <TagInput values={rules.hosts} onChange={(hosts) => set({ hosts })} placeholder="example.com" label="Sites it may be used on" />
        <span className="help">{rules.hosts.length ? "Only these get it. *.example.com stands for every part of a site. You are asked before a program gets it." : "With no site, it is not filled in on any page, and you are asked before each request or program that gets it."}</span></div>
      <div className="dialog-grid">
        <LimitField label="Agents" all="Every agent" some="Only these agents" options={names.agents} value={rules.agents} onChange={(agents) => set({ agents })} />
        <LimitField label="Projects" all="Every project" some="Only these projects" options={names.projects} value={rules.projects} onChange={(projects) => set({ projects })} />
      </div>
      <label className="check-row"><Toggle checked={rules.ask} label="Ask me before each use" onChange={(ask) => set({ ask })} /><span className="text"><b>Ask me before each use</b></span></label>
    </>
  );
}

/** A new secret, by the user's own wish or because an agent asked for it. */
function AddDialog({ request, names, close, done }: { request?: SecretRequest; names: NameLists; close: () => void; done: () => void }) {
  const [name, setName] = useState(request?.name ?? "");
  const [kind, setKind] = useState<SecretKind>(request?.kind ?? "password");
  const [target, setTarget] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [rules, setRules] = useState(() => rulesOf(request));
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const value = useRef<HTMLInputElement>(null);
  const ready = name.trim() && rulesReady(rules) && (target === null ? filled && (kind !== "login" || username.trim()) : target.trim());
  const save = async () => {
    setBusy(true);
    const what = target === null ? { value: value.current?.value ?? "", ...(kind === "login" ? { username: username.trim() } : {}) } : { target: target.trim() };
    const body = { ...rulesBody(rules), name: name.trim(), kind, ...what };
    const saved = await attempt(() => (request ? bridge.post(`${AREA}/answer-request`, { ...body, id: request.id }) : bridge.post(`${AREA}/set`, body)), "Secret saved");
    setBusy(false);
    if (!saved) return;
    if (value.current) value.current.value = "";
    close();
    done();
  };
  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">{request ? `Add ${request.name}` : "Add a secret"}</h1></div>
      <div className="dialog-body">
        {/* What an agent wrote is shown as its words, not as Switchyard's. */}
        {request ? <p className="muted">{`${request.from} asks for it: “${request.why}”`}{request.hosts.length ? " Check the sites below before you save: the agent suggested them." : ""}</p> : null}
        <div className="dialog-grid">
          <label className="field"><span className="label">Name</span><input autoFocus={!request} spellCheck={false} value={name} maxLength={64} onChange={(event) => setName(event.target.value)} placeholder="github-token" /><span className="help">Letters, digits, dots, dashes and underscores. Agents see it.</span></label>
          <label className="field"><span className="label">Kind</span><select value={kind} onChange={(event) => setKind(event.target.value as SecretKind)}>{Object.entries(KINDS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        </div>
        <label className="field"><span className="label">Where the value is</span>
          <select value={target === null ? "typed" : "windows"} onChange={(event) => { setTarget(event.target.value === "typed" ? null : ""); setFilled(false); }}>
            <option value="typed">I type it here</option><option value="windows">Another program saved it in Windows</option>
          </select></label>
        {target === null ? (
          <>
            {kind === "login" ? <label className="field"><span className="label">User name</span><input autoComplete="off" spellCheck={false} value={username} onChange={(event) => setUsername(event.target.value)} /></label> : null}
            <ValueField label={kind === "login" ? "Password" : "Value"} input={value} onFilled={setFilled} />
          </>
        ) : <label className="field"><span className="label">Its name in Windows</span><input className="mono" spellCheck={false} value={target} onChange={(event) => setTarget(event.target.value)} placeholder="git:https://github.com" /><span className="help">As it stands under Generic Credentials in Windows Credential Manager. It is read there, never changed.</span></label>}
        <RulesFields names={names} rules={rules} onChange={setRules} />
      </div>
      <div className="dialog-foot"><span className="help grow">Agents use it by its name. They are not shown the value.</span><button onClick={close}>Cancel</button><button className="primary" disabled={!ready || busy} onClick={() => void save()}>Save secret</button></div>
    </>
  );
}

function RulesDialog({ secret, names, close, done }: { secret: Secret; names: NameLists; close: () => void; done: () => void }) {
  const [rules, setRules] = useState(() => rulesOf(secret));
  const save = async () => {
    if (await attempt(() => bridge.post(`${AREA}/update`, { name: secret.name, ...rulesBody(rules) }), "Saved")) { close(); done(); }
  };
  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">{`Who may use ${secret.name}`}</h1></div>
      <div className="dialog-body"><RulesFields names={names} rules={rules} onChange={setRules} /></div>
      <div className="dialog-foot"><span className="grow" /><button onClick={close}>Cancel</button><button className="primary" disabled={!rulesReady(rules)} onClick={() => void save()}>Save</button></div>
    </>
  );
}

/** A new value for a secret that is there. Who may use it stays as it was. */
function ValueDialog({ secret, close, done }: { secret: Secret; close: () => void; done: () => void }) {
  const [username, setUsername] = useState("");
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const value = useRef<HTMLInputElement>(null);
  const login = secret.kind === "login";
  const save = async () => {
    setBusy(true);
    const saved = await attempt(() => bridge.post(`${AREA}/set`, { name: secret.name, kind: secret.kind, value: value.current?.value ?? "", ...(login ? { username: username.trim() } : {}) }), "New value saved");
    setBusy(false);
    if (!saved) return;
    if (value.current) value.current.value = "";
    close();
    done();
  };
  return (
    <>
      <div className="dialog-head"><h1 id="dialog-title" className="grow">{`New value for ${secret.name}`}</h1></div>
      <div className="dialog-body">
        {login ? <label className="field"><span className="label">User name</span><input autoFocus autoComplete="off" spellCheck={false} value={username} onChange={(event) => setUsername(event.target.value)} /></label> : null}
        <ValueField label={login ? "Password" : "Value"} input={value} onFilled={setFilled} />
      </div>
      <div className="dialog-foot"><span className="grow" /><button onClick={close}>Cancel</button><button className="primary" disabled={!filled || busy || (login && !username.trim())} onClick={() => void save()}>Save value</button></div>
    </>
  );
}

const listed = (values: string[]) => values.join(", ");

function SecretRow({ secret, names, done }: { secret: Secret; names: NameLists; done: () => void }) {
  const now = useNow(60_000);
  const who = `${secret.agents.length ? `Only ${listed(secret.agents.map(names.agent))}` : "Every agent"}${secret.projects.length ? `, only in ${listed(secret.projects.map(names.project))}` : ""}`;
  const where = secret.hosts.length ? `on ${listed(secret.hosts)}` : "in requests and programs you allow each time, not on pages";
  const used = secret.uses ? `Used ${secret.uses === 1 ? "once" : `${secret.uses} times`}${secret.lastUsedAt ? `, last ${formatAgo(secret.lastUsedAt, now)}` : ""}.` : "Not used yet.";
  return (
    <div className="set-row">
      <div className="text">
        <h2 className="row"><span className="mono">{secret.name}</span><span className="access-risk">{KINDS[secret.kind] ?? secret.kind}</span>{secret.stored ? null : <span className="status warn"><Icon name="alert" size={14} />Value missing</span>}</h2>
        {secret.description ? <p>{secret.description}</p> : null}
        <p>{`${who}, ${where}.${secret.ask ? " You are asked each time." : ""} ${used}`}</p>
        {secret.target ? <p>{`Read from Windows, where it is called ${secret.target}.`}</p> : null}
      </div>
      <div className="row">
        <button className="small" onClick={() => openDialog((close) => <RulesDialog secret={secret} names={names} close={close} done={done} />)}>Who may use it</button>
        {secret.target ? null : <button className="small" onClick={() => openDialog((close) => <ValueDialog secret={secret} close={close} done={done} />, "medium")}>New value</button>}
        <button className="small danger" onClick={() => confirmAction(`Remove ${secret.name}?`, secret.target ? "Agents can no longer use it. It stays in Windows for the program that saved it." : "Agents can no longer use it, and the value is deleted from this computer.", "Remove", () => attempt(() => bridge.post(`${AREA}/delete`, { name: secret.name }), "Secret removed").then(done))}>Remove</button>
      </div>
    </div>
  );
}

function RequestRow({ request, names, done }: { request: SecretRequest; names: NameLists; done: () => void }) {
  return (
    <div className="set-row">
      <div className="text"><h2>{`${request.from} asks for ${request.name}`}</h2><p>{request.why}</p>{request.description ? <p>{request.description}</p> : null}</div>
      <div className="row">
        <button className="small" onClick={() => attempt(() => bridge.post(`${AREA}/answer-request`, { id: request.id, decline: true }), "The agent is told to go on without it").then(done)}>Decline</button>
        <button className="small primary" onClick={() => openDialog((close) => <AddDialog request={request} names={names} close={close} done={done} />)}>Add it</button>
      </div>
    </div>
  );
}

export function SecretsSection() {
  const names = useNames();
  const [view, setView] = useState<SecretsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const here = useRef(true);
  const load = useCallback(async () => {
    try {
      const answer = await bridge.get<Partial<SecretsView> | null>(`${AREA}/list`);
      if (!here.current) return;
      const known = Array.isArray(answer?.secrets);
      setView(known ? { secrets: answer!.secrets!, requests: answer!.requests ?? [] } : null);
      setError(known ? null : "The background service is older than this window. Restart it to keep secrets here.");
    } catch (err) {
      if (here.current) { setView(null); setError(said(err)); }
    }
  }, []);
  useEffect(() => {
    here.current = true;
    void load();
    // An agent may ask for one while the page is open.
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => { here.current = false; clearInterval(timer); };
  }, [load]);
  const done = () => void load();
  return (
    <Section id="secrets" title="Secrets"
      text="Passwords, keys and tokens agents can use without seeing them."
      more={["Windows keeps the values.", "Which tools may use them is under Tool permissions, in the group Secrets."]}
      actions={view ? <button onClick={() => openDialog((close) => <AddDialog names={names} close={close} done={done} />)}><Icon name="plus" />Add a secret</button> : null}>
      <div className="stack">
        {view?.requests.length ? <div className="table-box">{view.requests.map((request) => <RequestRow key={request.id} request={request} names={names} done={done} />)}</div> : null}
        <div className="table-box">
          {view ? (view.secrets.length ? view.secrets.map((secret) => <SecretRow key={secret.name} secret={secret} names={names} done={done} />)
            : <ListState kind="empty" title="No secrets yet" text="Add a key or a password once, and agents can sign in or call a service with it." />)
            : error ? <ListState kind="error" title="The secrets could not be listed" text={error} action={{ label: "Try again", icon: "refresh", run: done }} /> : <ListState kind="loading" text="Reading the secrets…" />}
        </div>
      </div>
    </Section>
  );
}
