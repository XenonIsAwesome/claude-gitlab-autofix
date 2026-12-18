# gitlab-autofix: GitLab merge request autofix for Claude Code

`gitlab-autofix` is a Claude Code plugin whose mod gives local sessions the same autofix behaviour the desktop app has for GitHub pull requests, but for **GitLab merge requests** on gitlab.com and self-hosted GitLab (16.0 and later). When autofix is on for an MR the mod polls GitLab and wakes the agent on:

- new comments and review-thread replies (not resolved threads, not system notes, not the agent's own replies),
- failed pipelines, with the last 200 lines of each failed job's log,
- merge conflicts, approval changes, and merge or close.

The agent then fixes, commits, pushes to the MR's source branch, replies on the thread and resolves it. One session can watch **several MRs at once, across projects and hosts** (for example a Brazil MR and its matching NSTD MR), so an event on either wakes the same agent. The mod never merges, approves or changes MR settings.

It works in the **Code tab of the Claude desktop app** and in the **terminal** (`claude`). It does not touch the built-in GitHub autofix. Desktop WSL and SSH sessions and the VS Code extension are not supported (mods do not load there).

Requirements: Claude Code **2.1.352 or later** (the version this was built and tested on; mods themselves need 2.1.287 or later, and the exact minimum for the APIs used here is not verified on older builds). `git` is required; `glab` is optional.

## Install

### From a git URL (GitHub, or a mirror on your own GitLab: the steps are the same)

```
/plugin install gitlab-autofix --marketplace XenonIsAwesome/claude-gitlab-autofix
```

Or with a full git URL (use this for a mirror on your own network):

```
/plugin marketplace add https://gitlab.example.com/tools/claude-gitlab-autofix.git
/plugin install gitlab-autofix@gitlab-autofix-marketplace
```

The repository contains the compiled bundle (`hooks/register.js`), so a plain `git clone` of a release tag is installable with no build step and no network access beyond your git remote.

### From a local directory (development)

```
claude --plugin-dir /path/to/claude-gitlab-autofix
```

or, where no flag can be given (a session the desktop app starts), set `CLAUDE_CODE_PLUGIN_DIRS=/path/to/claude-gitlab-autofix`. After editing, run `/reload-plugins`. `npm run build` regenerates the bundle from `hooks/register.tsx` and `src/`.

### From the release zip

Download `gitlab-autofix-<version>.zip` from the GitHub release and unzip it into a plugin directory.

## Use

1. Check out the branch of an open MR in a session. The MR appears in the band above the prompt with autofix **off**.
2. Tick **Auto-fix CI & address comments** on its row. The mod fetches the state at once and delivers any failed pipeline or unresolved thread, then keeps polling.
3. When the agent opens a related MR in another project it calls `gitlab_autofix_watch`, and that MR is watched too.

In the terminal the band shows the same rows as text. Give the band the keyboard with `ctrl+x` then `tab`, then press the digit shown on a row (`1`...`9`) to toggle it.

### Slash commands

| Command | Behaviour |
| --- | --- |
| `/gitlab-autofix` | Show the watch list with state |
| `/gitlab-autofix watch <MR URL or group/project!IID> [note]` | Watch an MR with autofix on |
| `/gitlab-autofix unwatch <MR>` | Stop watching (also dismisses an ended MR) |
| `/gitlab-autofix on <MR>`, `off <MR>` | Toggle autofix for one MR |
| `/gitlab-autofix login <host URL>` | OAuth (PKCE) sign-in |
| `/gitlab-autofix doctor` | Reachability, TLS, auth in use, token scopes, GitLab version, `glab` |

### Agent tools

`gitlab_autofix_watch` (URL or `group/project!IID`, optional note such as "needs NSTD MR !12"), `gitlab_autofix_unwatch`, `gitlab_autofix_status`, `gitlab_autofix_reply` (reply on a thread, optionally resolve) and `gitlab_autofix_note` (top-level comment). Replies and notes carry a hidden `<!-- claude-gitlab-autofix -->` marker plus the line "Posted by Claude Code", and notes with the marker never wake the agent.

## Configuration

Set these in the plugin's options (`/plugin`, or `pluginConfigs` in settings).

| Option | Default | Meaning |
| --- | --- | --- |
| `hosts` | none | One entry per host: `URL key=value ...` |
| `pollIntervalSeconds` | 30 (min 10) | Poll interval |
| `maxFixAttempts` | 3 | Wake-ups per failure before "needs attention" |
| `logTailLines` | 200 | Log lines per failed job |
| `pathMap` | none | `group/project=/path/to/checkout`, one per entry |

A host entry looks like `https://gitlab.example.com auth=oauth client=APP_ID ca=/etc/ssl/corp.pem token_env=GITLAB_TOKEN insecure=false port=7658`. Keys: `auth` (`auto` (default), `token`, `glab`, `oauth`), `token_env`, `ca`, `client`, `port`, `insecure`. A host that is not listed is detected from the git remote and used with `auth=auto`.

For an MR in a project other than the session's directory, the delivered message names the project and the agent must find or clone a checkout (`pathMap` tells it where one lives) and never push from the wrong repository.

## Authentication

Credentials are resolved per host in this order (`auth=auto`): an explicit token, the `glab` CLI login, then a stored OAuth token.

- **Token.** Create a personal access token with the `api` scope (a `read_api` token can watch but cannot reply or resolve) and put it in an environment variable named by `token_env`. It is read when needed and never copied anywhere.
- **glab.** `glab auth login --hostname gitlab.example.com`. The mod asks `glab` for its token; if `glab` is not installed it is skipped silently.
- **OAuth (PKCE).** On the host, add an application (User Settings, Applications): not confidential, scope `api`, redirect URI `http://127.0.0.1:7658/callback` (the port is configurable with `port=`). Add `client=<Application ID> auth=oauth` to the host entry and run `/gitlab-autofix login <host URL>`. The browser opens, the redirect is received on the loopback port (this needs `node` on PATH; without it, copy the final URL from the browser and pass it to the same command). The refresh token is kept in the OS credential store (macOS Keychain, libsecret on Linux) where available, else in `~/.config/claude-gitlab-autofix/secrets.json` readable only by you, and refreshed automatically.

Tokens are never written to logs, the band, messages or `$.store`, and never put in URLs. A 401 or 403 shows "auth needed" in the band with the command to fix it and pauses that host (it is retried every 5 minutes).

### Private CAs and self-signed certificates

The mod honours `NODE_EXTRA_CA_CERTS` for hosts that need nothing else. Per host, `ca=/path/ca.pem` verifies against that CA, and `insecure=true` turns verification off for that host only (default off, shown in `/gitlab-autofix doctor`). Because the engine's HTTP call has no per-host TLS options, a host with `ca=` or `insecure=true` is reached through `curl` (which must be installed; on Windows 10 and later `curl.exe` ships with the OS). The request, including the token, is passed to `curl` on stdin, not on its command line.

## Air-gapped installs

At runtime the mod contacts only the GitLab hosts you configure or that your git remote names. It makes no calls to npm, GitHub, telemetry or update servers. Mirror this repository to a git remote on your network and install from it as above; the release tags contain the compiled bundle, so nothing is built or downloaded on the target machine.

## How it behaves

- One background poller per session handles all watched MRs (nothing is requested when nothing is watched). ETags are used where GitLab supports them; `429` honours `Retry-After`; network errors and `5xx` back off exponentially up to 5 minutes and show as a dimmed "offline" state without interrupting the agent.
- Events are queued while the agent is working and delivered when the session is idle, batched per MR per poll. Cursors are persisted per MR, so resuming a session never replays events.
- The same failure wakes the agent at most 3 times (`maxFixAttempts`); then the row shows **needs attention**. A new commit by someone other than the agent, or a different failure, resets the count. (The agent is told to put a `Claude-Autofix: yes` trailer in its commits so the mod can tell them apart.)
- Merged or closed MRs stay in the band, marked ended and no longer polled, until dismissed.
- Approval events are informational; the agent acts only if a comment or failure came with them. GitLab CE has no approvals API on most versions: there the poller simply sees none.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Band does not appear | Run `/gitlab-autofix`; the band is hidden until an MR is watched or discovered. Check the branch has an open MR and the git remote points at the GitLab host. |
| "auth needed" | `/gitlab-autofix doctor` shows which method was tried; set `token_env`, run `glab auth login`, or `/gitlab-autofix login`. |
| TLS error in `doctor` | Add `ca=/path/to/ca.pem` to the host entry (or `NODE_EXTRA_CA_CERTS`). |
| Replies cannot be posted | The token needs the `api` scope (see `doctor`). |
| MR under a sub-path (`https://example.com/gitlab`) | Add the host with its full URL including the path. |
| Nothing is delivered | The agent may be busy: events wait for idle. Check `/gitlab-autofix` for "needs attention" or "offline". |

## Development

```
npm ci
npm run lint && npm run typecheck && npm test      # unit tests, no network
npm run test:integration                            # in-process GitLab fake; real GitLab CE if GITLAB_CE_URL/GITLAB_CE_TOKEN are set
eval "$(scripts/gitlab-ce.sh up 16.0.10-ce.0)"      # throwaway GitLab CE + runner in Docker
claude plugin validate . && claude plugin test .    # in the real engine
npm run build                                       # regenerate hooks/register.js (commit it)
npm run release:check -- --bundle                   # versions agree and the bundle is fresh
```

Releases: `node scripts/release.mjs set X.Y.Z`, commit, tag `vX.Y.Z`, push the tag. The workflow runs the full tests, verifies the tag's committed bundle against a fresh build and attaches `gitlab-autofix-X.Y.Z.zip` to a GitHub release.

See `docs/SPEC.md` (the specification), `docs/DECISIONS.md` (choices made while implementing), and `docs/DESKTOP-CHECK.md` (manual desktop checklist).
