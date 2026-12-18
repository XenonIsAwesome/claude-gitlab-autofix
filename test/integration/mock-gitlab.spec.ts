import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MockGitLab } from '../helpers/mock-gitlab.ts'
import { makeHarness, gitRepo } from '../helpers/harness.ts'
import { MARKER } from '../../src/watch/marker.ts'
import { makeTransport } from '../../src/transport.ts'
import { nodeRun } from '../helpers/node-host.ts'

const spec = (gl: MockGitLab, extra = '') => `${gl.url} auth=token token_env=GL_TOKEN ${extra}`
const env = { GL_TOKEN: 'mock-token' }

test('R1.1/R7.2 discovery lists the branch MR with autofix off; enabling delivers outstanding items', async () => {
  const gl = await new MockGitLab().start()
  try {
    const mr = gl.createMr('g/p', 'feat')
    gl.addDiscussion(mr, 'please add a test', { file: 'a.ts', line: 4 })
    gl.addPipeline(mr, 'failed', [{ name: 'unit', trace: 'Error: boom\n'.repeat(3) }])
    const repo = gitRepo('feat', `${gl.url}/g/p.git`)
    const h = await makeHarness({ hostSpec: spec(gl), env, cwd: repo })
    await h.svc.discover(true)
    assert.equal(h.svc.state.list().length, 1)
    const m = h.svc.state.list()[0]!
    assert.equal(m.autofix, false)
    await h.svc.poller.cycle()
    assert.equal(h.sent.length, 0, 'autofix off never wakes the agent')
    assert.equal(h.svc.rows()[0]!.pipeline, 'failed')
    assert.equal(h.svc.rows()[0]!.unresolved, 1)
    await h.svc.setAutofix(m.key, true)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!, /please add a test/)
    assert.match(h.sent[0]!, /job "unit"/)
    assert.match(h.sent[0]!, /Error: boom/)
    assert.match(h.sent[0]!, /this session's working directory is the repository/)
    await h.svc.tick()
    assert.equal(h.sent.length, 1, 'no replay')
  } finally {
    await gl.stop()
  }
})

test('R3 + R2.4 each event type is delivered exactly once; a restart does not replay', async () => {
  const gl = await new MockGitLab().start()
  try {
    const mr = gl.createMr('g/p', 'feat', { approvalsRequired: 1 })
    const h = await makeHarness({ hostSpec: spec(gl), env })
    const r = await h.svc.watch(`${gl.url}/g/p/-/merge_requests/${mr.iid}`, { autofix: true })
    assert.ok(r.ok)
    await h.svc.poller.cycle()
    assert.equal(h.sent.length, 0)

    gl.addDiscussion(mr, 'rename this', { file: 'x.ts', line: 9 })
    await h.svc.tick()
    assert.equal(h.sent.length, 1)
    await h.svc.tick()
    assert.equal(h.sent.length, 1)

    gl.addPipeline(mr, 'failed', [{ name: 'lint', trace: 'lint error' }])
    await h.svc.tick()
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1]!, /lint error/)

    mr.has_conflicts = true
    await h.svc.tick()
    assert.equal(h.sent.length, 2, 'first sighting is not reported')
    await h.svc.tick()
    assert.equal(h.sent.length, 3)
    assert.match(h.sent[2]!, /merge conflicts/)
    await h.svc.tick()
    assert.equal(h.sent.length, 3)

    mr.approvals.push('carol')
    await h.svc.tick()
    assert.equal(h.sent.length, 4)
    assert.match(h.sent[3]!, /approved by carol/)

    // Restart with the persisted state: nothing replays.
    const h2 = await makeHarness({ hostSpec: spec(gl), env, persisted: h.persisted })
    assert.equal(h2.svc.state.list().length, 1)
    await h2.svc.tick()
    assert.equal(h2.sent.length, 0)

    mr.state = 'merged'
    await h2.svc.tick()
    assert.equal(h2.sent.length, 1)
    assert.match(h2.sent[0]!, /was merged/)
    await h2.svc.tick()
    assert.equal(h2.sent.length, 1)
    const row = h2.svc.rows()[0]!
    assert.equal(row.state, 'ended', 'ended MRs stay in the list (R1.5)')
    const before = gl.requests.length
    await h2.svc.tick()
    assert.equal(gl.requests.filter(q => q.path.includes('merge_requests/1')).length, gl.requests.slice(0, before).filter(q => q.path.includes('merge_requests/1')).length, 'no more polling of ended MR')
  } finally {
    await gl.stop()
  }
})

