import type { HostConfig, GlMr, GlDiscussion, GlJob, GlApprovals, GlPipeline, GlNote } from '../types.ts'
import type { Transport, HttpResult } from '../host.ts'

export class GitLabError extends Error {
  status: number
  retryAfterMs?: number
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message)
    this.name = 'GitLabError'
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
  get kind(): 'auth' | 'notfound' | 'ratelimit' | 'server' | 'network' | 'client' {
    if (this.status === 401 || this.status === 403) return 'auth'
    if (this.status === 404) return 'notfound'
    if (this.status === 429) return 'ratelimit'
    if (this.status >= 500) return 'server'
    if (this.status === 0) return 'network'
    return 'client'
  }
}

export type AuthHeader = () => Promise<Record<string, string>>

interface CacheEntry {
  etag: string
  result: HttpResult
}

export function normaliseHostUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

export const enc = (project: string): string => encodeURIComponent(project)

/** A small REST v4 client. Only endpoints present in GitLab 16.0+ are used (R9.1). */
export class GitLabClient {
  readonly host: HostConfig
  private transport: Transport
  private auth: AuthHeader
  private etags = new Map<string, CacheEntry>()
  private timeoutMs: number

  constructor(host: HostConfig, transport: Transport, auth: AuthHeader, timeoutMs = 20000) {
    this.host = { ...host, url: normaliseHostUrl(host.url) }
    this.transport = transport
    this.auth = auth
    this.timeoutMs = timeoutMs
  }

  get apiBase(): string {
    return `${this.host.url}/api/v4`
  }

  private async raw(method: string, path: string, opts: { body?: unknown; useEtag?: boolean; accept?: string } = {}): Promise<HttpResult> {
    const url = path.startsWith('http') ? path : `${this.apiBase}${path}`
    const headers: Record<string, string> = { accept: opts.accept ?? 'application/json', ...(await this.auth()) }
    let body: string | undefined
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body)
      headers['content-type'] = 'application/json'
    }
    const cached = opts.useEtag && method === 'GET' ? this.etags.get(url) : undefined
    if (cached) headers['if-none-match'] = cached.etag
    let res: HttpResult
    try {
      res = await this.transport({
        method,
        url,
        headers,
        body,
        caFile: this.host.caFile,
        insecureSkipVerify: this.host.insecureSkipVerify,
        timeoutMs: this.timeoutMs,
      })
    } catch (e) {
      throw new GitLabError(0, `network error: ${(e as Error).message}`)
    }
    if (res.status === 304 && cached) return cached.result
    if (res.status >= 200 && res.status < 300) {
      if (opts.useEtag && method === 'GET' && res.headers['etag']) {
        this.etags.set(url, { etag: res.headers['etag'], result: res })
      }
      return res
    }
    let retry: number | undefined
    const ra = res.headers['retry-after']
    if (ra) {
      const secs = Number(ra)
      retry = Number.isFinite(secs) ? secs * 1000 : Math.max(0, Date.parse(ra) - Date.now())
    }
    throw new GitLabError(res.status, `${method} ${path.split('?')[0]} -> HTTP ${res.status}`, retry)
  }

  private async json<T>(method: string, path: string, opts: { body?: unknown; useEtag?: boolean } = {}): Promise<T> {
    const res = await this.raw(method, path, opts)
    if (!res.text) return undefined as T
    try {
      return JSON.parse(res.text) as T
    } catch {
      throw new GitLabError(res.status, `invalid JSON from ${path.split('?')[0]}`)
    }
  }

  /** Follows x-next-page; stops at maxPages. */
  private async paged<T>(path: string, maxPages = 20, useEtag = true): Promise<T[]> {
    const out: T[] = []
    let page = 1
    for (let i = 0; i < maxPages; i++) {
      const sep = path.includes('?') ? '&' : '?'
      const res = await this.raw('GET', `${path}${sep}per_page=100&page=${page}`, { useEtag })
      const arr = JSON.parse(res.text || '[]') as T[]
      out.push(...arr)
      const next = res.headers['x-next-page']
      if (!next) break
      page = Number(next)
      if (!Number.isFinite(page) || page <= 0) break
    }
    return out
  }

  currentUser(): Promise<{ id: number; username: string }> {
    return this.json('GET', '/user')
  }

  version(): Promise<{ version: string; revision?: string }> {
    return this.json('GET', '/version')
  }

  getMr(project: string, iid: number): Promise<GlMr> {
    return this.json('GET', `/projects/${enc(project)}/merge_requests/${iid}`, { useEtag: true })
  }

  /** Open MRs whose source branch matches (used for discovery, R1.1). */
  findMrsBySourceBranch(project: string, branch: string): Promise<GlMr[]> {
    return this.json('GET', `/projects/${enc(project)}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`)
  }

  discussions(project: string, iid: number): Promise<GlDiscussion[]> {
    return this.paged<GlDiscussion>(`/projects/${enc(project)}/merge_requests/${iid}/discussions`)
  }

  /** `approvals` exists in 16.0 .. latest (deprecated in the UI, still served). */
  async approvals(project: string, iid: number): Promise<GlApprovals | null> {
    try {
      return await this.json<GlApprovals>('GET', `/projects/${enc(project)}/merge_requests/${iid}/approvals`, { useEtag: true })
    } catch (e) {
      if (e instanceof GitLabError && (e.kind === 'notfound' || e.status === 405)) return null
      throw e
    }
  }

  mrPipelines(project: string, iid: number): Promise<GlPipeline[]> {
    return this.json('GET', `/projects/${enc(project)}/merge_requests/${iid}/pipelines`)
  }

  pipelineJobs(project: string, pipelineId: number): Promise<GlJob[]> {
    return this.paged<GlJob>(`/projects/${enc(project)}/pipelines/${pipelineId}/jobs`, 5, false)
  }

  async jobTrace(project: string, jobId: number, tailLines: number): Promise<string> {
    try {
      const res = await this.raw('GET', `/projects/${enc(project)}/jobs/${jobId}/trace`, { accept: 'text/plain' })
      return tailOf(res.text, tailLines)
    } catch (e) {
      if (e instanceof GitLabError && e.kind !== 'auth') return `(log unavailable: ${e.message})`
      throw e
    }
  }

  getCommit(project: string, sha: string): Promise<GlCommit> {
    return this.json('GET', `/projects/${enc(project)}/repository/commits/${encodeURIComponent(sha)}`)
  }

  postNote(project: string, iid: number, body: string): Promise<GlNote> {
    return this.json('POST', `/projects/${enc(project)}/merge_requests/${iid}/notes`, { body: { body } })
  }

  replyToDiscussion(project: string, iid: number, discussionId: string, body: string): Promise<GlNote> {
    return this.json('POST', `/projects/${enc(project)}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}/notes`, { body: { body } })
  }

  resolveDiscussion(project: string, iid: number, discussionId: string, resolved = true): Promise<unknown> {
    return this.json('PUT', `/projects/${enc(project)}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}`, { body: { resolved } })
  }

  /** Scope check for `doctor`: token self info (PATs only). */
  async tokenInfo(): Promise<{ scopes?: string[]; name?: string } | null> {
    try {
      return await this.json('GET', '/personal_access_tokens/self')
    } catch {
      return null
    }
  }
}

export function tailOf(text: string, n: number): string {
  // GitLab traces contain ANSI escapes and \r progress lines.
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r(?!\n)/g, '\n')
  const lines = clean.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-n).join('\n')
}

export interface GlCommit {
  id: string
  message: string
  author_email?: string
}
