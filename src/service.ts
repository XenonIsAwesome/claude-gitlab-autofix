import type { Host } from './host.ts'
import type { HostConfig, MrKey, Settings, WatchedMr, MrEvent } from './types.ts'
import { keyId } from './types.ts'
import { GitLabClient, GitLabError, normaliseHostUrl } from './gitlab/client.ts'
import { hostFor } from './config.ts'
import { AuthError, type Credential } from './auth/types.ts'
import { resolveCredential } from './auth/resolve.ts'
import type { SecretStore } from './auth/store.ts'
import { authorizeUrl, challengeFor, exchangeCode, randomVerifier, saveTokens } from './auth/oauth.ts'
import { candidatesFor, mrLabel, parseMrRef, parseRemote } from './discovery/remote.ts'
import { WatchState } from './watch/state.ts'
import { Poller } from './watch/poller.ts'
import { Deliverer, type Checkout } from './watch/deliver.ts'
import { withMarker } from './watch/marker.ts'
import { hostnameOf } from './auth/glab.ts'

export interface ServiceIO {
  submit: (text: string) => Promise<unknown>
  notice: (line: string) => void
  /** Ask the UI to draw again. */
  redraw: () => void
  loadState: () => Promise<string | undefined>
  saveState: (json: string) => Promise<void>
  openUrl?: (url: string) => Promise<void>
}

export interface Row {
  id: string
  key: MrKey
  label: string
  title: string
  note?: string
  pipeline: string
  unresolved: number
  state: 'open' | 'conflict' | 'ended' | 'needs attention' | 'auth needed' | 'unavailable' | 'offline'
  detail?: string
  autofix: boolean
  dim: boolean
}

const DISCOVER_EVERY_MS = 15_000
const CRED_TTL_MS = 60_000

export class Service {
  readonly host: Host
  readonly io: ServiceIO
  private settingsFn: () => Settings
  private store: SecretStore
  state!: WatchState
  poller!: Poller
  deliverer!: Deliverer
  private clients = new Map<string, GitLabClient>()
  private creds = new Map<string, { cred: Credential; at: number }>()
  private busy = false
  private cwd = ''
  /** Project of the session's working directory (set by discovery). */
  cwdProject?: { host: string; project: string }
  private lastBranchKey = ''
  private lastDiscover = 0
  private pendingLogin?: { host: HostConfig; verifier: string; state: string; redirect: string }

  constructor(host: Host, io: ServiceIO, settings: () => Settings, store: SecretStore) {
    this.host = host
    this.io = io
    this.settingsFn = settings
    this.store = store
  }

  settings(): Settings {
    return this.settingsFn()
  }

  async init(cwd: string): Promise<void> {
    this.cwd = cwd
    this.state = WatchState.load(await this.io.loadState(), j => this.io.saveState(j))
    this.poller = new Poller({
      state: this.state,
      settings: () => this.settings(),
      clientFor: h => this.clientFor(h),
      emit: (k, ev) => this.deliverer.enqueue(k, ev),
      changed: () => this.io.redraw(),
      now: () => this.host.now(),
    })
    this.deliverer = new Deliverer({
      state: this.state,
      submit: t => this.io.submit(t),
      notice: l => this.io.notice(l),
      isBusy: () => this.busy,
      maxAttempts: () => this.settings().maxFixAttempts,
      checkout: k => this.checkoutFor(k),
    })
  }

  setBusy(b: boolean): void {
    this.busy = b
    if (!b) void this.deliverer.flush().catch(() => undefined)
  }

  // ---------- clients & auth ----------

  async clientFor(hostUrl: string): Promise<GitLabClient> {
    const url = normaliseHostUrl(hostUrl)
    const cfg = hostFor(this.settings(), url)
    const cached = this.clients.get(url)
    if (cached) return cached
    const c = new GitLabClient(cfg, this.host.http, async () => (await this.credentialFor(cfg)).headers)
    this.clients.set(url, c)
    return c
  }

  private async credentialFor(cfg: HostConfig): Promise<Credential> {
    const url = normaliseHostUrl(cfg.url)
    const hit = this.creds.get(url)
    if (hit && this.host.now() - hit.at < CRED_TTL_MS) return hit.cred
    const cred = await resolveCredential(cfg, this.host, this.store)
    this.creds.set(url, { cred, at: this.host.now() })
    return cred
  }

