import test from 'node:test'
import assert from 'node:assert/strict'
import { computeEvents } from '../../src/watch/events.ts'
import { MARKER } from '../../src/watch/marker.ts'
import { baseMr, disc, glMr, snap } from '../helpers/fixtures.ts'

const opts = { maxAttempts: 3 }
const types = (r: ReturnType<typeof computeEvents>) => r.events.map(e => e.type)

test('R3.1 new comments become events once; system notes, resolved threads and marked notes are ignored', () => {
  let mr = baseMr()
  mr.cursors = { ...mr.cursors, baselined: true, lastNoteId: 10 }
  const s = snap({
    discussions: [
      disc('a', [{ id: 11, body: 'please rename', author: 'bob' }]),
      disc('b', [{ id: 12, system: true, body: 'added 1 commit' }]),
      disc('c', [{ id: 13, resolved: true }]),
      disc('d', [{ id: 14, body: `bot reply\n${MARKER}` }]),
      disc('e', [{ id: 9, body: 'old' }]),
    ],
  })
  const r = computeEvents(mr, s, opts)
  assert.equal(r.events.length, 1)
  const e = r.events[0]!
  assert.equal(e.type, 'comment')
  if (e.type === 'comment') {
    assert.equal(e.author, 'bob')
    assert.equal(e.discussionId, 'a')
    assert.equal(e.text, 'please rename')
  }
  assert.equal(r.next.cursors.lastNoteId, 14)
  // R2.4: a second pass over the same data yields nothing
  const again = computeEvents(r.next, s, opts)
  assert.equal(again.events.length, 0)
})

test('R7.2 first poll delivers outstanding unresolved threads, not threads the agent answered last', () => {
  const s = snap({ discussions: [disc('a', [{ id: 1, body: 'fix' }]), disc('b', [{ id: 2, body: 'q' }, { id: 3, body: `done ${MARKER}` }]), disc('c', [{ id: 4, resolved: true }])] })
  const r = computeEvents(baseMr(), s, opts)
  assert.deepEqual(r.events.map(e => (e.type === 'comment' ? e.discussionId : e.type)), ['a'])
  assert.equal(r.next.cursors.lastNoteId, 4)
  assert.equal(r.next.view.unresolvedThreads, 2)
})

test('R3.2 failed head pipeline produces one event with jobs and logs; cancelled/skipped/running do not', () => {
  const failed = (id: number, status: string) => glMr({ head_pipeline: { id, status, ref: 'feat' } })
  const jobs = [{ id: 7, name: 'unit', logTail: 'boom' }]
  let r = computeEvents(baseMr(), snap({ mr: failed(5, 'failed'), failedJobs: jobs }), opts)
  assert.deepEqual(types(r), ['pipeline-failed'])
  r = computeEvents(r.next, snap({ mr: failed(5, 'failed'), failedJobs: jobs }), opts)
  assert.equal(r.events.length, 0)
  for (const st of ['canceled', 'skipped', 'running', 'success']) {
    const x = computeEvents(baseMr(), snap({ mr: failed(9, st) }), opts)
    assert.equal(x.events.length, 0, st)
  }
})

test('R5.2 attempt cap: 3 wake-ups for the same failure, then needs attention; new failure resets', () => {
  let mr = baseMr()
  const jobs = [{ id: 1, name: 'unit', logTail: 'x' }]
  const run = (id: number, js = jobs) => {
    const r = computeEvents(mr, snap({ mr: glMr({ head_pipeline: { id, status: 'failed', ref: 'feat' } }), failedJobs: js }), opts)
    mr = r.next
    return r
  }
  assert.equal(run(1).events.length, 1)
  assert.equal(run(2).events.length, 1)
  assert.equal(run(3).events.length, 1)
  const fourth = run(4)
  assert.equal(fourth.events.length, 0)
  assert.equal(fourth.suppressed, true)
  assert.ok(mr.exhausted)
  const other = run(5, [{ id: 2, name: 'lint', logTail: 'y' }])
  assert.equal(other.events.length, 1)
  assert.equal(mr.exhausted, undefined)
})

test('R5.2 a new commit by the user resets the count; the agent\'s own commit does not', () => {
  const failing = (id: number, sha: string) => snap({ mr: glMr({ sha, head_pipeline: { id, status: 'failed', ref: 'feat' } }), failedJobs: [{ id: 1, name: 'unit', logTail: '' }] })
  let mr = baseMr({ headSha: 'aaa' })
  for (let i = 1; i <= 3; i++) mr = computeEvents(mr, failing(i, 'aaa'), opts).next
  assert.equal(computeEvents(mr, failing(4, 'aaa'), opts).events.length, 0)
  const agentCommit = computeEvents(mr, failing(4, 'bbb'), { ...opts, headIsUserCommit: false })
  assert.equal(agentCommit.events.length, 0)
  const userCommit = computeEvents(mr, failing(4, 'bbb'), { ...opts, headIsUserCommit: true })
  assert.equal(userCommit.events.length, 1)
})

test('R3.3 merged and closed are reported once and mark the MR ended', () => {
  for (const state of ['merged', 'closed'] as const) {
    const r = computeEvents(baseMr(), snap({ mr: glMr({ state }) }), opts)
    assert.deepEqual(types(r), ['ended'])
    assert.equal(r.next.ended, true)
    assert.equal(computeEvents(r.next, snap({ mr: glMr({ state }) }), opts).events.length, 0)
  }
})

test('R3.4 conflict event fires on the transition, not repeatedly, and again after it clears', () => {
  let mr = baseMr()
  mr.cursors = { ...mr.cursors, baselined: true, mergeStatus: 'ok' }
  const conflict = snap({ mr: glMr({ merge_status: 'cannot_be_merged', has_conflicts: true }) })
  let r = computeEvents(mr, conflict, opts)
  assert.equal(r.events.length, 0, 'a conflict must be seen on two consecutive polls')
  r = computeEvents(r.next, conflict, opts)
  assert.deepEqual(types(r), ['conflict'])
  r = computeEvents(r.next, conflict, opts)
  assert.equal(r.events.length, 0)
  const blip = computeEvents(computeEvents(mr, conflict, opts).next, snap(), opts)
  assert.equal(computeEvents(blip.next, conflict, opts).events.length, 0, 'a transient conflict that clears is never reported')
  r = computeEvents(r.next, snap({ mr: glMr({ merge_status: 'checking', has_conflicts: false }) }), opts)
  assert.equal(r.events.length, 0)
  r = computeEvents(r.next, snap(), opts)
  r = computeEvents(r.next, conflict, opts)
  r = computeEvents(r.next, conflict, opts)
  assert.deepEqual(types(r), ['conflict'])
})

test('R3.5 approval changes are reported with who and what', () => {
  const ap = (users: string[], left: number) => snap({ approvals: { approved: left === 0 && users.length > 0, approvals_left: left, approved_by: users.map(u => ({ user: { username: u } })) } })
  let r = computeEvents(baseMr(), ap([], 1), opts)
  assert.equal(r.events.length, 0)
  r = computeEvents(r.next, ap(['carol'], 0), opts)
  assert.equal(r.events.length, 1)
  const e = r.events[0]!
  assert.equal(e.type, 'approvals')
  if (e.type === 'approvals') assert.match(e.detail, /approved by carol/)
  r = computeEvents(r.next, ap([], 1), opts)
  const e2 = r.events[0]!
  if (e2.type === 'approvals') assert.match(e2.detail, /approval by carol removed/)
  assert.equal(computeEvents(r.next, ap([], 1), opts).events.length, 0)
})
