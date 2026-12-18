import type { Service } from '../service.ts'

export interface ToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run: (svc: Service, input: any) => Promise<string> | string
}

const mrProp = { type: 'string', description: 'The MR: a full URL, group/project!IID, or the IID when only one watched MR has it.' }

/** Agent tools (R1.3, R5.1). Registered as mcp__gitlab-autofix__<name>. */
export const TOOLS: ToolDef[] = [
  {
    name: 'gitlab_autofix_watch',
    description:
      'Watch a GitLab merge request with autofix on, in addition to any already watched (several MRs across projects and hosts can be watched at once). Call it right after you open a related MR in another project so comments and CI failures on it wake you. Returns the MR\'s current state.',
    inputSchema: { type: 'object', properties: { mr: { type: 'string', description: 'MR URL or group/project!IID' }, note: { type: 'string', description: 'Free text kept with the MR, e.g. "needs NSTD MR !12".' } }, required: ['mr'] },
    run: (s, i) => s.toolWatch(i),
  },
  {
    name: 'gitlab_autofix_unwatch',
    description: 'Stop watching a GitLab merge request.',
    inputSchema: { type: 'object', properties: { mr: mrProp }, required: ['mr'] },
    run: (s, i) => s.toolUnwatch(i),
  },
  {
    name: 'gitlab_autofix_status',
    description: 'List the watched GitLab merge requests with state, pipeline status, unresolved threads and fix-attempt counts.',
    inputSchema: { type: 'object', properties: {} },
    run: s => s.toolStatus(),
  },
  {
    name: 'gitlab_autofix_reply',
    description:
      'Reply on a GitLab MR thread (discussion) and optionally resolve it. Always use this instead of raw API calls: it marks the reply so it does not wake you again.',
    inputSchema: {
      type: 'object',
      properties: { mr: mrProp, discussion_id: { type: 'string', description: 'The thread ID from the event.' }, body: { type: 'string', description: 'Markdown reply.' }, resolve: { type: 'boolean', description: 'Resolve the thread after replying.' } },
      required: ['mr', 'discussion_id', 'body'],
    },
    run: (s, i) => s.toolReply(i),
  },
  {
    name: 'gitlab_autofix_note',
    description: 'Post a top-level comment on a GitLab MR, marked so it does not wake you again.',
    inputSchema: { type: 'object', properties: { mr: mrProp, body: { type: 'string', description: 'Markdown comment.' } }, required: ['mr', 'body'] },
    run: (s, i) => s.toolNote(i),
  },
]