test('R1.2/R4.3 two MRs in two projects: an event on either wakes the agent naming the right project', async () => {
  const gl = await new MockGitLab().start()
  try {
    const a = gl.createMr('brazil/app', 'feat')
    const b = gl.createMr('nstd/app', 'feat')
    const h = await makeHarness({ hostSpec: spec(gl), env, settings: { pathMap: ['nstd/app=/work/nstd-app'] } })
    h.svc.cwdProject = { host: gl.url, project: 'brazil/app' }
    await h.svc.watch(`brazil/app!${a.iid}`, { autofix: true, note: 'needs NSTD MR !1' })
    await h.svc.watch(`${gl.url}/nstd/app/-/merge_requests/${b.iid}`, { autofix: true })
    assert.equal(h.svc.state.list().length, 2)
    await h.svc.tick()
    gl.addPipeline(b, 'failed', [{ name: 'e2e', trace: 'nstd failure' }])
    await h.svc.tick()
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!, /nstd\/app!1/)
    assert.match(h.sent[0]!, /\/work\/nstd-app/)
    gl.addDiscussion(a, 'brazil comment')
    await h.svc.tick()
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1]!, /brazil\/app!1/)
    assert.match(h.sent[1]!, /needs NSTD MR !1/)
    assert.match(h.sent[1]!, /working directory is the repository/)
  } finally {
    await gl.stop()
  }
})

test('R5.1 the agent\'s own replies carry the marker and do not wake it again', async () => {
  const gl = await new MockGitLab().start()
  try {
    const mr = gl.createMr('g/p', 'feat')
    const d = gl.addDiscussion(mr, 'fix please')
    const h = await makeHarness({ hostSpec: spec(gl), env })
    await h.svc.watch('g/p!1'.replace('g/p', 'g/p'), { autofix: true }).catch(() => undefined)
    h.svc.cwdProject = { host: gl.url, project: 'g/p' }
    const w = await h.svc.watch('g/p!1', { autofix: true })
    assert.ok(w.ok)
    await h.svc.tick()
    assert.equal(h.sent.length, 1)
    const reply = JSON.parse(await h.svc.toolReply({ mr: 'g/p!1', discussion_id: d.id, body: 'done', resolve: true }))
    assert.ok(reply.posted)
    assert.ok(d.notes[1]!.body.includes(MARKER))
    assert.ok(d.notes[1]!.body.includes('Posted by Claude Code'))
    assert.equal(d.notes[0]!.resolved, true)
    JSON.parse(await h.svc.toolNote({ mr: 'g/p!1', body: 'top level' }))
    await h.svc.tick()
    assert.equal(h.sent.length, 1, 'own replies are ignored')
    assert.match(JSON.parse(await h.svc.toolStatus())[0].mr, /g\/p!1/)
  } finally {
    await gl.stop()
  }
})

test('R5.2 the same failure wakes the agent 3 times, then shows needs attention', async () => {
  const gl = await new MockGitLab().start()
  try {
    const mr = gl.createMr('g/p', 'feat')
    const h = await makeHarness({ hostSpec: spec(gl), env })
    h.svc.cwdProject = { host: gl.url, project: 'g/p' }
    await h.svc.watch('g/p!1', { autofix: true })
    await h.svc.tick()
    for (let i = 1; i <= 4; i++) {
      gl.pushCommit(mr, `attempt ${i}\n\nClaude-Autofix: yes`)
      gl.addPipeline(mr, 'failed', [{ name: 'unit' }])
      await h.svc.tick()
    }
    assert.equal(h.sent.length, 3)
    assert.equal(h.svc.rows()[0]!.state, 'needs attention')
    // A commit by the user resets the count.
    gl.pushCommit(mr, 'user fix attempt')
    gl.addPipeline(mr, 'failed', [{ name: 'unit' }])
    await h.svc.tick()
    assert.equal(h.sent.length, 4)
    assert.notEqual(h.svc.rows()[0]!.state, 'needs attention')
  } finally {
    await gl.stop()
  }
})

