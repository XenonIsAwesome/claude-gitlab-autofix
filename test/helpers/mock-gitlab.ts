// A small in-process GitLab REST v4 fake, enough for the poller/service tests.
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import crypto from 'node:crypto'

interface Note { id: number; body: string; author: { username: string }; system: boolean; resolvable: boolean; resolved: boolean; position?: unknown }
interface Disc { id: string; individual_note: boolean; notes: Note[] }
interface Job { id: number; name: string; status: string; stage: string; allow_failure: boolean; web_url: string; trace: string }
interface Pipeline { id: number; status: string; ref: string; sha: string; web_url: string; jobs: Job[] }
interface Mr {
  iid: number; title: string; state: string; source_branch: string; target_branch: string; sha: string
  has_conflicts: boolean; merge_status: string; discussions: Disc[]; pipelines: Pipeline[]; approvals: string[]; approvalsRequired: number
  commits: Record<string, string>
}

export class MockGitLab {
  server!: http.Server | https.Server
  prefix: string
  token = 'mock-token'
  scopes = ['api']
  projects = new Map<string, { id: number; mrs: Mr[] }>()
  nextId = 1000
  requests: { method: string; path: string; headers: http.IncomingHttpHeaders; body: string }[] = []
  /** Queue of forced responses: [status, headers?] consumed one per request. */
  faults: { status: number; headers?: Record<string, string> }[] = []
  tls?: { key: string; cert: string }
  /** OAuth fixture: the PKCE challenge the test registered, the code to accept and the live tokens. */
  oauth = { challenge: '', code: 'CODE1', access: new Set<string>(), refresh: '', n: 0, tokenRequests: [] as string[] }

  constructor(opts: { prefix?: string; tls?: { key: string; cert: string }; token?: string } = {}) {
    this.prefix = opts.prefix ?? ''
    this.tls = opts.tls
    if (opts.token) this.token = opts.token
  }

  get url(): string {
    const a = this.server.address() as AddressInfo
    return `${this.tls ? 'https' : 'http'}://127.0.0.1:${a.port}${this.prefix}`
  }