  /** Forget cached clients and credentials (settings or login changed). */
  resetClients(): void {
    this.clients.clear()
    this.creds.clear()
  }

  // ---------- discovery (R1.1) ----------

  private async git(args: string[]): Promise<string | undefined> {
    try {
      const r = await this.host.run(['git', ...args], { cwd: this.cwd, timeoutMs: 10000 })
      return r.exitCode === 0 ? r.stdout.trim() : undefined
    } catch {
      return undefined
    }
  }

  /** Looks for an open MR whose source branch is the session's current branch. Cheap when the branch is unchanged. */
  async discover(force = false): Promise<void> {
    const now = this.host.now()
    if (!force && now - this.lastDiscover < DISCOVER_EVERY_MS) return
    this.lastDiscover = now
    const branch = (await this.git(['symbolic-ref', '--short', 'HEAD'])) ?? (await this.git(['rev-parse', '--abbrev-ref', 'HEAD']))
    if (!branch || branch === 'HEAD') return
    let remoteUrl = await this.git(['remote', 'get-url', 'origin'])
    if (!remoteUrl) {
      const first = (await this.git(['remote']))?.split(/\s+/)[0]
      if (first) remoteUrl = await this.git(['remote', 'get-url', first])
    }
    if (!remoteUrl) return
    const remote = parseRemote(remoteUrl)
    if (!remote) return
    const sig = `${remoteUrl}#${branch}`
    if (sig === this.lastBranchKey && !force) return
    for (const cand of candidatesFor(remote, this.settings().hosts)) {
      try {
        const client = await this.clientFor(cand.host)
        const mrs = await client.findMrsBySourceBranch(cand.project, branch)
        this.cwdProject = { host: cand.host, project: cand.project }
        this.lastBranchKey = sig
        for (const mr of mrs) {
          const key: MrKey = { host: cand.host, project: cand.project, iid: mr.iid }
          if (!this.state.has(key)) await this.state.add(key, { autofix: false, title: mr.title, webUrl: mr.web_url, sourceBranch: mr.source_branch })
        }
        this.io.redraw()
        return
      } catch (e) {
        // Wrong candidate (404) or unusable host: try the next; auth/offline problems are shown by the poller.
        if (e instanceof AuthError || (e instanceof GitLabError && e.kind !== 'notfound')) {
          this.cwdProject ??= { host: cand.host, project: cand.project }
          this.lastBranchKey = sig
          return
        }
      }
    }
    this.lastBranchKey = sig
  }

  checkoutFor(k: MrKey): Checkout {
    if (this.cwdProject && normaliseHostUrl(this.cwdProject.host) === normaliseHostUrl(k.host) && this.cwdProject.project === k.project) return { kind: 'cwd' }
    const p = this.settings().pathMap[k.project]
    if (p) return { kind: 'path', path: p }
    return { kind: 'unknown' }
  }

  // ---------- one scheduler tick ----------

  async tick(): Promise<void> {
    await this.discover().catch(() => undefined)
    await this.poller.cycle()
    await this.deliverer.flush()
  }

  // ---------- watch list operations ----------

  private defaultHost(): string | undefined {
    if (this.cwdProject) return this.cwdProject.host
    const hs = this.settings().hosts
    return hs.length === 1 ? hs[0]!.url : undefined
  }

  parseRef(input: string): MrKey | null {
    return parseMrRef(input, this.defaultHost(), this.settings().hosts)
  }

  /** Adds an MR (validating it exists) with autofix on or off. */
  async watch(input: string, opts: { autofix: boolean; note?: string }): Promise<{ ok: true; mr: WatchedMr } | { ok: false; error: string }> {
    const key = this.parseRef(input)
    if (!key) return { ok: false, error: `Cannot read "${input}" as an MR. Use a full MR URL or group/project!IID.` }
    let title: string | undefined
    let webUrl: string | undefined
    let sourceBranch: string | undefined
    try {
      const client = await this.clientFor(key.host)
      const mr = await client.getMr(key.project, key.iid)
      title = mr.title
      webUrl = mr.web_url
      sourceBranch = mr.source_branch
    } catch (e) {
      return { ok: false, error: this.describeError(e, key) }
    }
    const mr = await this.state.add(key, { autofix: opts.autofix, note: opts.note, title, webUrl, sourceBranch })
    if (opts.autofix) void this.poller.pollOne(key).catch(() => undefined)
    this.io.redraw()
    return { ok: true, mr }
  }

