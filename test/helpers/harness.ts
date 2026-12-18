import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Service } from '../../src/service.ts'
import { memoryStore } from '../../src/auth/store.ts'
import { settingsFrom } from '../../src/config.ts'
import type { Host } from '../../src/host.ts'
import { nodeHost } from './node-host.ts'

export interface Harness {
  svc: Service
  sent: string[]
  notices: string[]
  clock: { now: number }
  persisted: { json?: string }
  host: Host
  setBusy(b: boolean): void
}

export async function makeHarness(opts: {
  hostSpec: string
  env?: Record<string, string>
  cwd?: string
  persisted?: { json?: string }
  hostOverride?: Partial<Host>
  settings?: Record<string, unknown>
  clock?: { now: number }
}): Promise<Harness> {
  const clock = opts.clock ?? { now: Date.now() }
  const persisted = opts.persisted ?? {}
  const sent: string[] = []
  const notices: string[] = []
  const host: Host = { ...nodeHost(opts.env ?? {}, clock), ...opts.hostOverride }
  const settings = settingsFrom({ hosts: [opts.hostSpec], pollIntervalSeconds: 10, ...(opts.settings ?? {}) })
  const svc = new Service(
    host,
    {
      submit: async t => void sent.push(t),
      notice: l => void notices.push(l),
      redraw: () => undefined,
      loadState: async () => persisted.json,
      saveState: async j => void (persisted.json = j),
    },
    () => settings,
    memoryStore(),
  )
  await svc.init(opts.cwd ?? process.cwd())
  return { svc, sent, notices, clock, persisted, host, setBusy: b => svc.setBusy(b) }
}

export function gitRepo(branch: string, remote: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gla-repo-'))
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' })
  g('init', '-q', '-b', branch)
  g('remote', 'add', 'origin', remote)
  return dir
}
