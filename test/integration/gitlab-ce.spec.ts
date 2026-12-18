// End-to-end against a real self-hosted GitLab CE in Docker (scripts/gitlab-ce.sh).
// Skipped unless GITLAB_CE_URL and GITLAB_CE_TOKEN are set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeHarness, type Harness } from '../helpers/harness.ts'

const url = process.env.GITLAB_CE_URL
const token = process.env.GITLAB_CE_TOKEN ?? ''
const skip = !url || !token

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${url}/api/v4${path}`, {
    method,
    headers: { 'private-token': token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok && res.status !== 404) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`)
  return res.status === 404 ? { __404: true } : text ? JSON.parse(text) : {}
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function until(what: string, fn: () => Promise<boolean>, ms = 300_000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(3000)
  }
  throw new Error(`timed out waiting for ${what}`)
}

const suffix = Math.random().toString(36).slice(2, 8)
const CI = `test:\n  script:\n    - if [ -f FAIL ]; then echo "marker-failure-line"; exit 1; fi\n    - echo ok\n`

async function makeProject(name: string): Promise<{ id: number; path: string }> {
  const p = await api('POST', '/projects', { name: `${name}-${suffix}`, initialize_with_readme: true, default_branch: 'main' })
  await until('default branch', async () => !(await api('GET', `/projects/${p.id}/repository/branches/main`)).__404, 60_000)
  await api('POST', `/projects/${p.id}/repository/commits`, {
    branch: 'main',
    commit_message: 'ci',
    actions: [{ action: 'create', file_path: '.gitlab-ci.yml', content: CI }, { action: 'create', file_path: 'file.txt', content: 'base\n' }],
  })
  return { id: p.id, path: p.path_with_namespace }
}

async function makeMr(p: { id: number }, branch: string): Promise<number> {
  await api('POST', `/projects/${p.id}/repository/commits`, {
    branch,
    start_branch: 'main',
    commit_message: `work on ${branch}`,
    actions: [{ action: 'update', file_path: 'file.txt', content: `${branch}\n` }],
  })
  const mr = await api('POST', `/projects/${p.id}/merge_requests`, { source_branch: branch, target_branch: 'main', title: `MR ${branch}` })
  return mr.iid
}

