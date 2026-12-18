import type {
  WatchedMr, Snapshot, MrEvent, NoteEvent, PipelineEvent, GlDiscussion, GlMr, MrView, GlApprovals, Cursors,
} from '../types.ts'
import { hasMarker } from './marker.ts'

const TERMINAL = new Set(['success', 'failed', 'canceled', 'cancelled', 'skipped'])

export function conflictState(mr: GlMr): 'conflict' | 'ok' | 'checking' {
  if (mr.has_conflicts === true) return 'conflict'
  if (mr.merge_status === 'cannot_be_merged' || mr.detailed_merge_status === 'conflict') return 'conflict'
  if (mr.merge_status === 'can_be_merged' || mr.detailed_merge_status === 'mergeable') return 'ok'
  if (mr.has_conflicts === false && mr.merge_status !== 'checking' && mr.merge_status !== 'unchecked') return 'ok'
  return 'checking'
}

export function approvalSig(a: GlApprovals | null): string | null {
  if (!a) return null
  return JSON.stringify({ a: !!a.approved, l: a.approvals_left ?? 0, u: a.approved_by.map(x => x.user.username).sort() })
}

function describeApprovalChange(prevSig: string, a: GlApprovals): string {
  let prev: { a: boolean; l: number; u: string[] }
  try {
    prev = JSON.parse(prevSig)
  } catch {
    return 'approval state changed'
  }
  const now = a.approved_by.map(x => x.user.username)
  const parts: string[] = []
  for (const u of now.filter(u => !prev.u.includes(u))) parts.push(`approved by ${u}`)
  for (const u of prev.u.filter(u => !now.includes(u))) parts.push(`approval by ${u} removed`)
  const left = a.approvals_left ?? 0
  if (left !== prev.l || !!a.approved !== prev.a) {
    parts.push(`approvals still required: ${prev.l} -> ${left}${a.approved ? ' (MR now approved)' : ''}`)
  }
  return parts.join('; ') || 'approval state changed'
}

export function isResolved(d: GlDiscussion): boolean {
  const r = d.notes.filter(n => n.resolvable)
  return r.length > 0 && r.every(n => n.resolved)
}

export function isResolvable(d: GlDiscussion): boolean {
  return d.notes.some(n => n.resolvable)
}

export function countUnresolved(ds: GlDiscussion[]): number {
  return ds.filter(d => isResolvable(d) && !isResolved(d)).length
}

export function failureSignature(ref: string | undefined, jobNames: string[]): string {
  return `${ref ?? ''}|${[...jobNames].sort().join(',')}`
}

export interface ComputeOptions {
  maxAttempts: number
  /** Whether the head commit (when it changed since last poll) was NOT made by the agent. */
  headIsUserCommit?: boolean
}

export interface ComputeResult {
  events: MrEvent[]
  next: WatchedMr
  /** True when a failure exceeded the attempt cap and was suppressed. */
  suppressed: boolean
}

/**
 * Pure: (previous watch state, fetched snapshot) -> events + next state.
 * `first` poll after enabling autofix delivers outstanding items (R7.2); later
 * polls deliver only what is new relative to the cursors (R2.4, R3.7).
 */
