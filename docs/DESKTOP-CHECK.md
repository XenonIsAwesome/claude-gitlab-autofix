# Desktop app check (manual)

The desktop app cannot run in CI. Run this checklist in the Code tab of the Claude desktop app with the plugin installed (from the git URL, then again with `CLAUDE_CODE_PLUGIN_DIRS` pointing at a checkout). Tick each line and record the Claude Code version.

**Status of the last run: NOT VERIFIED.** The implementation ran in a cloud container with no desktop app reachable. What *was* verified for the desktop surface: `claude plugin test` mounts the band on the `desktop` surface (and `terminal`) in the real engine, finds the `Text` and `Button` elements, and presses the toggle; the element tree validates. Native rendering, focus and styling in the app were not seen.

- [ ] Settings > plugins lists `gitlab-autofix` as active (no "hooks module did not load" line in the transcript).
- [ ] Open a session in a repository whose current branch has an open GitLab MR. The band above the prompt shows the MR row: project and `!IID`, title, `CI <status>`, `N unresolved`, state, and `[ ] Auto-fix CI & address comments`.
- [ ] Click the button: it shows `[x]`, a transcript line `GitLab autofix: ...` appears, and any failed pipeline or unresolved thread is delivered to the agent (a "Prompt from the gitlab-autofix plugin" message).
- [ ] Post a comment on the MR in GitLab: within one poll interval the agent is woken once, and replies on the thread (the reply carries "Posted by Claude Code") without waking itself again.
- [ ] Watch a second MR from another project (`/gitlab-autofix watch <URL>`): both rows show; an event on either names its own project.
- [ ] Merge or close an MR: one message, the row shows `ended` with a Dismiss button.
- [ ] Colours follow the app theme (dark and light); long titles are truncated, not wrapped over the prompt.
- [ ] Quit and resume the session: the rows and toggles come back and no old event is replayed.
- [ ] A host with a wrong token shows `auth needed` and the agent is not interrupted.
- [ ] The existing GitHub autofix checkbox in the native PR bar still works on a GitHub PR (the mod does not touch it).
