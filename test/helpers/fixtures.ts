import { emptyCursors, emptyView, type GlDiscussion, type GlMr, type Snapshot, type WatchedMr } from '../../src/types.ts'

export const baseMr = (o: Partial<WatchedMr> = {}): WatchedMr => ({
  key: { host: 'https://gl.example', project: 'g/p', iid: 1 },
  autofix: true,
  state: 'open',
  ended: false,
  cursors: emptyCursors(),
  attempts: {},
  view: emptyView(),
  ...o,
})

export const glMr = (o: Partial<GlMr> = {}): GlMr => ({
  id: 1, iid: 1, project_id: 1, title: 't', state: 'opened', web_url: 'https://gl.example/g/p/-/merge_requests/1',
  source_branch: 'feat', target_branch: 'main', sha: 'aaa', merge_status: 'can_be_merged', has_conflicts: false, head_pipeline: null, ...o,
})

export const disc = (id: string, notes: { id: number; body?: string; author?: string; resolvable?: boolean; resolved?: boolean; system?: boolean }[]): GlDiscussion => ({
  id,
  individual_note: !notes[0]?.resolvable,
  notes: notes.map(n => ({ id: n.id, body: n.body ?? 'hi', author: { username: n.author ?? 'alice' }, system: !!n.system, resolvable: n.resolvable ?? true, resolved: n.resolved ?? false })),
})

export const snap = (o: Partial<Snapshot> = {}): Snapshot => ({ mr: glMr(), discussions: [], approvals: null, failedJobs: [], ...o })
