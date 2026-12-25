# Secrets

Agents use the user's passwords, API keys, tokens and logins by name. The value goes from Windows
Credential Manager straight to where it is needed (a field in the agent's browser, an HTTP request,
a program's environment) and does not come back: answers, the action log and reports hold
`«secret:name»` where it stood.

## Tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `secret_list` | observe | The secrets this agent may use here: name, kind, description, where each may be used. Never a value. |
| `secret_fill { name, field, target, nth?, tab?, purpose? }` | outward | Fills `username`, `password` or `value` into one field of the agent's own browser. Only on the secret's sites. Submits nothing. |
| `secret_http { name, request, placement, key?, username_key?, purpose? }` | outward | `http_request` with the secret placed in it: `bearer`, `basic`, `header`, `query` or `body_field`. Redirects are not followed. Never to this computer itself or a link-local address. |
| `secret_request { name, kind?, description?, why, sites?, id?, wait_seconds? }` | observe | Asks the user to add a secret in the app. Waits, or gives an id to keep waiting with. |

Signing in to a site:

```
browser_open  { url: "https://example.com/login" }
secret_fill   { name: "example", field: "username", target: "Email" }
secret_fill   { name: "example", field: "password", target: "Password" }
browser_click { target: "button \"Sign in\"" }
```

Calling an API:

```
secret_http { name: "github-token", placement: "bearer", request: { url: "https://api.github.com/user" } }
secret_http { name: "shop", placement: "header", key: "X-Api-Key", request: { url: "https://api.shop.example/orders" } }
secret_http { name: "site", placement: "body_field", key: "auth.password", username_key: "auth.email",
              request: { url: "https://example.com/api/login", json: {} } }
```

With `basic`, a login gives its user name and password. For a key alone, `key` is the user name;
without `key` the secret itself is the user name and the password is empty.

## The user's rules for each secret

- **Agents** and **projects** that may use it; empty means any. An agent that may not use a secret
  is not told its name, only that there are others. A task's agent is matched exactly (`claude`);
  a session started elsewhere also by its program's name (`claude-code`).
- **Hosts**: `example.com` is that host alone, `*.example.com` its subdomains; a port
  (`localhost:3000`) or a scheme (`http://example.com`) counts when written. Without a scheme, a
  host outside this computer and the local network has to be reached over https.
  - Pages: a secret without hosts is not filled in anywhere.
  - Requests: a secret without hosts could go to any host, so the user is asked before each use
    (Allow once or Deny; no "for this task"). `secret_http` never sends a secret to this computer
    itself (localhost, 127.x, ::1, 0.0.0.0, or a name that points there) nor to a link-local
    address: anything an agent started could be what listens there.
  - Programs and windows (`secret_env`, `desktop_type` with `secret`): Switchyard cannot see where
    a program sends what it was given, so the user is asked before every such use, whatever the
    secret's hosts.
- **New secrets ask before each use** until the user turns that off.
- **Ask before use**: the user answers Allow once, Allow for this task or Deny. "For this task"
  covers the same secret in the same place until the task ends or the secret's rules change. One
  "Allow once" on a page covers both halves of a login. A "Deny" holds for ten minutes without a
  new question. A call waits up to 45 seconds, then says to make the same call again later; the
  question stays open.

Every use and every refusal is a line in `~/.switchyard/secrets-log.jsonl`: when, which secret, who
(caller, agent, task, project), how, where (an origin or a host), what for.

## Where things are

- Values: Windows Credential Manager, generic credentials named `switchyard:<name>`, encrypted by
  Windows for the signed-in user. At most 2560 bytes, at least 4 characters. A Switchyard with another
  `SWITCHYARD_HOME` uses `switchyard:<hash>:<name>`; `SWITCHYARD_SECRETS_PREFIX` sets the prefix (tests).
- Names, rules and counts: `~/.switchyard/secrets.json`. No value and no user name.
- A secret may instead stand for a credential another program stored (`target`, e.g.
  `git:https://github.com`), once the user mapped it. It is read, never written or deleted.

## For the other parts of the toolbox

The service is made when the toolbox starts, so it is there at any call:

```ts
import type { SecretsService } from "../secrets/index";

const secrets = box.service<SecretsService>("secrets", () => { throw new Error("The secrets service is not running."); });
const value = await secrets.resolveForEnv(caller, "github-token", "term_open: gh release (GITHUB_TOKEN)");
const hide = secrets.redactor();
```

- `resolveForEnv(caller: Caller, name: string, purpose: string): Promise<string>` checks the rules,
  asks the user if they say so, writes the use down and returns the value. `"name:username"` returns
  a login's user name. It throws a `ToolError` the agent can act on: let it through. It may wait 45
  seconds, so give the tool `maxSeconds` of 75 or more.
- `redactor(): (text: string) => string` hides every value in use. The function is live: values
  used after it was fetched are hidden too.
- `Toolbox.call` already runs every answer, picture caption and log record through it, also as
  `box.redact`. **Files are yours to clean**: run what you write to disk (logs, saved responses)
  through `redactor()` first.
- To fill a page's field: `box.browser.where(caller, tab?)`, then
  `box.browser.fillSecret(caller, { target, tab, origin, value, dots })`, which checks the origin and
  sets the value as one step in one document.

## The app's requests

At `/tools/area/secrets/<path>`, with the daemon's own token. A worker's token gets 403. No answer
holds a value or a user name.

| Request | Body | Answer |
| --- | --- | --- |
| `GET list` | | `{ secrets, requests }`; `stored: false` when Windows no longer has the value |
| `POST set` | `{ name, kind, value, username?, description?, agents?, projects?, hosts?, ask? }`, or `target` instead of `value` | `{ secret }` |
| `POST update` | `{ name, description?, agents?, projects?, hosts?, ask? }` | `{ secret }` |
| `POST delete` | `{ name }` | `{ deleted }` |
| `GET log` | `?name=&limit=` | `{ uses }`, latest first |
| `POST answer-request` | `{ id, value, … }` as for `set`, or `{ id, decline: true }` | `{ request }` |

Open requests are also in `GET /tools/view` under `areas.secrets.requests`. In `answer-request`,
`hosts` left out takes over the sites the agent suggested: show them to the user first.

## What is hidden, and what is not

Hidden: a value as it is, URL-encoded, in base64 (also inside longer data), in hex, escaped for
JSON or HTML, broken over lines, or cut off at either end; each long line of a value with many lines.
Values used in the last seven days are hidden from the moment the daemon starts.

Not covered:

- An agent that wants to see a value it may use can: a program that has it can print it reversed,
  and a server the agent runs can show what it received. This keeps values out of sight; the rules
  above (hosts, asking) decide who may use them.
- Everything running as the user can read the user's Credential Manager and the daemon's own token,
  agents with a shell included. Windows has no line between two programs of the same user.
- Pictures. A filled field shows dots, also a plain text one, but a page that draws itself again
  may lose them, and one that prints the value shows it in a screenshot.
- Files other tools write by themselves, such as responses saved by `browser_network`.
- An agent's own shell output, until it is in a Switchyard report.
- User names: `secret_fill` does not say them, but a later snapshot shows what is in the field.
