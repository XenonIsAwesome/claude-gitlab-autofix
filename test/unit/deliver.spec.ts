import test from 'node:test'
import assert from 'node:assert/strict'
import { Deliverer, buildMessage, noticeLine, eventKey } from '../../src/watch/deliver.ts'
import { WatchState } from '../../src/watch/state.ts'
import type { MrEvent } from '../../src/types.ts'
import { baseMr } from '../helpers/fixtures.ts'

const comment = (id: number, extra = {}): MrEvent => ({ type: 'comment', noteId: id, discussionId: 'd' + id, author: 'bob', text: 'rename x', file: 'a.ts', line: 3, resolvable: true, ...extra })

async function setup(opts: { busy?: boolean } = {}) {
  const state = new WatchState(() => undefined)
  const mr = await state.add({ host: 'https://gl.example', project: 'g/brazil', iid: 41 }, { autofix: true, title: 'Add thing' })
  const sent: string[] = []
  const notices: string[] = []
  let busy = !!opts.busy
  const d = new Deliverer({
    state,
    submit: async t => void sent.push(t),
    notice: l => void notices.push(l),
    isBusy: () => busy,
    maxAttempts: () => 3,
    checkout: () => ({ kind: 'unknown' }),
  })
  return { state, mr, sent, notices, d, setBusy: (b: boolean) => (busy = b) }
}

test('R3.6 events of one poll are batched into one message naming the MR, URL and events', async () => {
  const { d, mr, sent, notices } = await setup()
  await d.enqueue(mr.key, [comment(1), comment(2), { type: 'conflict', status: 'cannot_be_merged' }])
  assert.equal(sent.length, 1)
  const m = sent[0]!
  assert.match(m, /g\/brazil!41/)
  assert.match(m, /https:\/\/gl\.example\/g\/brazil\/-\/merge_requests\/41/)
  assert.match(m, /thread d1/)
  assert.match(m, /merge conflicts/)
  assert.match(m, /NOT this session's working directory/)
  assert.deepEqual(notices, ['GitLab autofix: 2 new comments, merge conflict on g/brazil!41'])
})

test('R3.7 events wait while the agent is busy and are delivered once idle; duplicates never twice', async () => {
  const { d, mr, sent, setBusy, state } = await setup({ busy: true })
  await d.enqueue(mr.key, [comment(1)])
  await d.enqueue(mr.key, [comment(1), comment(2)])
  assert.equal(sent.length, 0)
  assert.equal(state.pending[Object.keys(state.pending)[0]!]!.length, 2)
  setBusy(false)
  await d.flush()
  assert.equal(sent.length, 1)
  await d.enqueue(mr.key, [comment(1), comment(2)])
  assert.equal(sent.length, 1, 'already delivered')
  await d.enqueue(mr.key, [comment(3)])
  assert.equal(sent.length, 2)
})

test('failed submit re-queues the events', async () => {
  const state = new WatchState(() => undefined)
  const mr = await state.add({ host: 'https://h', project: 'a/b', iid: 1 }, { autofix: true })
  let fail = true
  const sent: string[] = []
  const d = new Deliverer({ state, submit: async t => { if (fail) throw new Error('x'); sent.push(t) }, notice: () => undefined, isBusy: () => false, maxAttempts: () => 3, checkout: () => ({ kind: 'cwd' }) })
  await d.enqueue(mr.key, [comment(1)])
  assert.equal(sent.length, 0)
  fail = false
  await d.flush()
  assert.equal(sent.length, 1)
})

test('R4.2/R4.3 message tells the agent what to do and where to work', () => {
  const mr = baseMr({ note: 'needs NSTD MR !12', title: 'T', sourceBranch: 'feat' })
  const ev: MrEvent = { type: 'pipeline-failed', pipelineId: 9, ref: 'feat', signature: 's', jobs: [{ id: 1, name: 'unit', logTail: 'AssertionError' }] }
  mr.attempts = { s: 2 }
  const text = buildMessage({ mr, events: [ev], checkout: { kind: 'path', path: '/src/p' }, maxAttempts: 3 })
  assert.match(text, /needs NSTD MR !12/)
  assert.match(text, /\/src\/p/)
  assert.match(text, /job "unit"/)
  assert.match(text, /AssertionError/)
  assert.match(text, /gitlab_autofix_reply/)
  assert.match(text, /Claude-Autofix: yes/)
  assert.match(text, /attempt 2 of 3/)
  assert.match(text, /Do not approve or merge/)
  assert.match(noticeLine(mr, [ev]), /1 failed job/)
  assert.equal(eventKey(ev), 'p:9')
})

test('R8.2 state round-trips through persistence; R1.2 several MRs coexist', async () => {
  let saved = ''
  const s = new WatchState(j => void (saved = j))
  await s.add({ host: 'https://a', project: 'brazil/x', iid: 1 }, { autofix: true, note: 'pair' })
  await s.add({ host: 'https://a', project: 'nstd/y', iid: 1 }, { autofix: false })
  await s.add({ host: 'https://b', project: 'brazil/x', iid: 1 }, { autofix: false })
  assert.equal(s.list().length, 3)
  const r = WatchState.load(saved, () => undefined)
  assert.equal(r.list().length, 3)
  assert.equal(r.find('brazil/x!1' )?.note, undefined, 'ambiguous ref is not guessed')
  assert.equal(r.find('nstd/y!1')?.key.project, 'nstd/y')
  assert.equal(r.find('y!1')?.key.project, 'nstd/y')
})

test('R3.7 conflicts and approval changes that recur are delivered again', async () => {
  const { d, mr, sent } = await setup()
  const conflict: MrEvent = { type: 'conflict', status: 'cannot_be_merged' }
  const approved: MrEvent = { type: 'approvals', detail: 'approved by carol' }
  await d.enqueue(mr.key, [conflict, approved])
  await d.enqueue(mr.key, [conflict, approved])
  assert.equal(sent.length, 2)
})
