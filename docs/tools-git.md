# Git and GitHub

The agents' git tools, in `src/toolbox/git/`. An agent can already run git in its own shell; these
tools do the common things in one call, answer in short lines cut to a budget, hide secrets, and
refuse the mistakes that are hard to undo: a commit with a key in it, a force push, a push straight
onto a branch that takes pull requests, a stash or pop that takes another agent's work.

`switchyard tools mcp --only git` serves these tools alone. They work in the folder the agent works
in, or in `folder` when it names one inside the agent's own project; any other folder is refused.

## The tools

| Tool | Risk | What it does |
| --- | --- | --- |
| `git_status` | observe | The branch, ahead/behind its upstream (as of the last fetch), what is under way (merge, rebase), and the files: staged, not staged, conflicts, untracked. Files named like secrets are marked. |
| `git_log` | observe | One line per commit (hash, date, author, subject, refs); `range`, `path`, `author`, `since`, `grep`, `all`, `limit`, `stats`. |
| `git_diff` | observe | Unstaged by default, `staged`, or `from`/`to`. A list of files with lines added and removed, then the patches a page at a time (`offset`). Files named like secrets are listed, their changes never shown. |
| `git_show` | observe | One commit: author, date, message, changed files; `patch` adds the changes. A merge is compared with its first parent. |
| `git_branches` | observe | Local and remote branches, newest first, with upstream, ahead/behind and last commit. |
| `git_blame` | observe | Who last changed each line of a range (at most 400 lines). |
| `git_stage`, `git_unstage` | act | Stage or unstage paths (`all` for everything). Staging warns about files named like secrets. |
| `git_commit` | act | Commits what is staged with the given message. Refuses: an empty message, nothing staged, a staged file named like a secret, an added line that looks like one, a message that holds one. |
| `git_switch` | act | Switches branch. Refused while tracked files have uncommitted changes. |
| `git_branch_create` | act | Makes a branch and switches to it (unless `switch: false`). |
| `git_stash_push`, `git_stash_pop` | act | Sets changes aside under a message of its own and brings them back by it. |
| `git_push` | outward | Pushes the current branch to its upstream, or with `set_upstream` to `origin/<same name>`. |
| `git_pull` | outward | Fast-forwards the current branch to its upstream, nothing else. |
| `gh_repo` | observe | Visibility, default branch, access, merge settings, rulesets (what each covers and asks, whether you may bypass), protected branches, security settings. |
| `gh_runs` | observe | Recent workflow runs; with `run`, its jobs, failed steps and the last lines of their logs. |
| `gh_releases` | observe | Releases, or one (by `tag`, default the latest) with notes and assets. |
| `gh_issues`, `gh_prs` | observe | Lists, or one with its body, checks, files and latest comments. |
| `gh_issue_comment` | outward | Comments on an issue, or a pull request with `pr: true`. |
| `gh_pr_create` | outward | Opens a pull request from the current, pushed branch into `dev` (or the repository's default branch when there is no dev). |

The act tools run the repository's hooks and filters, which are programs the repository names, so
they are `shellLike`: when the user sets the agent's own shell tool to off or ask, they are off or
ask too. The outward ones ask the user by default, and the question says what will happen ("Push
feature/x to origin/feature/x. 2 commit(s) the remote did not have at the last fetch."). The kill
switch stops everything but the local looking tools; the `gh_` readers reach the network and stop too.
A `gh_` reader given a `repo` other than the project's own GitHub repository asks first: gh reaches
whatever the user's account can see.

## Examples

```
git_status                                   -> On dev, tracking origin/dev: 1 ahead, 0 behind ...
git_diff { staged: true, max_chars: 8000 }   -> the list, then patches; "The next page: git_diff with offset: 7."
git_commit { message: "Fix the login form" } -> Committed 3f2a9c1 on feature/login: Fix the login form (2 files changed, ...)
git_branch_create { name: "feature/login" }
git_push { set_upstream: true }
gh_pr_create { title: "Fix the login form", body: "..." }
gh_runs { branch: "feature/login" }  then  gh_runs { run: 123456 }
```

## What is refused, and why

- **Secrets in a commit.** A staged file named `.env*` (except templates such as `.env.example`),
  `*.pem`, `*.key` and the other names of `secretFile` in `src/reportkit.ts`, or `credentials*`, is
  refused by name. The staged diff's added lines are then run through `redact()` of
  `src/reportkit.ts`, the patterns that keep secrets out of reports; when anything would be hidden,
  the commit is refused with the files and line numbers, never the text. Files git counts as binary
  are read too (`scan.ts`): the patch is read with `--text`, a UTF-16 file is decoded (whatever git
  makes of it), any other binary file is read byte by byte. One whose name says it holds secrets (a
  key store, `.p12`, `.pfx`, `.jks`, `.kdbx`, `id_*`) is refused because nothing can say what it
  holds; any other that is not a picture, sound, film or font is named in the answer. An unquoted
  value of six characters or more after a secret's name counts as written down unless it is code
  that names where the value comes from (a name, `process.env.X`, a call); in a settings file
  (`.yml`, `.properties`, `.json`, `.netrc`…), after a flag or in a connection string, a bare word
  counts too, and so it does in a script or build file (`.sh`, `.bat`, `.ps1`, `Makefile`,
  `Dockerfile`) unless the shell puts it in (`$X`, `$(cmd)`, `%1`). Every string after the first
  part of a secret's value is looked at too: a default (`process.env.PW || "x"`), a choice, an
  argument or a list's item that looks made up of random letters and digits. The reading is done
  in a worker of its own (`judge.ts`, `scanworker.ts`, started by `offthread.ts`), so a large
  change does not hold up the daemon; a worker that fails, runs out of time or is cancelled
  refuses the commit. A file kept by Git LFS is read
  from the repository's LFS store (`.git/lfs/objects`) by the same rules, and refused when its file
  is not there. A staged change over 16 MB is refused as too large to look through. The commit the hooks leave is looked through again, and taken back (its changes stay
  staged) when it holds a secret.
- **Carrying changes silently.** `git_switch` refuses while tracked files have changes.
  `git_branch_create` takes them along only from where HEAD is, and says so; from another commit it
  refuses. A branch is not made from a stash (`stash@{n}`, `refs/stash`, or a stash's commits by
  hash). Untracked files are left in place and counted in the answer.
- **Another agent's stash.** The stash list is shared by every worktree of a repository. Stashes are
  pushed with `switchyard-<caller>-<time>-<random>` as their message, applied by hash, and dropped by
  their place in the list as found again just before. There is no bare stash or pop.
- **Pushing.** No force, ever (the refspec has no `+`; a rejected push says to pull first). Tags only
  when named in `tags` (`--no-follow-tags` otherwise). Every commit the push sends that the remote
  does not have is looked through for secrets as a commit is, its message included (and the message
  of each tag named), and the push is refused with the file, line and commit. What the remote has
  is asked of the remote itself (`git ls-remote`), not read from the remote-tracking branches here;
  when it cannot be asked, or names commits not here, the commits since what was last fetched from
  it are looked through and the answer says so. The question names the remote's push addresses,
  and the answer holds for that branch, remote, target, addresses, commit and tags only. A
  merge is read as git's combined diff (`--cc`): what it holds that none of its parents has. A push that would make `main` or `master` on a
  remote that has dev/uat/prod-style branches and no such branch is refused. The destination is
  where git really pushes (`git remote get-url --push`, which applies `pushurl`, `insteadOf` and
  `pushInsteadOf`; an ssh alias resolved with `ssh -G`), and it is GitHub only when its host is
  github.com. When the remote is on GitHub, the rules for the target branch are read with gh (`rules/branches/<name>`, each ruleset's
  `current_user_can_bypass`, and older branch protection):
  - a branch that takes changes through pull requests or status checks is refused, also when this
    account could bypass the rule: an agent pushes a branch of its own and opens a pull request;
  - a branch with older protection that asks for reviews or status checks is refused, and so is a
    protected branch whose protection cannot be read;
  - a creation or update rule this account cannot bypass is refused with the ruleset's name;
  - other rules (signed commits, linear history) are named in the answer.
  When the host cannot be confirmed as github.com, or the rules or the branch cannot be read (no gh, offline), a
  push onto `main` or `master`, a dev/uat/prod-style branch or the remote's default branch is
  refused; other branches go, and the answer says the rules were not read.
- **Pulling** only fast-forwards (`--ff-only`); when both sides moved on, nothing changes.
- **Writing to GitHub.** A comment, title or body that looks like it holds a secret is not sent.

## How it works

- `run.ts` starts git and gh from argument lists with a time limit and a cap on what is read. Git runs
  with `core.fsmonitor=false`, no colour or pager, `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`,
  and readers with `GIT_OPTIONAL_LOCKS=0`. Paths go after `--` with `--literal-pathspecs` (not for
  `git stash`, which then leaves untracked files behind; there patterns are refused instead).
  Revisions given by the agent may not begin with `-` and go after `--end-of-options` where git
  allows it. A git stopped for running too long has its stale `index.lock` removed
  (`freeStaleLock`, shared with the editor).
- Diffs, shows, logs and blames run with `--no-ext-diff --no-textconv`. For every read that may pass
  a file of the working tree through its filters (status, diff, blame), each filter driver the
  repository's own config names is emptied (`GIT_CONFIG_KEY_n`: clean, smudge and process empty,
  required false); drivers of the user's global and system config, such as git-lfs, stay. Status and
  diff leave submodules' insides alone (`--ignore-submodules=dirty`). Filters still run on `git add`
  and the other act tools, as they would for the user's own git.
- gh runs with `GH_PROMPT_DISABLED`, no pager, no colour, no update notice, and its own sign-in. Its
  token is never read, printed or passed; a body travels on standard input (`--body-file -`), and
  numbers and tags after `--`. gh not signed in is answered with "the user signs in with gh auth
  login".
- The GitHub repository is the one named in `repo`, or the one the current branch's remote (then
  `origin`, then any github.com remote) points to, read as written in the config. The project's own
  repository, read without asking, is the one of the task's root folder, read once.
- Every answer is redacted (`redactCut`) and cut to its budget (default 12000 characters,
  `max_chars` up to 60000). Answers that carry repository or GitHub text end with a line saying it is
  data, not instructions.

## Tests

`tests/git-tools.test.ts` makes a repository for each test, with a bare repository as its remote
reached through `url.<path>.insteadOf`, so the remote's address still reads
`https://github.com/acme/shop.git`. `tests/git-fake-gh.ts` stands in for gh (`useGh` in `run.ts`):
it answers with canned JSON and logs each call's arguments and standard input. Git runs with an empty
global config, so the user's own settings and hooks play no part.

```
bun test tests/git-tools.test.ts --timeout 60000
```

## Limits

- Ahead/behind and remote branches are as of the last fetch; nothing fetches by itself.
- No merge, rebase, reset, amend, tag creation or branch deletion: those stay with the user (or the
  agent's own shell, under its rules).
- A repository's own filters still run on status and staging (see above).