test('GitLab CE: every event type is delivered exactly once, across two projects, with no replay', { skip, timeout: 1_800_000 }, async () => {
  const brazil = await makeProject('brazil')
  const nstd = await makeProject('nstd')
  const bIid = await makeMr(brazil, 'feat-b')
  const nIid = await makeMr(nstd, 'feat-n')

  let h: Harness = await makeHarness({ hostSpec: `${url} auth=token token_env=GL_TOKEN`, env: { GL_TOKEN: token }, settings: { logTailLines: 50 } })
  const version = await h.svc.doctor()
  assert.match(version, /GitLab version: \d+\.\d+/)

  // R1.2: two MRs in two projects in one session.
  assert.ok((await h.svc.watch(`${url}/${brazil.path}/-/merge_requests/${bIid}`, { autofix: true, note: `needs NSTD MR !${nIid}` })).ok)
  assert.ok((await h.svc.watch(`${url}/${nstd.path}/-/merge_requests/${nIid}`, { autofix: true })).ok)
  const tick = () => h.svc.tick()

  // Wait for both initial pipelines to pass (no event for success).
  await until('first pipelines to succeed', async () => {
    await tick()
    return h.svc.rows().every(r => r.pipeline === 'success')
  })
  assert.equal(h.sent.length, 0, 'baseline produces no events')

  // R3.1: a new comment on the Brazil MR.
  await api('POST', `/projects/${brazil.id}/merge_requests/${bIid}/discussions`, { body: 'please add a unit test for file.txt' })
  await until('comment delivery', async () => (await tick(), h.sent.length >= 1), 60_000)
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0]!, new RegExp(brazil.path))
  assert.match(h.sent[0]!, /please add a unit test/)
  assert.match(h.sent[0]!, /needs NSTD MR/)
  await tick()
  assert.equal(h.sent.length, 1)

  // R3.2: a failing pipeline on the NSTD MR, with the job log tail.
  await api('POST', `/projects/${nstd.id}/repository/commits`, { branch: 'feat-n', commit_message: 'break', actions: [{ action: 'create', file_path: 'FAIL', content: 'x' }] })
  await until('failure delivery', async () => (await tick(), h.sent.length >= 2))
  assert.equal(h.sent.length, 2)
  assert.match(h.sent[1]!, new RegExp(nstd.path))
  assert.match(h.sent[1]!, /marker-failure-line/)
  await tick()
  assert.equal(h.sent.length, 2)

  // R3.4: a conflict on the Brazil MR (main changes file.txt differently).
  await api('POST', `/projects/${brazil.id}/repository/commits`, { branch: 'main', commit_message: 'conflicting change', actions: [{ action: 'update', file_path: 'file.txt', content: 'main-change\n' }] })
  await until('conflict delivery', async () => (await tick(), h.sent.length >= 3))
  assert.equal(h.sent.length, 3)
  assert.match(h.sent[2]!, /merge conflicts/)

  // R3.5: approvals. CE has no approvals API on most versions: the poller must cope (null), EE would emit an event.
  const ap = await api('POST', `/projects/${nstd.id}/merge_requests/${nIid}/approve`)
  await tick()
  if (ap.__404 || ap.message) assert.equal(h.sent.length, 3, 'no approval API on CE: nothing delivered, nothing broken')
  else await until('approval delivery', async () => (await tick(), h.sent.length >= 4), 60_000)
  const afterApprovals = h.sent.length

  // R2.4: restart with persisted state; nothing replays.
  h = await makeHarness({ hostSpec: `${url} auth=token token_env=GL_TOKEN`, env: { GL_TOKEN: token }, persisted: h.persisted })
  await h.svc.tick()
  assert.equal(h.sent.length, 0)

  // R3.3: close one MR and merge the other.
  await api('PUT', `/projects/${brazil.id}/merge_requests/${bIid}`, { state_event: 'close' })
  await until('close delivery', async () => (await h.svc.tick(), h.sent.length >= 1))
  assert.match(h.sent[0]!, /was closed/)
  await api('PUT', `/projects/${nstd.id}/merge_requests/${nIid}/merge`, { should_remove_source_branch: false })
  await until('merge delivery', async () => (await h.svc.tick(), h.sent.length >= 2))
  assert.match(h.sent[1]!, /was merged/)
  await h.svc.tick()
  assert.equal(h.sent.length, 2)
  assert.deepEqual(h.svc.rows().map(r => r.state), ['ended', 'ended'])
  void afterApprovals
})

test('GitLab CE: the agent reply tool marks its notes and they never wake the agent', { skip, timeout: 600_000 }, async () => {
  const p = await makeProject('reply')
  const iid = await makeMr(p, 'feat-r')
  const h = await makeHarness({ hostSpec: `${url} auth=token token_env=GL_TOKEN`, env: { GL_TOKEN: token } })
  assert.ok((await h.svc.watch(`${url}/${p.path}/-/merge_requests/${iid}`, { autofix: true })).ok)
  const d = await api('POST', `/projects/${p.id}/merge_requests/${iid}/discussions`, { body: 'rename foo' })
  await until('comment', async () => (await h.svc.tick(), h.sent.length >= 1), 60_000)
  const res = JSON.parse(await h.svc.toolReply({ mr: `${p.path}!${iid}`, discussion_id: d.id, body: 'renamed', resolve: true }))
  assert.ok(res.posted, JSON.stringify(res))
  JSON.parse(await h.svc.toolNote({ mr: `${p.path}!${iid}`, body: 'summary' }))
  const notes = await api('GET', `/projects/${p.id}/merge_requests/${iid}/notes`)
  assert.ok(notes.filter((n: any) => n.body.includes('claude-gitlab-autofix')).length >= 2)
  for (let i = 0; i < 3; i++) await h.svc.tick()
  assert.equal(h.sent.length, 1, h.sent.join('\n=====\n'))
  const after = await api('GET', `/projects/${p.id}/merge_requests/${iid}/discussions`)
  assert.ok(after.find((x: any) => x.id === d.id).notes[0].resolved)
})