export function computeEvents(prev: WatchedMr, snap: Snapshot, opts: ComputeOptions): ComputeResult {
  const events: MrEvent[] = []
  const c: Cursors = { ...prev.cursors }
  const first = !c.baselined
  const mr = snap.mr
  let attempts = { ...prev.attempts }
  let exhausted = prev.exhausted
  let suppressed = false

  // New commit by the user resets the attempt counter (R5.2).
  if (prev.headSha && mr.sha && mr.sha !== prev.headSha && opts.headIsUserCommit) {
    attempts = {}
    exhausted = undefined
  }

  // ---- ended ----
  if (mr.state === 'merged' || mr.state === 'closed') {
    if (!prev.ended) events.push({ type: 'ended', state: mr.state })
  }

  if (mr.state === 'opened') {
    // ---- notes ----
    let maxNote = c.lastNoteId
    for (const d of snap.discussions) {
      const resolved = isResolved(d)
      const lastNote = d.notes[d.notes.length - 1]
      for (const n of d.notes) {
        if (n.id > maxNote) maxNote = n.id
      }
      if (resolved) continue
      for (const n of d.notes) {
        if (n.system || hasMarker(n.body)) continue
        const isNew = n.id > c.lastNoteId
        // First poll: outstanding = notes of unresolved resolvable threads whose latest note is not the agent's.
        const outstanding = first && isResolvable(d) && !(lastNote && hasMarker(lastNote.body))
        if (!(isNew && !first) && !outstanding) continue
        if (first && !isResolvable(d)) continue
        const ev: NoteEvent = {
          type: 'comment',
          noteId: n.id,
          discussionId: d.id,
          author: n.author.username,
          text: n.body,
          file: n.position?.new_path ?? n.position?.old_path,
          line: n.position?.new_line ?? n.position?.old_line ?? null,
          resolvable: isResolvable(d),
        }
        events.push(ev)
      }
    }
    c.lastNoteId = maxNote

    // ---- pipeline ----
    const hp = mr.head_pipeline
    if (hp && TERMINAL.has(hp.status) && hp.id > c.lastPipelineId) {
      c.lastPipelineId = hp.id
      if (hp.status === 'failed') {
        const sig = failureSignature(hp.ref ?? mr.source_branch, snap.failedJobs.map(j => j.name))
        const used = attempts[sig] ?? 0
        if (used >= opts.maxAttempts) {
          exhausted = sig
          suppressed = true
        } else {
          attempts[sig] = used + 1
          if (exhausted && exhausted !== sig) exhausted = undefined
          const ev: PipelineEvent = {
            type: 'pipeline-failed',
            pipelineId: hp.id,
            ref: hp.ref ?? mr.source_branch,
            webUrl: hp.web_url,
            jobs: snap.failedJobs,
            signature: sig,
          }
          events.push(ev)
        }
      } else if (hp.status === 'success') {
        exhausted = undefined
      }
    }

    // ---- conflicts ----
    const cs = conflictState(mr)
    if (cs === 'conflict') {
      // GitLab can report a transient conflict right after an MR is created or its target moves, so a conflict
      // must be seen on two consecutive polls ('conflict?' marks the first) before it is reported.
      if (c.mergeStatus === 'conflict?') {
        events.push({ type: 'conflict', status: mr.detailed_merge_status ?? mr.merge_status ?? 'has_conflicts' })
        c.mergeStatus = 'conflict'
      } else if (c.mergeStatus !== 'conflict') {
        c.mergeStatus = 'conflict?'
      }
    } else if (cs === 'ok') {
      c.mergeStatus = 'ok'
    }

    // ---- approvals ----
    const sig = approvalSig(snap.approvals)
    if (sig !== null) {
      if (!first && c.approvalSig !== null && c.approvalSig !== sig && snap.approvals) {
        events.push({ type: 'approvals', detail: describeApprovalChange(c.approvalSig, snap.approvals) })
      }
      c.approvalSig = sig
    }
  } else {
    // keep cursors in step with final state so a later view refresh is quiet
    for (const d of snap.discussions) for (const n of d.notes) if (n.id > c.lastNoteId) c.lastNoteId = n.id
  }

  c.baselined = true
  const view: MrView = {
    pipelineStatus: mr.head_pipeline?.status ?? 'none',
    unresolvedThreads: countUnresolved(snap.discussions),
    mergeStatus: conflictState(mr),
    approved: snap.approvals ? !!snap.approvals.approved : null,
    approvalsLeft: snap.approvals ? snap.approvals.approvals_left ?? 0 : null,
    updatedAt: 0,
  }
  const ended = prev.ended || events.some(e => e.type === 'ended')
  const next: WatchedMr = {
    ...prev,
    title: mr.title,
    webUrl: mr.web_url,
    state: mr.state === 'opened' ? 'open' : mr.state,
    ended,
    cursors: c,
    attempts,
    exhausted,
    sourceBranch: mr.source_branch,
    headSha: mr.sha ?? prev.headSha,
    view,
  }
  return { events, next, suppressed }
}
