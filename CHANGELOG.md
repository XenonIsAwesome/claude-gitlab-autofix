# Changelog

## [0.1.0] - 2026-12-18

First release.

- Watch any number of GitLab merge requests per session, across projects and hosts (gitlab.com and self-hosted, GitLab 16.0 and later, REST v4 only).
- Local polling (30 s by default) wakes the agent on new comments and review threads, failed pipelines (with the last 200 log lines of each failed job), merge conflicts, approval changes, and merge or close.
- A band above the prompt with per-MR "Auto-fix CI & address comments" toggles; the same rows with hotkeys in the terminal.
- `/gitlab-autofix` slash commands and `gitlab_autofix_*` agent tools; replies carry a hidden loop-guard marker; at most 3 fix attempts per failure.
- Auth: token from an environment variable, the `glab` CLI login, or OAuth with PKCE; per-host private CA (`ca=`) and explicit `insecure=true`.
