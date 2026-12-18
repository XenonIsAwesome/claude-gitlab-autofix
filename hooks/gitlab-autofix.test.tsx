import { expect, test } from 'claude-code/testing'

const BASE = 'https://gl.test'
const mr = {
  id: 1, iid: 7, project_id: 1, title: 'Add thing', state: 'opened', web_url: `${BASE}/g/p/-/merge_requests/7`, source_branch: 'feat', target_branch: 'main', sha: 'abc',
  merge_status: 'can_be_merged', has_conflicts: false, head_pipeline: { id: 9, status: 'failed', ref: 'feat' },
}
const json = (body: unknown) => ({ value: { status: 200, ok: true, headers: { 'content-type': 'application/json' }, text: JSON.stringify(body) } })

function engine(on: any, calls: { submitted: string[]; stored: Record<string, unknown>; registered: string[]; logged: string[] }) {
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }))
  on('session.machine', () => ({ value: { sysname: 'Linux', release: '', machine: 'x86_64', packageManagers: [] } }))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: calls.stored[e.key] }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    calls.stored[e.key] = e.value
    return { value: undefined }
  })
  on('tool.register', (_: unknown, e: { name: string }) => {
    calls.registered.push(e.name)
    return { value: { tool: `mcp__gitlab-autofix__${e.name}` } }
  })
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  on('clock.every', () => ({ value: { cancel: null } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.log', (_: unknown, e: { text: string }) => {
    calls.logged.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_: unknown, e: { text: string }) => {
    calls.submitted.push(e.text)
    return { text: e.text }
  })
  on('process.run', (_: unknown, e: { argv: string[] }) => {
    const a = e.argv.join(' ')
    if (a.startsWith('printenv')) return { value: { exitCode: 0, stdout: 'tok\n', stderr: '' } }
    if (a.startsWith('git symbolic-ref')) return { value: { exitCode: 0, stdout: 'feat\n', stderr: '' } }
    if (a.startsWith('git remote get-url')) return { value: { exitCode: 0, stdout: `${BASE}/g/p.git\n`, stderr: '' } }
    return { value: { exitCode: 1, stdout: '', stderr: '' } }
  })
  on('http.fetch', (_: unknown, e: { url: string }) => {
    const u = new URL(e.url)
    if (u.pathname.endsWith('/merge_requests') && u.searchParams.get('source_branch') === 'feat') return json([mr])
    if (u.pathname.endsWith('/merge_requests/7')) return json(mr)
    if (u.pathname.endsWith('/discussions')) return json([])
    if (u.pathname.endsWith('/approvals')) return json({ approved: false, approvals_left: 0, approved_by: [] })
    if (u.pathname.endsWith('/pipelines/9/jobs')) return json([{ id: 3, name: 'unit', status: 'failed', stage: 'test' }])
    if (u.pathname.endsWith('/jobs/3/trace')) return { value: { status: 200, ok: true, headers: {}, text: 'AssertionError: boom\n' } }
    if (u.pathname.endsWith('/repository/commits/abc')) return json({ id: 'abc', message: 'x' })
    return { value: { status: 404, ok: false, headers: {}, text: '{}' } }
  })
}

const settle = () => new Promise<void>(r => setTimeout(r, 50))

const options = { hosts: [`${BASE} auth=token token_env=GL_TOKEN`], pollIntervalSeconds: 30 }

test('the mod registers its tools and command, discovers the branch MR and draws the band on every surface', { options }, async ($, on) => {
  const calls = { submitted: [] as string[], stored: {} as Record<string, unknown>, registered: [] as string[], logged: [] as string[] }
  engine(on, calls)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(calls.registered).toEqual(['gitlab_autofix_watch', 'gitlab_autofix_unwatch', 'gitlab_autofix_status', 'gitlab_autofix_reply', 'gitlab_autofix_note'])

  await settle()
  const list = await $.command.run({ command: 'gitlab-autofix', args: '' })
  expect(list.text).toMatch(/g\/p!7/)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'gitlab-autofix', surface, component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false } })
    expect((await ui.find({ type: 'Text', text: /g\/p!7/ }))?.text).toMatch(/g\/p!7/)
    expect(await ui.find({ type: 'Button', text: /Auto-fix CI/ })).toBeDefined()
    await ui.unmount()
  }
})

test('ticking the checkbox turns autofix on and delivers the failed pipeline', { options }, async ($, on) => {
  const calls = { submitted: [] as string[], stored: {} as Record<string, unknown>, registered: [] as string[], logged: [] as string[] }
  engine(on, calls)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ plugin: 'gitlab-autofix', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false } })
  await ui.press({ key: 'toggle:https://gl.test|g/p!7' })
  expect(calls.submitted.length).toBe(1)
  expect(calls.submitted[0]).toMatch(/AssertionError: boom/)
  expect(calls.logged.join('\n')).toMatch(/1 failed job on g\/p!7/)
  await ui.unmount()
})

test('the agent adds an MR with the tool', { options }, async ($, on) => {
  const calls = { submitted: [] as string[], stored: {} as Record<string, unknown>, registered: [] as string[], logged: [] as string[] }
  engine(on, calls)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const r = await $.tool.call({ tool: 'mcp__gitlab-autofix__gitlab_autofix_watch', mr: `${BASE}/g/p/-/merge_requests/7`, note: 'needs NSTD MR !12' } as never)
  expect(JSON.stringify(r)).toMatch(/needs NSTD MR !12/)
})