  async unwatch(ref: string): Promise<boolean> {
    const mr = this.state.find(ref)
    if (!mr) return false
    await this.state.remove(mr.key)
    this.io.redraw()
    return true
  }

  async setAutofix(ref: string | MrKey, on: boolean): Promise<WatchedMr | undefined> {
    const mr = typeof ref === 'string' ? this.state.find(ref) : this.state.get(ref)
    if (!mr) return undefined
    const r = await this.state.setAutofix(mr.key, on)
    this.io.redraw()
    // R7.2: switching on fetches state at once and delivers outstanding failures/threads.
    if (on) await this.poller.pollOne(mr.key).catch(() => undefined)
    return r
  }

  describeError(e: unknown, key?: MrKey): string {
    if (e instanceof AuthError) return `Auth needed for ${key?.host ?? 'host'}: ${e.hint}`
    if (e instanceof GitLabError) {
      if (e.kind === 'auth') return `Auth needed (HTTP ${e.status}) for ${key?.host ?? 'host'}: run /gitlab-autofix doctor`
      if (e.kind === 'notfound') return `Not found or no access: ${key ? mrLabel(key) : ''}`
      return `GitLab error: ${e.message}`
    }
    return (e as Error).message
  }

  // ---------- view model ----------

  rows(): Row[] {
    return this.state.list().map(m => this.row(m))
  }

  row(m: WatchedMr): Row {
    const health = this.poller.hostHealth(m.key.host)
    let state: Row['state'] = 'open'
    let detail: string | undefined
    let dim = false
    if (m.gone) {
      state = 'unavailable'
      detail = m.gone
      dim = true
    } else if (m.ended) {
      state = 'ended'
      detail = m.state
      dim = true
    } else if (health.status === 'auth') {
      state = 'auth needed'
      detail = health.hint
    } else if (m.exhausted) {
      state = 'needs attention'
      detail = 'same failure after the attempt cap'
    } else if (m.view.mergeStatus === 'conflict') {
      state = 'conflict'
    } else if (health.status === 'degraded' || health.status === 'ratelimited') {
      state = 'offline'
      detail = health.status
      dim = true
    }
    return {
      id: keyId(m.key),
      key: m.key,
      label: mrLabel(m.key),
      title: m.title ?? '',
      note: m.note,
      pipeline: m.view.pipelineStatus,
      unresolved: m.view.unresolvedThreads,
      state,
      detail,
      autofix: m.autofix,
      dim,
    }
  }

  statusText(): string {
    const rows = this.rows()
    if (!rows.length) return 'GitLab autofix: no merge requests watched. Use /gitlab-autofix watch <MR URL or group/project!IID>.'
    return [
      'GitLab autofix: watched merge requests',
      ...rows.map(r => {
        const m = this.state.get(r.id)!
        const att = Object.values(m.attempts).reduce((a, b) => Math.max(a, b), 0)
        return `${r.autofix ? '[x]' : '[ ]'} ${r.label}  ${r.title}  pipeline: ${r.pipeline}; unresolved threads: ${r.unresolved}; state: ${r.state}${r.detail ? ` (${r.detail})` : ''}${att ? `; fix attempts: ${att}/${this.settings().maxFixAttempts}` : ''}${r.note ? `; note: ${r.note}` : ''}\n    ${m.webUrl ?? keyId(m.key)}`
      }),
    ].join('\n')
  }

  // ---------- agent tools (R1.3, R5.1) ----------

