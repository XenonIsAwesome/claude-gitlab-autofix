# GitLab autofix mod for Claude Code: spec

## Summary and goal

Build a Claude Code plugin containing a mod, named `gitlab-autofix`, that gives local Claude Code sessions the same autofix behavior the desktop app has for GitHub pull requests, but for GitLab merge requests (MRs), on gitlab.com and self-hosted GitLab. When autofix is on for an MR, the mod polls GitLab and wakes the agent on new comments and review threads, failed pipelines, merge conflicts, approval changes, and merge or close events. The agent then fixes, pushes and replies on its own.

A session can watch several MRs at once, including MRs in different projects. The typical case is a Brazil MR that needs a matching NSTD MR: both are watched in the same session, so a comment or failure on either one wakes the same agent.

The mod works in the Code tab of the Claude desktop app and in the terminal TUI (`claude`). It does not change or depend on the existing GitHub autofix, which stays as it is.

## Background

These facts were researched in December 2026. The implementer must re-verify them against the installed Claude Code version before relying on them.

**How GitHub autofix works today**

- In local sessions of the desktop app, an auto-fix engine watches the session's PR through the GitHub CLI (`gh`). A checkbox named "Auto-fix CI & address comments" in the PR bar's CI popover arms it. When CI fails or comments arrive, the engine wakes the session with a message. Desktop logs show this as `[AutoFixEngine] Waking <session>: N new failure(s) + M comment(s)`.
- The agent can also arm the monitor itself through a local PR-monitor tool (`set_monitor` / `get_status`, exposed as `mcp__ccd_pr__*`).
- Known limit: the desktop monitor subscribes only to the first PR a session creates ([issue 65488](https://claudeissues.com/issue/65488-bug-desktop-app-auto-fix-monitoring-only-subscribes-to-the-first-pr-created-in-a)). This mod must not share that limit.
- In the terminal, `/autofix-pr` starts a cloud session that watches the PR through the Claude GitHub App ([docs](https://code.claude.com/docs/en/claude-code-on-the-web#auto-fix-pull-requests)). It needs GitHub and cannot work for GitLab, so it is not a model for this mod.
- GitHub emits no webhook on base-branch merge conflicts. A polling design can detect them.

**What a mod is**

- A mod is a Claude Code plugin with a hooks module (JavaScript or TypeScript) that runs inside Claude Code. It works in the terminal and in the desktop Code tab, but not in desktop WSL or SSH sessions ([overview](https://code.claude.com/docs/en/plugins/mods/overview)).
- It can draw panes, bands above the prompt and message rows, run subprocesses (`$.process.run`), make HTTP requests (`$.http.fetch`), keep state (`$.store`, `$.state`), register slash commands, and react to session events. Type declarations live in [claude-code.d.ts](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts); limits are in the [reference](https://code.claude.com/docs/en/plugins/mods/reference).
- There is no render site for the desktop app's native PR bar. This is why the mod draws its own band (see Decisions).

## Scope and non-goals

**In scope for v1**

- GitLab MR watching and autofix for local sessions in the desktop Code tab and the terminal TUI, on Linux, macOS and Windows.
- Self-hosted GitLab (including air-gapped) and gitlab.com, equally supported, with several hosts configured at once.
- Multiple MRs per session, across projects and hosts.
- A band above the prompt that shows watched MRs and their autofix toggles.
- Slash commands and agent tools for adding, removing and inspecting watched MRs.
- Three auth methods: the `glab` CLI login, personal access tokens, and OAuth (PKCE).

**Non-goals**

- Changing or extending the existing GitHub autofix, or adding GitHub support to this mod.
- Cloud sessions, `/autofix-pr`, GitLab webhooks, or any server component.
- Auto-merge. The mod never merges an MR.
- Drawing inside the desktop app's native PR bar (not possible with the mod API).
- Desktop WSL and SSH sessions (mods do not run there), and the VS Code extension.

## Decisions made

These were chosen by the user. The implementer must not re-open them.

| Topic | Decision |
|---|---|
| Form | One Claude Code plugin containing a mod. It works in the desktop Code tab and the terminal TUI. |
| GitLab targets | gitlab.com and self-hosted, treated equally. |
| Event delivery | Local polling from the mod, the same model as the desktop app's local GitHub engine. No webhooks, no cloud sessions. |
| Autonomy | Full autofix. The agent fixes, pushes and replies on its own. |
| Extra MRs | The agent adds them through an agent tool. The user can add them manually with a slash command. |
| UI | A band above the prompt, styled like the native PR bar: per-MR rows with CI status and an "Auto-fix CI & address comments" checkbox. The same content in the TUI. The native PR bar is not required, because the mod API cannot draw there. |
| Auth | `glab` CLI login, personal access token, and OAuth with PKCE, all supported. |
| Events | New comments and review threads, pipeline and CI job failures, MR merged or closed, merge conflicts, and approval changes. |
| Loop guard | A marker on agent-written comments, plus a cap of 3 fix attempts per failure. |
| Persistence | The watch list and toggles persist per session. Polling resumes when the session is resumed. |
| Platforms | Linux, macOS and Windows. |
| Testing | Self-hosted GitLab CE in Docker at several versions. |
| Repo and CI | GitHub, with GitHub Actions for tests and release on tag. |
| Install | A plugin marketplace repo (git URL) and a local plugin directory for development. |
| Implementer autonomy | Fully autonomous, with a report at the end. |
| Spec location | This doc, with a copy saved as `docs/SPEC.md` in the repo. |

## Requirements

Each requirement has an ID so the verification sub-agent can cite it.

**R1. MR discovery and the watch list**

- R1.1 On session start and on each branch change, the mod looks for an open MR whose source branch is the session's current branch, using the git remote to find the host and project. A found MR is listed in the band with autofix off.
- R1.2 The watch list holds any number of MRs, each identified by host, project path and MR IID, across different projects and hosts. Watching one MR must never replace or hide another (the GitHub engine's first-PR-only bug).
- R1.3 The agent adds an MR to the list with the `gitlab_autofix_watch` tool, for example right after it opens a related MR in another project. Each MR can record a free-text note such as "needs NSTD MR !12".
- R1.4 The user adds, removes and toggles MRs with slash commands (see Interfaces) and with the band's checkbox.
- R1.5 An MR that is merged or closed stays in the band, marked as ended and no longer polled, until the user dismisses it. The agent is told once about the merge or close.

**R2. Polling**

- R2.1 One background poller per session handles all watched MRs with autofix on. The default interval is 30 seconds and is configurable. It sends no request when nothing is watched.
- R2.2 Each cycle fetches, per MR: the MR record (state, merge status, approvals), notes and discussions newer than the stored cursor, and the head pipeline with its jobs. Requests use ETags or `updated_after` where GitLab supports them, to stay inside rate limits.
- R2.3 On HTTP 429 the poller honours `Retry-After`. On network errors and 5xx it backs off exponentially up to 5 minutes and recovers silently. Failures show as a dimmed state in the band and never interrupt the agent.
- R2.4 Event cursors (last note ID, last pipeline ID handled) persist per MR, so a restart does not replay old events.

**R3. Events that wake the agent**

- R3.1 New comment or review thread reply by someone other than the agent. Resolved threads and system notes are ignored. Each event carries the author, the text, the file and line for diff notes, and the thread ID.
- R3.2 Pipeline failure: when the head pipeline of an MR ends as failed, the event lists the failed jobs, each with the last 200 lines of its log. Cancelled and skipped pipelines are not failures.
- R3.3 MR merged or closed.
- R3.4 Merge conflict: the MR's merge status becomes `cannot_be_merged` or `has_conflicts`.
- R3.5 Approval changes: an approval added or removed, or the required-approvals state changing.
- R3.6 Events are batched per MR per poll cycle into one message. A message names the MR, its web URL, and the events.
- R3.7 Events are queued while the agent is working and delivered when the session is idle (see R4.1). Duplicate events (same note ID or pipeline ID) are never delivered twice.

**R4. Delivery and agent behavior**

- R4.1 A delivery is a user-style message submitted into the session through the mods API (`$.prompt.submit` or the closest equivalent in the installed version), which also wakes an idle session. The implementer must confirm the exact call from the type declarations and tests.
- R4.2 The delivered message tells the agent what it should do: investigate, fix what is clearly asked for, commit and push to the MR's source branch, reply on the GitLab thread it addressed and resolve that thread, and ask the user only when a comment is ambiguous or architecturally significant.
- R4.3 The agent works on the right repository for each MR. For an MR in a project other than the session's working directory, the message states the project and the agent must find or clone a checkout (the project root or a user-configured path map), never push from the wrong repository.
- R4.4 The mod does not run git or edit code itself. The agent does the fixing.

**R5. Loop guard**

- R5.1 Every comment the agent posts through the mod's tools carries a hidden marker (an HTML comment such as `<!-- claude-gitlab-autofix -->`) plus a visible line "Posted by Claude Code". Notes with the marker are ignored as events.
- R5.2 The mod counts fix attempts per MR per failure signature (failed job names plus pipeline ref). After 3 attempts on the same failure it stops waking the agent for that failure and shows a "needs attention" state in the band. A new commit by the user or a different failure resets the count.

**R6. Auth**

- R6.1 Credentials are resolved per host in this order: explicit token in plugin config or environment, then the `glab` CLI login for that host, then a stored OAuth token.
- R6.2 OAuth uses the authorization code flow with PKCE against a user-registered application on the host. The mod reads its client ID from config, opens the browser for sign-in, receives the redirect on a loopback port, and stores the refresh token in the OS credential store where available, else in a file readable only by the user. It refreshes tokens automatically.
- R6.3 Tokens are never written to logs, the band, messages, or `$.store`, and never put in URLs.
- R6.4 Self-hosted hosts may use a private CA. The mod honours `NODE_EXTRA_CA_CERTS` and a per-host `caFile` option, and has an explicit per-host `insecureSkipVerify` that defaults to false.
- R6.5 A 401 or 403 shows an "auth needed" state with the command to fix it, and the poller pauses for that host.

**R7. UI (desktop and TUI)**

- R7.1 A band above the prompt lists watched MRs, one row each: project and `!IID`, title, pipeline status, count of unresolved threads, state (open, conflict, ended, needs attention, auth needed), and the checkbox "Auto-fix CI & address comments". The band is hidden when no MR is watched or discovered.
- R7.2 The checkbox toggles that MR's autofix. Turning it on immediately fetches state and delivers any outstanding failures or unresolved threads, as the GitHub checkbox does.
- R7.3 In the desktop app the band uses `Button`, `Box` and `Text` elements. In the terminal it renders the same data as text rows with a hotkey to toggle. The mod checks which surface it runs on and degrades to a plain status line plus command output where nothing draws.
- R7.4 Each event delivery also leaves a one-line notice in the transcript, such as "GitLab autofix: 1 failed job, 2 new comments on group/brazil !41".

**R8. Configuration and state**

- R8.1 Plugin `userConfig` fields: hosts (URL, auth method, optional token env name, optional `caFile`, optional OAuth client ID), poll interval, attempt cap, log tail length, and an optional path map from project path to local checkout.
- R8.2 Per-session state (watch list, toggles, cursors, attempt counts) is kept so that resuming the session restores it and polling restarts. It uses `$.store` or `$.state`, whichever the installed version supports for per-session data.

**R9. Robustness**

- R9.1 It supports GitLab CE and EE versions from 16.0 to the latest, and uses only REST v4 endpoints that exist in all of them.
- R9.2 If a GitLab project or MR is deleted or access is lost, the row shows that state and polling for it stops. Nothing crashes the hooks module.
- R9.3 A hook that exceeds Claude Code's time limits must not block the UI. Slow work runs in the background poller, not in render hooks.

## Architecture and stack

The repo is one Claude Code plugin. The layout follows the [mod file layout](https://code.claude.com/docs/en/plugins/mods/reference#files):

```
gitlab-autofix/
├── .claude-plugin/plugin.json      manifest, userConfig fields
├── .claude-plugin/marketplace.json marketplace entry (repo is also a marketplace)
├── hooks/hooks.json                modules: ["./register.js"]
├── hooks/register.ts               entry: exports register(on, options)
├── src/                            see modules below
├── types/index.d.ts                PluginState values
├── test/                           unit, integration, e2e
└── docs/SPEC.md                    this spec
```

**Language and build.** TypeScript, compiled to a single bundled ES module with no runtime dependencies, so that an air-gapped install is a git clone. The compiled output is committed or attached to releases (see Build and release). Node built-ins and the mods API (`$.http.fetch`, `$.process.run`, `$.fs`, `$.store`) are preferred over npm packages.

**Modules in ****src/**

- `gitlab/client`: a small REST v4 client (MR, notes, discussions, pipelines, jobs, job trace, approvals), with ETag handling, pagination, rate-limit and retry logic.
- `auth/`: token, `glab` and OAuth PKCE providers behind one interface, resolved per host.
- `watch/state`: the watch list, toggles, cursors and attempt counters, with persistence.
- `watch/poller`: the single background loop, diffing fetched state against cursors, emitting typed events.
- `watch/deliver`: batching, idle queueing, deduplication, message text, and the loop guard.
- `ui/`: the band, the transcript notices and the TUI fallback.
- `commands/` and `tools/`: slash commands and agent tools (see Interfaces).
- `discovery/`: git remote parsing and branch to MR lookup, including SSH and HTTPS remotes and subpath-hosted GitLab.

**Key design rules**

- Network and subprocess work happens only in the poller and command handlers. Render hooks read cached state.
- Every event type is a pure function of (previous cursors, fetched state), so it can be unit-tested without Claude Code or GitLab.
- The mod never touches the existing GitHub autofix code paths or the app's PR monitor.

## Platforms, environment and constraints

- **Operating systems:** Linux, macOS and Windows, for both the desktop Code tab and the terminal. Paths, process spawning, credential storage and line endings must work on all three. Desktop WSL and SSH sessions are out of scope because mods do not load there.
- **Claude Code versions:** the minimum is the oldest version that supports every mods API and render site the mod uses. The implementer finds it from the type declarations for the installed build and records it in `plugin.json` and the README. Mods need at least v2.1.287 in the terminal, and the desktop app bundles its own copy ([overview](https://code.claude.com/docs/en/plugins/mods)).
- **Air-gapped use:** the user's GitLab runs on a network with no internet. At runtime the mod must need nothing except the configured GitLab hosts. It makes no calls to npm, GitHub, telemetry or update servers. Installing from a git URL must work against a git remote on that network, so the repo must contain everything needed to run (the compiled bundle).
- **Private CAs:** self-hosted GitLab often uses an internal CA (see R6.4).
- **GitLab:** REST API v4 only, GitLab 16.0 and later, Community and Enterprise editions, including GitLab served under a relative URL path.
- **Optional tools:** `glab` and `git` are used if present. The mod works with a token alone when `glab` is absent.

## Interfaces and configuration

**Slash commands** (Claude Code prefixes the plugin name, so exact names follow its convention)

| Command | Behavior |
|---|---|
| `/gitlab-autofix` | Show the watch list with state, as text. Same data as the band. |
| `/gitlab-autofix watch <MR URL or group/project!IID>` | Add an MR to the watch list with autofix on. |
| `/gitlab-autofix unwatch <MR>` | Remove an MR. |
| `/gitlab-autofix on <MR>` and `off <MR>` | Toggle autofix for one MR. |
| `/gitlab-autofix login <host>` | Run the OAuth PKCE flow for a host. |
| `/gitlab-autofix doctor` | Check each configured host: reachability, TLS, auth method in use, token scopes, GitLab version, and `glab` availability. |

**Agent tools** (the agent calls these; implement through the mods API's tool registration, or an in-process MCP server if the mods API has no tool registration)

| Tool | Purpose |
|---|---|
| `gitlab_autofix_watch` | Add an MR (URL or project and IID) with an optional note. Returns the MR's current state. |
| `gitlab_autofix_unwatch` | Stop watching an MR. |
| `gitlab_autofix_status` | List watched MRs with state, pipeline status, unresolved threads and attempt counts. |
| `gitlab_autofix_reply` | Post a reply on a thread with the loop-guard marker, and optionally resolve the thread. The agent uses this instead of raw API calls so replies are marked. |
| `gitlab_autofix_note` | Post a top-level MR comment with the marker. |

**UI.** The band described in R7. In the desktop app it is a mod band above the prompt. In the terminal it is the same band as text rows, with a documented hotkey to move between rows and toggle. Colors follow the app theme.

**Configuration** is declared as `userConfig` in `plugin.json` ([docs](https://code.claude.com/docs/en/plugins/components#user-configuration)):

- `hosts`: a list of `{ url, auth: token | glab | oauth | auto, tokenEnv?, caFile?, oauthClientId?, insecureSkipVerify? }`. The default is `auto`, which follows the order in R6.1. A host not listed is auto-detected from the git remote and used with `auto`.
- `pollIntervalSeconds` (default 30, minimum 10), `maxFixAttempts` (default 3), `logTailLines` (default 200), `pathMap` (project path to local checkout).

Secrets given as `tokenEnv` are read from the environment at use time. The mod does not copy them anywhere.

## Testing strategy

The primary test target is real self-hosted GitLab CE in Docker. Tests must run in GitHub Actions and locally.

- **Unit tests:** the event diffing (R3), cursor handling, loop guard (R5), message batching and deduplication (R3.6, R3.7), remote URL parsing, config merging, and the auth provider order (R6.1). They run without network.
- **Integration tests against GitLab CE:** run a matrix of GitLab CE versions: the oldest supported 16.x, one 17.x, and the latest. Each run starts the container, creates a user, tokens and projects through the API, and registers a runner that executes a tiny pipeline. The tests then create MRs, post comments and threads, fail and fix pipelines, create conflicts, approve, merge and close, and assert the exact events the poller emits. At least one scenario uses two MRs in two different projects in one session (the Brazil and NSTD case).
- **Mod tests:** use `claude plugin test` ([docs](https://code.claude.com/docs/en/plugins/mods/test)) for the hooks module, with a fake `$` where the runner supports it.
- **End-to-end in the terminal:** run real Claude Code in a virtual display (Xvfb) inside a terminal emulator against the GitLab CE container, with a mock model server so no real model credits are needed. Check that the band appears, the checkbox toggles, an event wakes the agent, and the delivered message text is correct. If a mock server is impractical, use the cheapest available real model and keep the test short.
- **Desktop app:** a manual checklist in `docs/DESKTOP-CHECK.md`, since the desktop app cannot run in CI. The implementer runs it if the desktop app is reachable, and otherwise lists it as unverified in the final report.
- **Failure cases covered:** 401 and 403, 429 with `Retry-After`, 5xx and timeouts, deleted MR, force-pushed branch, self-signed certificate with `caFile`, GitLab under a relative URL path, and a token with too few scopes.
- **Cross-platform:** unit tests and the bundle build run on Linux, macOS and Windows runners in CI. Integration tests run on Linux.

## Build, release and delivery

- **Repo:** a new GitHub repository named `claude-gitlab-autofix`. The repo is both the plugin and a plugin marketplace, so a user can add it by git URL and install the plugin from it ([install docs](https://code.claude.com/docs/en/plugins/install)). The repo can be mirrored to the user's self-hosted GitLab and installed from there with the same steps.
- **Build:** a script bundles `hooks/register.ts` and `src/` into one dependency-free ES module, `hooks/register.js`, which is committed on release tags so that a git clone of a tag is directly installable offline.
- **GitHub Actions, on every push and pull request:** lint, type-check, unit tests on Linux, macOS and Windows, `claude plugin validate`, and the GitLab CE integration matrix on Linux.
- **GitHub Actions, on a tag ****v*****:** run the full tests, build the bundle, verify that the tag's committed bundle matches a fresh build, and create a GitHub release with `gitlab-autofix-<version>.zip` attached (plugin directory contents, ready to copy into a plugin directory).
- **Versioning:** semantic versions, kept in `plugin.json`, `marketplace.json` and `package.json` by the release script, which fails if they disagree.
- **Local development:** `README.md` documents running the plugin from a local directory with `--plugin-dir` or `CLAUDE_CODE_PLUGIN_DIRS`, and reloading it with `/reload-plugins`.
- **Docs in the repo:** `README.md` (install on desktop and terminal, config, auth setup for each method, troubleshooting, air-gap notes), `docs/SPEC.md` (this spec), `docs/DESKTOP-CHECK.md`, and `CHANGELOG.md`.

## Instructions for the implementer

- **Autonomy:** work fully autonomously from an empty repository and report at the end. Do not ask the user to approve milestones. Ask only if a decision blocks you and neither this spec nor its Assumptions answer it. Record every such choice in `docs/DECISIONS.md`.
- **Start by verifying the platform.** Load the built-in `plugin-authoring` skill (run `/plugin-authoring`). Read the type declarations for the installed Claude Code build. Confirm, and write down in `docs/DECISIONS.md`, how your build supports each item below. Where one is missing, pick the closest alternative and keep the user-visible behavior in this spec.
  - Waking an idle session with a delivered message (R4.1).
  - Registering agent tools (or the in-process MCP server fallback).
  - Registering slash commands.
  - Per-session persistence (R8.2).
  - Drawing a band with a checkbox in the desktop app, and the terminal fallback (R7).

- **Native PR bar:** do not try to change the app's own PR bar or its monitor. If you see a clean documented way to feed it, mention it in the final report as a follow-up and do not implement it.
- **Order of work:** first the GitLab client, auth and poller with unit tests. Then the GitLab CE integration harness. Then delivery and the loop guard. Then the UI and commands. Then the release workflow and docs.
- **Evidence of UI work:** for the terminal band, capture screenshots from the virtual display and keep them in `docs/screens/`. If the desktop app is reachable on the machine, check the desktop band too and record the result in `docs/DESKTOP-CHECK.md`.
- **Style:** small modules, no dependencies unless a clear need is written in `docs/DECISIONS.md`, no secrets in logs, tests for every requirement ID.

## Acceptance criteria

The work is done when all of these hold, shown by passing tests or recorded evidence:

- Installing the plugin from the repo's git URL and from a local directory works in the terminal, and loads in the desktop Code tab, with the mod listed as active.
- In a session on a branch with an open GitLab MR, the MR appears in the band with autofix off. Ticking the checkbox turns autofix on and delivers any existing failure or unresolved thread (R7.2).
- Against GitLab CE 16.x, 17.x and the latest, a new comment, a failed pipeline, a merge conflict, an approval change, and a merge or close each produce exactly one delivered event (R3), and a restart does not replay them (R2.4).
- Two MRs in two different projects can be watched in one session, and an event on either wakes the agent with the right project named (R1.2, R4.3).
- The agent can add an MR with `gitlab_autofix_watch`, and the user can add one with `/gitlab-autofix watch`.
- The agent's own replies do not retrigger it, and a failure that persists after 3 attempts stops waking the agent and shows "needs attention" (R5).
- All three auth methods work against a test instance, tokens never appear in logs or messages, and a private CA works through `caFile` (R6).
- The terminal end-to-end test shows the band, a toggle, and a wake-up caused by a real GitLab event.
- The plugin makes no network request other than to configured GitLab hosts.
- The GitHub Actions workflows pass, and a tagged release produces the zip and the committed bundle matches a fresh build.
- `README.md`, `docs/SPEC.md`, `docs/DECISIONS.md` and `docs/DESKTOP-CHECK.md` exist and match the behavior.

## Assumptions

The user did not decide these. Treat them as settled unless you find a concrete reason, and then record the change in `docs/DECISIONS.md`.

- The plugin is named `gitlab-autofix` and the repo `claude-gitlab-autofix`.
- The implementer is free to choose the exact tool and command names where the mods API requires a different form, as long as behavior matches this spec.
- Events are queued while the agent is busy and delivered when the session is idle. They do not interrupt a running turn.
- The agent may reply to and resolve the threads it addressed. It does not approve or merge MRs and does not change MR settings.
- The default MR for a session is the one whose source branch matches the current branch. An MR from a fork is discovered through the project's MR list filtered by source branch.
- Per-session persistence means the data is keyed by Claude Code session ID. Starting a fresh session starts an empty watch list.
- An "approval change" event is informational. The agent is told, and acts only if a comment or failure came with it.
- Merge conflicts are resolved by the agent with a rebase or merge onto the target branch, whichever the repository's history favors, followed by a push without force unless a rebase makes force push unavoidable. A force push needs `--force-with-lease` and is mentioned in the reply on the MR.
- A "related MR" note is free text. The mod does not parse MR descriptions for cross-links in v1.

## Completion and verification

This spec lives at https://claude.ai/artifact/DFuqWL68WX5mBHyYjxnbXm and as `docs/SPEC.md` in the repo. Save a copy to `docs/SPEC.md` at the start. When you believe the work is complete, do the following in order.

- **Open an MR.** If the project is a git repository, push your branch and open a merge request (a pull request on GitHub) on the host the repo uses. If it is not a git repository, skip this step.
- **Turn on autofix for that MR.** If your environment supports it (Claude Code's autofix for pull requests), enable it for the MR you just opened, so a failing CI run or a comment on the MR notifies you and you can act on it. If you cannot enable it, say so in your final report; that is not a failure.
- **Start a verification sub-agent with minimal context.** Give it only two things: at most 3 sentences saying what the project is, and the location of this spec (the link above or `docs/SPEC.md`). Do not give it the conversation, a summary of what you built, your reasoning, or hints about where things are.
- **What the sub-agent does.** It reads the whole spec and checks that every requirement and acceptance criterion is really implemented. It reads the code and the tests, and runs the project where it can. It reports back to you only a table of important findings, with these columns: requirement (with its spec section or ID), status (`missing` or `different`), and what it found instead. It leaves out any gap or difference that is justified in the documentation (the spec, the README, `docs/DECISIONS.md` or code comments) and that it considers acceptable, and it leaves out trivia. If nothing important is wrong, it says so and the table is empty.
- **Act on the table.** Do whatever is needed so that the spec is met 100%, then push the fixes to the same MR.
- **Loop.** After fixing, start a new sub-agent with the same minimal context and repeat until the table comes back empty. If a gap truly cannot be closed, or a difference turns out to be the better choice, write the justification into the documentation so the next check can accept it, and list it in the final report. If the same item comes back after three rounds, stop looping and report it to the user.
- **Final report.** Tell the user the MR link, whether autofix is on, how many verification rounds ran, any justified deviations, and which items stayed unverified (for example the desktop app check).
