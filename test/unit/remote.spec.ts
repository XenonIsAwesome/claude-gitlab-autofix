import test from 'node:test'
import assert from 'node:assert/strict'
import { candidatesFor, parseMrRef, parseRemote } from '../../src/discovery/remote.ts'

test('parses https, ssh:// and scp-style remotes', () => {
  assert.deepEqual(parseRemote('https://gitlab.com/group/sub/proj.git'), { scheme: 'https', hostname: 'gitlab.com', port: undefined, segments: ['group', 'sub', 'proj'] })
  assert.deepEqual(parseRemote('git@gitlab.example.com:group/proj.git'), { scheme: 'ssh', hostname: 'gitlab.example.com', segments: ['group', 'proj'] })
  const s = parseRemote('ssh://git@gl.example.com:2222/group/proj.git')!
  assert.equal(s.scheme, 'ssh')
  assert.deepEqual(s.segments, ['group', 'proj'])
  assert.equal(parseRemote('/local/path'), null)
})

test('candidates: plain host, and subpath-hosted GitLab via config or by guessing', () => {
  const plain = candidatesFor(parseRemote('https://gl.example.com/a/b.git')!, [])
  assert.deepEqual(plain[0], { host: 'https://gl.example.com', project: 'a/b' })
  const cfg = candidatesFor(parseRemote('https://example.com/gitlab/a/b.git')!, [{ url: 'https://example.com/gitlab/', auth: 'auto' }])
  assert.deepEqual(cfg[0], { host: 'https://example.com/gitlab', project: 'a/b' })
  const guess = candidatesFor(parseRemote('https://example.com/gitlab/a/b.git')!, [])
  assert.ok(guess.some(c => c.host === 'https://example.com/gitlab' && c.project === 'a/b'))
  const ssh = candidatesFor(parseRemote('git@gl.example.com:a/b.git')!, [])
  assert.deepEqual(ssh, [{ host: 'https://gl.example.com', project: 'a/b' }])
})

test('MR refs: URL, subpath URL and short form', () => {
  assert.deepEqual(parseMrRef('https://gl.example.com/g/sub/p/-/merge_requests/12#note_5'), { host: 'https://gl.example.com', project: 'g/sub/p', iid: 12 })
  assert.deepEqual(parseMrRef('https://example.com/gitlab/g/p/-/merge_requests/3', undefined, [{ url: 'https://example.com/gitlab', auth: 'auto' }]), { host: 'https://example.com/gitlab', project: 'g/p', iid: 3 })
  assert.deepEqual(parseMrRef('g/p!7', 'https://gl.example.com/'), { host: 'https://gl.example.com', project: 'g/p', iid: 7 })
  assert.equal(parseMrRef('g/p!7'), null)
  assert.equal(parseMrRef('nonsense'), null)
})