  async toolWatch(input: { mr?: string; url?: string; project?: string; iid?: number; note?: string }): Promise<string> {
    const ref = input.mr ?? input.url ?? (input.project && input.iid ? `${input.project}!${input.iid}` : '')
    if (!ref) return JSON.stringify({ error: 'give mr (URL or group/project!IID)' })
    const r = await this.watch(ref, { autofix: true, note: input.note })
    if (!r.ok) return JSON.stringify({ error: r.error })
    return JSON.stringify(this.summary(r.mr))
  }

  async toolUnwatch(input: { mr: string }): Promise<string> {
    return JSON.stringify({ removed: await this.unwatch(input.mr) })
  }

  toolStatus(): string {
    return JSON.stringify(this.state.list().map(m => this.summary(m)))
  }

  summary(m: WatchedMr): Record<string, unknown> {
    const r = this.row(m)
    return {
      mr: r.label,
      host: m.key.host,
      url: m.webUrl,
      title: m.title,
      note: m.note,
      autofix: m.autofix,
      state: r.state,
      pipeline: m.view.pipelineStatus,
      unresolvedThreads: m.view.unresolvedThreads,
      mergeStatus: m.view.mergeStatus,
      fixAttempts: m.attempts,
      sourceBranch: m.sourceBranch,
    }
  }

  private mrFor(ref: string): WatchedMr | string {
    const m = this.state.find(ref)
    return m ?? `MR "${ref}" is not on the watch list; add it with gitlab_autofix_watch first`
  }

  async toolReply(input: { mr: string; discussion_id: string; body: string; resolve?: boolean }): Promise<string> {
    const m = this.mrFor(input.mr)
    if (typeof m === 'string') return JSON.stringify({ error: m })
    try {
      const c = await this.clientFor(m.key.host)
      const note = await c.replyToDiscussion(m.key.project, m.key.iid, input.discussion_id, withMarker(input.body))
      if (input.resolve) await c.resolveDiscussion(m.key.project, m.key.iid, input.discussion_id, true)
      return JSON.stringify({ posted: note.id, resolved: !!input.resolve })
    } catch (e) {
      return JSON.stringify({ error: this.describeError(e, m.key) })
    }
  }

  async toolNote(input: { mr: string; body: string }): Promise<string> {
    const m = this.mrFor(input.mr)
    if (typeof m === 'string') return JSON.stringify({ error: m })
    try {
      const c = await this.clientFor(m.key.host)
      const note = await c.postNote(m.key.project, m.key.iid, withMarker(input.body))
      return JSON.stringify({ posted: note.id })
    } catch (e) {
      return JSON.stringify({ error: this.describeError(e, m.key) })
    }
  }

  // ---------- OAuth login (R6.2) ----------

  async login(hostArg: string, pasted?: string): Promise<string> {
    const url = normaliseHostUrl(hostArg || this.defaultHost() || '')
    if (!url) return 'Usage: /gitlab-autofix login <host URL>'
    const cfg = hostFor(this.settings(), url)
    if (!cfg.oauthClientId) {
      return `No OAuth client ID for ${url}. Register an application on ${url}/-/user_settings/applications (scope api, not confidential, redirect URI http://127.0.0.1:${cfg.oauthPort ?? 7658}/callback) and add "${url} auth=oauth client=<application ID>" to the hosts setting.`
    }
    const port = cfg.oauthPort ?? 7658
    const redirect = `http://127.0.0.1:${port}/callback`
    if (pasted && this.pendingLogin) {
      return this.finishLogin(pasted)
    }
    const verifier = randomVerifier()
    const state = randomVerifier().slice(0, 24)
    this.pendingLogin = { host: cfg, verifier, state, redirect }
    const authUrl = authorizeUrl(cfg, redirect, await challengeFor(verifier), state)
    void this.listenForRedirect(port).catch(() => undefined)
    void this.io.openUrl?.(authUrl).catch(() => undefined)
    return `Sign in to ${url} in your browser (opened if possible):\n${authUrl}\nWaiting for the redirect on 127.0.0.1:${port}. If the browser cannot reach this machine, copy the final URL (or its code= value) and run: /gitlab-autofix login ${url} <that URL>`
  }