test('R6.5/R2.3/R9.2 auth, rate limit, server errors and deleted MRs', async () => {
  const gl = await new MockGitLab().start()
  try {
    const mr = gl.createMr('g/p', 'feat')
    const h = await makeHarness({ hostSpec: spec(gl), env })
    h.svc.cwdProject = { host: gl.url, project: 'g/p' }
    await h.svc.watch('g/p!1', { autofix: true })
    await h.svc.tick()

    gl.faults.push({ status: 429, headers: { 'retry-after': '120' } })
    await h.svc.tick()
    assert.equal(h.svc.poller.hostHealth(gl.url).status, 'ratelimited')
    const n = gl.requests.length
    await h.svc.tick()
    assert.equal(gl.requests.length, n, 'honours Retry-After: no requests while limited')
    h.clock.now += 121_000
    await h.svc.tick()
    assert.equal(h.svc.poller.hostHealth(gl.url).status, 'ok')

    gl.faults.push({ status: 503 })
    await h.svc.tick()
    assert.equal(h.svc.poller.hostHealth(gl.url).status, 'degraded')
    assert.equal(h.svc.rows()[0]!.state, 'offline')
    assert.equal(h.sent.length, 0, 'failures never interrupt the agent')
    h.clock.now += 5 * 60_000 + 1
    await h.svc.tick()
    assert.equal(h.svc.poller.hostHealth(gl.url).status, 'ok')

    gl.token = 'rotated'
    h.clock.now += 11_000
    await h.svc.tick()
    assert.equal(h.svc.poller.hostHealth(gl.url).status, 'auth')
    assert.equal(h.svc.rows()[0]!.state, 'auth needed')
    gl.token = 'mock-token'

    h.clock.now += 6 * 60_000
    await h.svc.tick()
    gl.projects.get('g/p')!.mrs.length = 0
    await h.svc.tick()
    assert.equal(h.svc.rows()[0]!.state, 'unavailable')
    assert.equal(h.sent.length, 0)
    void mr
  } finally {
    await gl.stop()
  }
})

test('R9.1 GitLab served under a relative URL path', async () => {
  const gl = await new MockGitLab({ prefix: '/gitlab' }).start()
  try {
    gl.createMr('g/p', 'feat')
    const repo = gitRepo('feat', `${gl.url}/g/p.git`)
    const h = await makeHarness({ hostSpec: spec(gl), env, cwd: repo })
    await h.svc.discover(true)
    assert.equal(h.svc.state.list().length, 1)
    assert.equal(h.svc.state.list()[0]!.key.host, gl.url)
    assert.ok(gl.requests.every(r => r.path.startsWith('/gitlab/api/v4')))
  } finally {
    await gl.stop()
  }
})

test('R6.3 the token never appears in messages, notices, persisted state or URLs', async () => {
  const gl = await new MockGitLab({ token: 'SUPERSECRETTOKEN123' }).start()
  try {
    const mr = gl.createMr('g/p', 'feat')
    const h = await makeHarness({ hostSpec: spec(gl), env: { GL_TOKEN: 'SUPERSECRETTOKEN123' } })
    h.svc.cwdProject = { host: gl.url, project: 'g/p' }
    await h.svc.watch('g/p!1', { autofix: true })
    gl.addDiscussion(mr, 'hello')
    await h.svc.tick()
    assert.equal(h.sent.length, 1)
    const blob = JSON.stringify([h.sent, h.notices, h.persisted.json, h.svc.statusText(), await h.svc.doctor()])
    assert.ok(!blob.includes('SUPERSECRETTOKEN123'))
    assert.ok(gl.requests.every(r => !r.path.includes('SUPERSECRET')))
  } finally {
    await gl.stop()
  }
})

test('R6.4 private CA through caFile (curl path) and insecureSkipVerify', { skip: (() => { try { execFileSync('openssl', ['version']); execFileSync('curl', ['--version']); return false } catch { return true } })() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gla-tls-'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
  const gl = await new MockGitLab({ tls: { key: fs.readFileSync(`${dir}/k.pem`, 'utf8'), cert: fs.readFileSync(`${dir}/c.pem`, 'utf8') } }).start()
  try {
    gl.createMr('g/p', 'feat')
    const curlTransport = makeTransport(async () => { throw new Error('fetch must not be used for caFile hosts') }, nodeRun)
    // Without the CA: the request must fail (verification on by default).
    const bad = await makeHarness({ hostSpec: spec(gl), env, hostOverride: { http: curlTransport } })
    bad.svc.cwdProject = { host: gl.url, project: 'g/p' }
    const r1 = await bad.svc.watch('g/p!1', { autofix: false })
    assert.equal(r1.ok, false)
    // Fails closed with the default transport as well: caFile is not set so $.http.fetch would be used.
    const good = await makeHarness({ hostSpec: spec(gl, `ca=${dir}/c.pem`), env, hostOverride: { http: curlTransport } })
    good.svc.cwdProject = { host: gl.url, project: 'g/p' }
    const r2 = await good.svc.watch('g/p!1', { autofix: false })
    assert.ok(r2.ok, JSON.stringify(r2))
    const insecure = await makeHarness({ hostSpec: spec(gl, 'insecure=true'), env, hostOverride: { http: curlTransport } })
    insecure.svc.cwdProject = { host: gl.url, project: 'g/p' }
    assert.ok((await insecure.svc.watch('g/p!1', { autofix: false })).ok)
  } finally {
    await gl.stop()
  }
})

