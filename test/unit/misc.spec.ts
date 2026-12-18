import test from 'node:test'
import assert from 'node:assert/strict'
import { settingsFrom, parseHostSpec } from '../../src/config.ts'
import { MARKER, VISIBLE_LINE, withMarker, hasMarker, isAgentCommitMessage } from '../../src/watch/marker.ts'
import { resolveCredential } from '../../src/auth/resolve.ts'
import { memoryStore } from '../../src/auth/store.ts'
import { AuthError } from '../../src/auth/types.ts'
import { challengeFor, authorizeUrl, base64url } from '../../src/auth/oauth.ts'
import { extractToken } from '../../src/auth/glab.ts'
import { parseCurlResponse, makeTransport } from '../../src/transport.ts'
import { tailOf } from '../../src/gitlab/client.ts'
import { nodeHost } from '../helpers/node-host.ts'
import type { Host } from '../../src/host.ts'

test('R8.1 settings: defaults, host specs and path map', () => {
  const s = settingsFrom({ hosts: ['https://gl.example.com/ auth=oauth client=abc ca=/x.pem token_env=TOK insecure=false port=7000'], pollIntervalSeconds: 5, pathMap: ['g/p=/src/p'] })
  assert.equal(s.pollIntervalSeconds, 30, 'below the minimum falls back to the default')
  assert.equal(s.maxFixAttempts, 3)
  assert.equal(s.logTailLines, 200)
  assert.deepEqual(s.hosts[0], { url: 'https://gl.example.com', auth: 'oauth', oauthClientId: 'abc', caFile: '/x.pem', tokenEnv: 'TOK', insecureSkipVerify: false, oauthPort: 7000 })
  assert.deepEqual(s.pathMap, { 'g/p': '/src/p' })
  assert.equal(parseHostSpec('not a url'), null)
  assert.equal(parseHostSpec('https://h')!.insecureSkipVerify, false, 'insecureSkipVerify defaults to false')
})

test('R5.1 marker: hidden marker plus visible line', () => {
  const b = withMarker('fixed')
  assert.ok(b.includes(MARKER) && b.includes(VISIBLE_LINE))
  assert.ok(hasMarker(b))
  assert.equal(withMarker(b), b)
  assert.ok(isAgentCommitMessage('fix\n\nClaude-Autofix: yes\n'))
  assert.ok(!isAgentCommitMessage('fix things'))
})

function hostWith(run: Host['run'], env: Record<string, string> = {}): Host {
  return { ...nodeHost(env), run }
}

test('R6.1 credential order: token env, then glab, then stored OAuth', async () => {
  const store = memoryStore()
  const cfg = { url: 'https://gl.example', auth: 'auto' as const, tokenEnv: 'TOK' }
  const calls: string[][] = []
  const run: Host['run'] = async argv => {
    calls.push(argv)
    return { exitCode: 0, stdout: 'glabtoken1234567890\n', stderr: '' }
  }
  let c = await resolveCredential(cfg, hostWith(run, { TOK: 'envtoken' }), store)
  assert.equal(c.source, 'token')
  assert.equal(calls.length, 0)
  c = await resolveCredential(cfg, hostWith(run), store)
  assert.equal(c.source, 'glab')
  const failRun: Host['run'] = async () => ({ exitCode: 1, stdout: '', stderr: 'no' })
  await store.set('oauth:https://gl.example', JSON.stringify({ access_token: 'oa' }))
  c = await resolveCredential(cfg, hostWith(failRun), store)
  assert.equal(c.source, 'oauth')
  assert.equal(c.headers.authorization, 'Bearer oa')
  await assert.rejects(resolveCredential({ ...cfg, auth: 'token' }, hostWith(failRun), store), AuthError)
  const noGlab: Host['run'] = async () => {
    throw new Error('ENOENT')
  }
  await assert.rejects(resolveCredential({ url: 'https://other', auth: 'auto' }, hostWith(noGlab), memoryStore()), AuthError)
})

test('R6.2 PKCE challenge matches RFC 7636 and the authorize URL carries it', async () => {
  assert.equal(await challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  const u = new URL(authorizeUrl({ url: 'https://gl.example/sub', auth: 'oauth', oauthClientId: 'cid' }, 'http://127.0.0.1:7658/callback', 'CH', 'ST'))
  assert.equal(u.pathname, '/sub/oauth/authorize')
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(u.searchParams.get('client_id'), 'cid')
  assert.equal(base64url(new Uint8Array([251, 255])), '-_8')
})

test('glab token extraction', () => {
  assert.equal(extractToken('glabtoken1234567890\n'), 'glabtoken1234567890')
  assert.equal(extractToken('x Token found: glpat-abc123\n'), 'glpat-abc123')
  assert.equal(extractToken('Token: **************'), null)
})

test('R6.4 curl fallback is used for caFile/insecure and keeps the token out of argv', async () => {
  const seen: { argv: string[]; stdin?: string }[] = []
  let fetched = 0
  const t = makeTransport(
    async () => {
      fetched++
      return { status: 200, headers: { 'X-Test': '1' }, text: '{}' }
    },
    async (argv, o) => {
      seen.push({ argv, stdin: o?.stdin })
      return { exitCode: 0, stdout: 'HTTP/1.1 200 OK\r\nETag: "a"\r\nX-Next-Page: 2\r\n\r\n[1]', stderr: '' }
    },
  )
  const plain = await t({ method: 'GET', url: 'https://h/x', headers: { 'private-token': 'SECRET' } })
  assert.equal(fetched, 1)
  assert.equal(plain.headers['x-test'], '1')
  const r = await t({ method: 'POST', url: 'https://h/y', headers: { 'private-token': 'SECRET' }, body: '{"a":"b\\"c"}', caFile: '/ca.pem' })
  assert.equal(fetched, 1)
  assert.equal(r.status, 200)
  assert.equal(r.headers['x-next-page'], '2')
  assert.equal(r.text, '[1]')
  assert.ok(seen[0]!.argv.includes('--cacert') && seen[0]!.argv.includes('/ca.pem'))
  assert.ok(!seen[0]!.argv.join(' ').includes('SECRET'))
  assert.ok(seen[0]!.stdin!.includes('SECRET'))
  await t({ method: 'GET', url: 'https://h/z', headers: {}, insecureSkipVerify: true })
  assert.ok(seen[1]!.argv.includes('-k'))
  assert.equal(parseCurlResponse('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 404 Not Found\r\nRetry-After: 3\r\n\r\nno').status, 404)
})

test('job log tail keeps the last N lines and strips ANSI', () => {
  const log = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n')
  const t = tailOf('\u001b[31mred\u001b[0m\n' + log, 200).split('\n')
  assert.equal(t.length, 200)
  assert.equal(t[199], 'line 299')
  assert.ok(!tailOf('\u001b[31mred\u001b[0m', 5).includes('\u001b'))
})