  async start(): Promise<this> {
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = ''
      req.on('data', c => (body += c))
      req.on('end', () => this.handle(req, res, body))
    }
    this.server = this.tls ? https.createServer(this.tls, handler) : http.createServer(handler)
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r))
    return this
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.()
    await new Promise<void>(r => this.server.close(() => r()))
  }

  // ---- fixture API ----
  project(path: string) {
    let p = this.projects.get(path)
    if (!p) this.projects.set(path, (p = { id: this.nextId++, mrs: [] }))
    return p
  }

  createMr(project: string, source: string, o: Partial<Mr> = {}): Mr {
    const p = this.project(project)
    const mr: Mr = {
      iid: p.mrs.length + 1, title: `MR from ${source}`, state: 'opened', source_branch: source, target_branch: 'main', sha: crypto.randomBytes(8).toString('hex'),
      has_conflicts: false, merge_status: 'can_be_merged', discussions: [], pipelines: [], approvals: [], approvalsRequired: 0, commits: {}, ...o,
    }
    p.mrs.push(mr)
    return mr
  }

  addDiscussion(mr: Mr, body: string, o: { author?: string; resolvable?: boolean; file?: string; line?: number } = {}): Disc {
    const resolvable = o.resolvable ?? true
    const d: Disc = {
      id: crypto.randomBytes(10).toString('hex'),
      individual_note: !resolvable,
      notes: [{ id: this.nextId++, body, author: { username: o.author ?? 'alice' }, system: false, resolvable, resolved: false, position: o.file ? { new_path: o.file, new_line: o.line ?? 1 } : undefined }],
    }
    mr.discussions.push(d)
    return d
  }

  addReply(d: Disc, body: string, author = 'alice'): Note {
    const n: Note = { id: this.nextId++, body, author: { username: author }, system: false, resolvable: d.notes[0]!.resolvable, resolved: false }
    d.notes.push(n)
    return n
  }

  addPipeline(mr: Mr, status: string, jobs: { name: string; status?: string; trace?: string; allow_failure?: boolean }[] = []): Pipeline {
    const id = this.nextId++
    const pl: Pipeline = {
      id, status, ref: mr.source_branch, sha: mr.sha, web_url: `${this.url}/-/pipelines/${id}`,
      jobs: jobs.map(j => ({ id: this.nextId++, name: j.name, status: j.status ?? 'failed', stage: 'test', allow_failure: !!j.allow_failure, web_url: `${this.url}/-/jobs/${id}`, trace: j.trace ?? `log of ${j.name}\n` })),
    }
    mr.pipelines.unshift(pl)
    return pl
  }

  pushCommit(mr: Mr, message: string): string {
    mr.sha = crypto.randomBytes(8).toString('hex')
    mr.commits[mr.sha] = message
    return mr.sha
  }

  // ---- HTTP ----
  private send(res: http.ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void {
    const text = typeof data === 'string' ? data : JSON.stringify(data)
    res.writeHead(status, { 'content-type': typeof data === 'string' ? 'text/plain' : 'application/json', ...headers })
    res.end(text)
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
    const u = new URL(req.url!, 'http://x')
    this.requests.push({ method: req.method!, path: u.pathname + u.search, headers: req.headers, body })
    const fault = this.faults.shift()
    if (fault) return this.send(res, fault.status, { message: 'fault' }, fault.headers)
    if (u.pathname === this.prefix + '/oauth/token' && req.method === 'POST') return this.oauthToken(res, body)
    if (!u.pathname.startsWith(this.prefix + '/api/v4')) return this.send(res, 404, { message: 'nope' })
    const p = u.pathname.slice((this.prefix + '/api/v4').length)
    if (p === '/version') return this.send(res, 200, { version: '16.11.0', revision: 'mock' })
    const bearer = String(req.headers['authorization'] ?? '').replace(/^Bearer /, '')
    const authOk = req.headers['private-token'] === this.token || bearer === this.token || this.oauth.access.has(bearer)
    if (!authOk) return this.send(res, 401, { message: '401 Unauthorized' })
    if (p === '/user') return this.send(res, 200, { id: 1, username: 'bot' })
    if (p === '/personal_access_tokens/self') return this.send(res, 200, { name: 't', scopes: this.scopes })
    const m = /^\/projects\/([^/]+)(\/.*)?$/.exec(p)
    if (!m) return this.send(res, 404, {})
    const proj = this.projects.get(decodeURIComponent(m[1]!))
    if (!proj) return this.send(res, 404, { message: '404 Project Not Found' })
    const rest = m[2] ?? ''
    if (rest === '/merge_requests') {
      const sb = u.searchParams.get('source_branch')
      return this.send(res, 200, proj.mrs.filter(x => x.state === 'opened' && (!sb || x.source_branch === sb)).map(x => this.mrJson(x)))
    }
    const mm = /^\/merge_requests\/(\d+)(\/.*)?$/.exec(rest)
    if (mm) {
      const mr = proj.mrs.find(x => x.iid === Number(mm[1]))
      if (!mr) return this.send(res, 404, { message: '404 Not found' })
      return this.mrRoute(req, res, u, mr, mm[2] ?? '', body)
    }
    const pj = /^\/pipelines\/(\d+)\/jobs$/.exec(rest)
    if (pj) {
      const pl = proj.mrs.flatMap(x => x.pipelines).find(x => x.id === Number(pj[1]))
      return pl ? this.send(res, 200, pl.jobs) : this.send(res, 404, {})
    }
    const tr = /^\/jobs\/(\d+)\/trace$/.exec(rest)
    if (tr) {
      const job = proj.mrs.flatMap(x => x.pipelines).flatMap(x => x.jobs).find(x => x.id === Number(tr[1]))
      return job ? this.send(res, 200, job.trace) : this.send(res, 404, {})
    }
    const cm = /^\/repository\/commits\/(\w+)$/.exec(rest)
    if (cm) {
      const msg = proj.mrs.map(x => x.commits[cm[1]!]).find(Boolean)
      return msg !== undefined ? this.send(res, 200, { id: cm[1], message: msg }) : this.send(res, 200, { id: cm[1], message: 'user commit' })
    }
    this.send(res, 404, {})
  }

  private oauthToken(res: http.ServerResponse, body: string): void {
    const f = new URLSearchParams(body)
    this.oauth.tokenRequests.push(body)
    const issue = () => {
      const access = `oa-${++this.oauth.n}`
      this.oauth.access.add(access)
      this.oauth.refresh = `rt-${this.oauth.n}`
      this.send(res, 200, { access_token: access, refresh_token: this.oauth.refresh, token_type: 'Bearer', expires_in: 7200, created_at: Math.floor(Date.now() / 1000) })
    }
    if (f.get('grant_type') === 'authorization_code') {
      const challenge = crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url')
      if (f.get('code') === this.oauth.code && challenge === this.oauth.challenge) return issue()
      return this.send(res, 400, { error: 'invalid_grant' })
    }
    if (f.get('grant_type') === 'refresh_token' && f.get('refresh_token') === this.oauth.refresh) {
      this.oauth.access.clear()
      return issue()
    }
    this.send(res, 400, { error: 'invalid_grant' })
  }

  private mrJson(mr: Mr): unknown {
    const hp = mr.pipelines[0]
    return {
      id: mr.iid + 5000, iid: mr.iid, project_id: 1, title: mr.title, state: mr.state, web_url: `${this.url}/-/mr/${mr.iid}`,
      source_branch: mr.source_branch, target_branch: mr.target_branch, sha: mr.sha, merge_status: mr.has_conflicts ? 'cannot_be_merged' : mr.merge_status,
      has_conflicts: mr.has_conflicts, head_pipeline: hp ? { id: hp.id, status: hp.status, ref: hp.ref, sha: hp.sha, web_url: hp.web_url } : null,
    }
  }

  private mrRoute(req: http.IncomingMessage, res: http.ServerResponse, u: URL, mr: Mr, sub: string, body: string): void {
    const etag = (data: unknown) => {
      const text = JSON.stringify(data)
      const tag = `"${crypto.createHash('md5').update(text).digest('hex')}"`
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { etag: tag }); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json', etag: tag, 'x-total-pages': '1' })
      res.end(text)
    }
    if (sub === '' && req.method === 'GET') return etag(this.mrJson(mr))
    if (sub === '/discussions' && req.method === 'GET') return etag(mr.discussions)
    if (sub === '/approvals') {
      return etag({ approved: mr.approvals.length >= mr.approvalsRequired && mr.approvalsRequired > 0, approvals_left: Math.max(0, mr.approvalsRequired - mr.approvals.length), approved_by: mr.approvals.map(n => ({ user: { username: n } })) })
    }
    if (sub === '/pipelines') return this.send(res, 200, mr.pipelines.map(x => ({ id: x.id, status: x.status, ref: x.ref })))
    if (sub === '/notes' && req.method === 'POST') {
      const n: Note = { id: this.nextId++, body: JSON.parse(body).body, author: { username: 'bot' }, system: false, resolvable: false, resolved: false }
      mr.discussions.push({ id: crypto.randomBytes(10).toString('hex'), individual_note: true, notes: [n] })
      return this.send(res, 201, n)
    }
    const dm = /^\/discussions\/([^/]+)(\/notes)?$/.exec(sub)
    if (dm) {
      const d = mr.discussions.find(x => x.id === dm[1])
      if (!d) return this.send(res, 404, {})
      if (dm[2] && req.method === 'POST') {
        const n: Note = { id: this.nextId++, body: JSON.parse(body).body, author: { username: 'bot' }, system: false, resolvable: d.notes[0]!.resolvable, resolved: false }
        d.notes.push(n)
        return this.send(res, 201, n)
      }
      if (req.method === 'PUT') {
        for (const n of d.notes) if (n.resolvable) n.resolved = !!JSON.parse(body).resolved
        return this.send(res, 200, d)
      }
    }
    this.send(res, 404, {})
  }
}