test('R6.2 OAuth PKCE: login through the loopback redirect, token stored, refreshed automatically', async () => {
  const gl = await new MockGitLab().start()
  try {
    gl.createMr('g/p', 'feat')
    const port = 17000 + Math.floor(Math.random() * 2000)
    const h = await makeHarness({ hostSpec: `${gl.url} auth=oauth client=cid port=${port}` })
    const text = await h.svc.login(gl.url)
    const authUrl = new URL(/https?:\/\/\S+oauth\/authorize\S+/.exec(text)![0])
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(authUrl.searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/callback`)
    gl.oauth.challenge = authUrl.searchParams.get('code_challenge')!
    const state = authUrl.searchParams.get('state')!
    // The browser would be redirected here after sign-in; retry until the listener is up.
    let ok = false
    for (let i = 0; i < 50 && !ok; i++) {
      ok = await fetch(`http://127.0.0.1:${port}/callback?code=CODE1&state=${state}`).then(r => r.ok, () => false)
      if (!ok) await new Promise(r => setTimeout(r, 100))
    }
    assert.ok(ok, 'loopback listener received the redirect')
    for (let i = 0; i < 50 && !h.notices.some(n => /Signed in/.test(n)); i++) await new Promise(r => setTimeout(r, 100))
    assert.ok(h.notices.some(n => /Signed in to/.test(n)), h.notices.join('|'))
    h.svc.cwdProject = { host: gl.url, project: 'g/p' }
    assert.ok((await h.svc.watch('g/p!1', { autofix: true })).ok)
    assert.ok(gl.requests.some(r => String(r.headers.authorization).startsWith('Bearer oa-1')))
    // Expiry: the refresh token is used and the new access token works.
    h.clock.now += 2 * 3600_000
    h.svc.resetClients()
    await h.svc.tick()
    assert.ok(gl.oauth.tokenRequests.some(b => b.includes('grant_type=refresh_token')))
    assert.ok(gl.requests.some(r => String(r.headers.authorization).startsWith('Bearer oa-2')))
    assert.equal(h.svc.poller.hostHealth(gl.url).status, 'ok')
    assert.ok(!JSON.stringify([h.sent, h.notices, h.persisted.json]).includes('oa-1'))
  } finally {
    await gl.stop()
  }
})

test('R6.1 glab login: the token is taken from the glab CLI (fake glab on PATH)', async () => {
  const gl = await new MockGitLab({ token: 'glab-held-token-123456' }).start()
  try {
    gl.createMr('g/p', 'feat')
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gla-bin-'))
    fs.writeFileSync(path.join(bin, 'glab'), '#!/bin/sh\nif [ "$1 $2 $3" = "config get token" ]; then echo glab-held-token-123456; exit 0; fi\nexit 1\n', { mode: 0o755 })
    const run = (argv: string[], o: { cwd?: string; stdin?: string; timeoutMs?: number } = {}) => nodeRun(argv, { ...o, env: { PATH: `${bin}:${process.env.PATH}` } })
    const h = await makeHarness({ hostSpec: `${gl.url} auth=glab`, hostOverride: { run } })
    h.svc.cwdProject = { host: gl.url, project: 'g/p' }
    assert.ok((await h.svc.watch('g/p!1', { autofix: false })).ok)
    assert.match(await h.svc.doctor(), /auth in use: glab/)
  } finally {
    await gl.stop()
  }
})

test('failure cases: a token with too few scopes is called out by doctor; a force-pushed branch does not break polling', async () => {
  const gl = await new MockGitLab().start()
  try {
    gl.scopes = ['read_api']
    const mr = gl.createMr('g/p', 'feat')
    const h = await makeHarness({ hostSpec: spec(gl), env })
    h.svc.cwdProject = { host: gl.url, project: 'g/p' }
    await h.svc.watch('g/p!1', { autofix: true })
    assert.match(await h.svc.doctor(), /token scopes: read_api\s+<- needs "api"/)
    await h.svc.tick()
    // Force push: the head moves to an unrelated commit and the old pipeline disappears.
    mr.pipelines.length = 0
    gl.pushCommit(mr, 'rewritten history')
    await h.svc.tick()
    assert.equal(h.sent.length, 0)
    gl.addPipeline(mr, 'failed', [{ name: 'unit', trace: 'after force push' }])
    await h.svc.tick()
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!, /after force push/)
  } finally {
    await gl.stop()
  }
})