  private async listenForRedirect(port: number): Promise<void> {
    const script = `const h=require('http');const s=h.createServer((q,r)=>{if(q.url.startsWith('/callback')){r.end('<html><body>You can close this tab and return to Claude Code.</body></html>');process.stdout.write(q.url+String.fromCharCode(10));s.close();setTimeout(()=>process.exit(0),200)}else{r.statusCode=404;r.end()}});s.listen(${port},'127.0.0.1');setTimeout(()=>process.exit(2),290000)`
    const r = await this.host.run(['node', '-e', script], { timeoutMs: 295000 })
    const line = r.stdout.trim().split(/\r?\n/).pop()
    if (r.exitCode === 0 && line) {
      const msg = await this.finishLogin(line)
      this.io.notice(`GitLab autofix: ${msg}`)
    }
  }

  private async finishLogin(pastedUrlOrCode: string): Promise<string> {
    const p = this.pendingLogin
    if (!p) return 'No login in progress. Run /gitlab-autofix login <host> first.'
    let code = pastedUrlOrCode.trim()
    const m = /[?&]code=([^&\s]+)/.exec(code)
    if (m) code = decodeURIComponent(m[1]!)
    const st = /[?&]state=([^&\s]+)/.exec(pastedUrlOrCode)
    if (st && decodeURIComponent(st[1]!) !== p.state) return 'Login failed: state mismatch.'
    try {
      const t = await exchangeCode(this.host.http, p.host, code, p.verifier, p.redirect)
      await saveTokens(this.store, p.host, t)
      this.pendingLogin = undefined
      this.resetClients()
      this.poller.health.delete(normaliseHostUrl(p.host.url))
      this.io.redraw()
      return `Signed in to ${p.host.url} (token stored in ${this.store.describe()}).`
    } catch (e) {
      return `Login failed: ${(e as Error).message}`
    }
  }

  // ---------- doctor ----------

  async doctor(): Promise<string> {
    const hosts = new Map<string, HostConfig>()
    for (const h of this.settings().hosts) hosts.set(normaliseHostUrl(h.url), h)
    for (const m of this.state.list()) if (!hosts.has(m.key.host)) hosts.set(m.key.host, hostFor(this.settings(), m.key.host))
    if (this.cwdProject && !hosts.has(this.cwdProject.host)) hosts.set(this.cwdProject.host, hostFor(this.settings(), this.cwdProject.host))
    const out: string[] = []
    const glab = await this.host.run(['glab', '--version'], { timeoutMs: 5000 }).then(r => (r.exitCode === 0 ? r.stdout.trim().split('\n')[0] : 'not available'), () => 'not installed')
    out.push(`glab: ${glab}`)
    if (!hosts.size) out.push('No GitLab hosts configured or detected yet.')
    for (const [url, cfg] of hosts) {
      out.push(`\n${url}  (auth setting: ${cfg.auth}${cfg.caFile ? `, caFile ${cfg.caFile}` : ''}${cfg.insecureSkipVerify ? ', INSECURE: TLS verification off' : ''})`)
      try {
        const anon = await this.host.http({ method: 'GET', url: `${url}/api/v4/version`, headers: { accept: 'application/json' }, caFile: cfg.caFile, insecureSkipVerify: cfg.insecureSkipVerify, timeoutMs: 15000 })
        out.push(`  reachability/TLS: ok (HTTP ${anon.status})`)
      } catch (e) {
        out.push(`  reachability/TLS: FAILED (${(e as Error).message})`)
        continue
      }
      try {
        const cred = await this.credentialFor(cfg)
        out.push(`  auth in use: ${cred.source}`)
        const c = await this.clientFor(url)
        const v = await c.version().catch(() => null)
        out.push(`  GitLab version: ${v?.version ?? 'unknown'}`)
        const me = await c.currentUser()
        out.push(`  signed in as: ${me.username}`)
        const info = await c.tokenInfo()
        out.push(`  token scopes: ${info?.scopes?.join(', ') ?? 'unknown (OAuth tokens or old GitLab)'}${info?.scopes && !info.scopes.includes('api') ? '  <- needs "api" to reply and resolve threads' : ''}`)
      } catch (e) {
        out.push(`  auth: ${this.describeError(e, { host: url, project: '', iid: 0 })}`)
      }
    }
    return out.join('\n')
  }
}

export type { MrEvent }
export { hostnameOf }
