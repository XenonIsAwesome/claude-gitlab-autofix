import type { FailedJob, GlJob, MrEvent, MrKey, Settings, Snapshot, WatchedMr } from '../types.ts'
import { keyId } from '../types.ts'
import { GitLabClient, GitLabError } from '../gitlab/client.ts'
import { AuthError } from '../auth/types.ts'
import { computeEvents, conflictState, countUnresolved, isResolvable } from './events.ts'
import { isAgentCommitMessage } from './marker.ts'
import type { WatchState } from './state.ts'

export type HostStatus = 'ok' | 'degraded' | 'auth' | 'ratelimited'

export interface HostHealth {
  status: HostStatus
  /** No request before this time (epoch ms). */
  until: number
  failures: number
  hint?: string
}

export interface PollerDeps {
  state: WatchState
  settings: () => Settings
  clientFor: (hostUrl: string) => Promise<GitLabClient>
  emit: (key: MrKey, events: MrEvent[]) => Promise<void>
  /** Called whenever cached state the band shows changed. */
  changed: () => void
  now: () => number
}

const MAX_BACKOFF_MS = 5 * 60_000
const AUTH_RETRY_MS = 5 * 60_000
const MAX_LOGGED_JOBS = 10

export class Poller {
  readonly health = new Map<string, HostHealth>()
  private deps: PollerDeps
  private running = false
  /** Per-MR serialisation: two concurrent polls of one MR would overwrite each other's cursors. */
  private inflight = new Map<string, Promise<void>>()

  constructor(deps: PollerDeps) {
    this.deps = deps
  }

  hostHealth(url: string): HostHealth {
    return this.health.get(url) ?? { status: 'ok', until: 0, failures: 0 }
  }

  /** One cycle over every watched MR. Sends no request when nothing is watched (R2.1). */
  async cycle(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const mrs = this.deps.state.list().filter(m => !m.ended && !m.gone)
      for (const mr of mrs) await this.pollOne(mr.key)
    } finally {
      this.running = false
    }
  }

  /** Polls a single MR now (used when autofix is switched on, R7.2). */
  async pollOne(key: MrKey): Promise<void> {
    const id = keyId(key)
    const prev = this.inflight.get(id)
    const run = (async () => {
      if (prev) await prev.catch(() => undefined)
      await this.pollNow(key)
    })()
    this.inflight.set(id, run)
    try {
      await run
    } finally {
      if (this.inflight.get(id) === run) this.inflight.delete(id)
    }
  }

  private async pollNow(key: MrKey): Promise<void> {
    const mr = this.deps.state.get(key)
    if (!mr || mr.ended || mr.gone) return
    const host = key.host
    const h = this.hostHealth(host)
    if (h.until > this.deps.now()) return
    try {
      const client = await this.deps.clientFor(host)
      await this.poll(client, mr)
      if (h.status !== 'ok' || h.failures) {
        this.health.set(host, { status: 'ok', until: 0, failures: 0 })
        this.deps.changed()
      }
    } catch (e) {
      await this.onError(mr, e)
    }
  }

  private async onError(mr: WatchedMr, e: unknown): Promise<void> {
    const host = mr.key.host
    const prev = this.hostHealth(host)
    const now = this.deps.now()
    const interval = this.deps.settings().pollIntervalSeconds * 1000
    if (e instanceof AuthError) {
      this.health.set(host, { status: 'auth', until: now + AUTH_RETRY_MS, failures: prev.failures, hint: e.hint })
    } else if (e instanceof GitLabError) {
      switch (e.kind) {
        case 'auth':
          this.health.set(host, { status: 'auth', until: now + AUTH_RETRY_MS, failures: prev.failures, hint: `run /gitlab-autofix doctor (HTTP ${e.status} from ${host})` })
          break
        case 'notfound':
          // Deleted MR/project or access lost (R9.2): stop polling this MR only.
          mr.gone = 'not found or no access'
          await this.deps.state.update(mr)
          break
        case 'ratelimit':
          this.health.set(host, { status: 'ratelimited', until: now + (e.retryAfterMs ?? 60_000), failures: prev.failures })
          break
        default: {
          const failures = prev.failures + 1
          const delay = Math.min(MAX_BACKOFF_MS, interval * 2 ** Math.min(failures, 10))
          this.health.set(host, { status: 'degraded', until: now + delay, failures })
        }
      }
    } else {
      const failures = prev.failures + 1
      this.health.set(host, { status: 'degraded', until: now + Math.min(MAX_BACKOFF_MS, interval * 2 ** Math.min(failures, 10)), failures })
    }
    this.deps.changed()
  }

  /** Fetches a snapshot for `mr` and applies it. */
  async poll(client: GitLabClient, mr: WatchedMr): Promise<void> {
    const { project, iid } = mr.key
    const settings = this.deps.settings()
    const glMr = await client.getMr(project, iid)
    if (glMr.head_pipeline === undefined && glMr.state === 'opened') {
      const ps = await client.mrPipelines(project, iid).catch(() => [])
      glMr.head_pipeline = ps[0] ?? null
    }
    const discussions = await client.discussions(project, iid)

    if (!mr.autofix) {
      // View only: keep the band current without touching cursors or events.
      mr.view = {
        ...mr.view,
        pipelineStatus: glMr.head_pipeline?.status ?? 'none',
        unresolvedThreads: discussions.filter(d => isResolvable(d)).length ? countUnresolved(discussions) : 0,
        mergeStatus: conflictState(glMr),
        updatedAt: this.deps.now(),
      }
      mr.title = glMr.title
      mr.webUrl = glMr.web_url
      mr.sourceBranch = glMr.source_branch
      mr.headSha = glMr.sha ?? mr.headSha
      mr.state = glMr.state === 'opened' ? 'open' : glMr.state
      if (glMr.state === 'merged' || glMr.state === 'closed') mr.ended = true
      await this.deps.state.update(mr)
      this.deps.changed()
      return
    }

    const approvals = glMr.state === 'opened' ? await client.approvals(project, iid) : null

    let failedJobs: FailedJob[] = []
    const hp = glMr.head_pipeline
    if (hp && hp.status === 'failed' && hp.id > mr.cursors.lastPipelineId) {
      const jobs = await client.pipelineJobs(project, hp.id)
      const failed = jobs.filter((j: GlJob) => j.status === 'failed' && !j.allow_failure).slice(0, MAX_LOGGED_JOBS)
      failedJobs = []
      for (const j of failed) {
        failedJobs.push({ id: j.id, name: j.name, stage: j.stage, webUrl: j.web_url, logTail: await client.jobTrace(project, j.id, settings.logTailLines) })
      }
    }

    let headIsUserCommit: boolean | undefined
    if (mr.headSha && glMr.sha && glMr.sha !== mr.headSha) {
      try {
        const c = await client.getCommit(project, glMr.sha)
        headIsUserCommit = !isAgentCommitMessage(c.message)
      } catch {
        headIsUserCommit = undefined
      }
    }

    const snap: Snapshot = { mr: glMr, discussions, approvals, failedJobs }
    const res = computeEvents(mr, snap, { maxAttempts: settings.maxFixAttempts, headIsUserCommit })
    res.next.view.updatedAt = this.deps.now()
    // Persist cursors before delivery so a crash cannot replay; delivery persists its own queue.
    await this.deps.state.update(res.next)
    if (res.events.length) await this.deps.emit(res.next.key, res.events)
    this.deps.changed()
  }
}

export { keyId }
