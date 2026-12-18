// Shared types. Nothing in src/ imports the 'claude-code' module: the engine is
// reached through the small `Host` interface in host.ts so that every module can
// be unit-tested under plain Node.

export type AuthMethod = 'auto' | 'token' | 'glab' | 'oauth'

export interface HostConfig {
  url: string
  auth: AuthMethod
  tokenEnv?: string
  caFile?: string
  oauthClientId?: string
  insecureSkipVerify?: boolean
  /** Fixed loopback port of the OAuth redirect URI (default 7658). */
  oauthPort?: number
}

export interface Settings {
  hosts: HostConfig[]
  pollIntervalSeconds: number
  maxFixAttempts: number
  logTailLines: number
  pathMap: Record<string, string>
}

export interface MrKey {
  /** Normalised host base URL, no trailing slash (may include a relative path). */
  host: string
  /** Project path with namespace, e.g. group/sub/project. */
  project: string
  iid: number
}

export const keyId = (k: MrKey): string => `${k.host}|${k.project}!${k.iid}`

export interface Cursors {
  /** Highest note id already handled (delivered or ignored). */
  lastNoteId: number
  /** Last finished pipeline id already handled. */
  lastPipelineId: number
  /** Last merge status that was handled ('' before the first poll). */
  mergeStatus: string
  /** Signature of the approval state last handled; null before the first poll. */
  approvalSig: string | null
  /** True after the first successful poll baselined the cursors. */
  baselined: boolean
}

export interface WatchedMr {
  key: MrKey
  note?: string
  autofix: boolean
  title?: string
  webUrl?: string
  /** open | merged | closed | locked */
  state: string
  /** Set once merged/closed was delivered; polling stops. */
  ended: boolean
  /** Why it is not polled any more (deleted, no access). */
  gone?: string
  cursors: Cursors
  /** failure signature -> attempts already woken for it. */
  attempts: Record<string, number>
  /** Signature of the failure that exhausted its attempts, if any. */
  exhausted?: string
  /** Source branch / sha of the head, used to reset attempts on a new commit. */
  sourceBranch?: string
  headSha?: string
  /** Cached view for the band; refreshed by the poller. */
  view: MrView
}

export interface MrView {
  pipelineStatus: string
  unresolvedThreads: number
  mergeStatus: string
  approved: boolean | null
  approvalsLeft: number | null
  updatedAt: number
}

export const emptyView = (): MrView => ({
  pipelineStatus: 'unknown',
  unresolvedThreads: 0,
  mergeStatus: 'unknown',
  approved: null,
  approvalsLeft: null,
  updatedAt: 0,
})

export const emptyCursors = (): Cursors => ({
  lastNoteId: 0,
  lastPipelineId: 0,
  mergeStatus: '',
  approvalSig: null,
  baselined: false,
})

// ---- GitLab payloads (only the fields used) ----

export interface GlMr {
  id: number
  iid: number
  project_id: number
  title: string
  state: string
  web_url: string
  source_branch: string
  target_branch: string
  sha?: string
  merge_status?: string
  detailed_merge_status?: string
  has_conflicts?: boolean
  head_pipeline?: GlPipeline | null
  updated_at?: string
}

export interface GlPipeline {
  id: number
  status: string
  ref?: string
  sha?: string
  web_url?: string
}

export interface GlNote {
  id: number
  body: string
  author: { username: string; name?: string }
  system: boolean
  resolvable?: boolean
  resolved?: boolean
  type?: string | null
  position?: { new_path?: string; old_path?: string; new_line?: number | null; old_line?: number | null } | null
  created_at?: string
}

export interface GlDiscussion {
  id: string
  individual_note: boolean
  notes: GlNote[]
}

export interface GlJob {
  id: number
  name: string
  status: string
  stage?: string
  web_url?: string
  allow_failure?: boolean
}

export interface GlApprovals {
  approved: boolean
  approvals_left?: number
  approved_by: { user: { username: string } }[]
}

// ---- events ----

export interface FailedJob {
  id: number
  name: string
  stage?: string
  webUrl?: string
  logTail: string
}

export interface NoteEvent {
  type: 'comment'
  noteId: number
  discussionId: string
  author: string
  text: string
  file?: string
  line?: number | null
  resolvable: boolean
}

export interface PipelineEvent {
  type: 'pipeline-failed'
  pipelineId: number
  ref?: string
  webUrl?: string
  jobs: FailedJob[]
  /** Attempts used for this failure including this one. */
  signature: string
}

export interface EndedEvent {
  type: 'ended'
  state: 'merged' | 'closed'
}

export interface ConflictEvent {
  type: 'conflict'
  status: string
}

export interface ApprovalEvent {
  type: 'approvals'
  detail: string
}

export type MrEvent = NoteEvent | PipelineEvent | EndedEvent | ConflictEvent | ApprovalEvent

export interface Snapshot {
  mr: GlMr
  discussions: GlDiscussion[]
  approvals: GlApprovals | null
  /** Jobs of the head pipeline when it failed (with logs); empty otherwise. */
  failedJobs: FailedJob[]
}
