import { emptyCursors, emptyView, keyId, type MrEvent, type MrKey, type WatchedMr } from '../types.ts'

interface Persisted {
  v: 1
  mrs: WatchedMr[]
  /** Events queued but not yet delivered (survive a restart). */
  pending: Record<string, MrEvent[]>
  /** Recently delivered event keys, per MR (R3.7 dedup). */
  delivered: Record<string, string[]>
}

export type Persist = (json: string) => Promise<void> | void

/** The watch list: holds any number of MRs across hosts and projects (R1.2). */
export class WatchState {
  private mrs = new Map<string, WatchedMr>()
  pending: Record<string, MrEvent[]> = {}
  delivered: Record<string, string[]> = {}
  private persist: Persist
  /** Hidden-by-user rows (dismissed ended MRs are removed instead). */
  constructor(persist: Persist) {
    this.persist = persist
  }

  static load(json: string | undefined | null, persist: Persist): WatchState {
    const s = new WatchState(persist)
    if (!json) return s
    try {
      const p = JSON.parse(json) as Persisted
      if (p.v === 1) {
        for (const m of p.mrs) s.mrs.set(keyId(m.key), m)
        s.pending = p.pending ?? {}
        s.delivered = p.delivered ?? {}
      }
    } catch {
      /* corrupt state: start empty */
    }
    return s
  }

  serialise(): string {
    const p: Persisted = { v: 1, mrs: [...this.mrs.values()], pending: this.pending, delivered: this.delivered }
    return JSON.stringify(p)
  }

  async save(): Promise<void> {
    await this.persist(this.serialise())
  }

  list(): WatchedMr[] {
    return [...this.mrs.values()]
  }

  get(k: MrKey | string): WatchedMr | undefined {
    return this.mrs.get(typeof k === 'string' ? k : keyId(k))
  }

  has(k: MrKey): boolean {
    return this.mrs.has(keyId(k))
  }

  /** Adds (or updates the note/autofix of) an MR; never replaces another one. */
  async add(key: MrKey, opts: { autofix: boolean; note?: string; title?: string; webUrl?: string; sourceBranch?: string }): Promise<WatchedMr> {
    const id = keyId(key)
    const existing = this.mrs.get(id)
    if (existing) {
      if (opts.note !== undefined) existing.note = opts.note
      if (opts.autofix && !existing.autofix) this.enable(existing)
      await this.save()
      return existing
    }
    const mr: WatchedMr = {
      key,
      note: opts.note,
      autofix: opts.autofix,
      title: opts.title,
      webUrl: opts.webUrl,
      sourceBranch: opts.sourceBranch,
      state: 'open',
      ended: false,
      cursors: emptyCursors(),
      attempts: {},
      view: emptyView(),
    }
    this.mrs.set(id, mr)
    await this.save()
    return mr
  }

  private enable(m: WatchedMr): void {
    m.autofix = true
    // Fresh cursors: the next poll delivers outstanding failures/threads (R7.2).
    m.cursors = emptyCursors()
    m.exhausted = undefined
  }

  async setAutofix(k: MrKey | string, on: boolean): Promise<WatchedMr | undefined> {
    const m = this.get(k)
    if (!m) return undefined
    if (on && !m.autofix) this.enable(m)
    else if (!on) m.autofix = false
    await this.save()
    return m
  }

  async remove(k: MrKey | string): Promise<boolean> {
    const id = typeof k === 'string' ? k : keyId(k)
    const had = this.mrs.delete(id)
    delete this.pending[id]
    delete this.delivered[id]
    await this.save()
    return had
  }

  async update(m: WatchedMr): Promise<void> {
    this.mrs.set(keyId(m.key), m)
    await this.save()
  }

  /** MR refs by `group/project!iid` or `!iid`/`iid` shorthand; returns undefined when ambiguous or absent. */
  find(ref: string): WatchedMr | undefined {
    const r = ref.trim()
    const all = this.list()
    const exact = all.filter(m => keyId(m.key) === r || `${m.key.project}!${m.key.iid}` === r || m.webUrl === r)
    if (exact.length === 1) return exact[0]
    const m = /^!?(\d+)$/.exec(r)
    if (m) {
      const hit = all.filter(x => x.key.iid === Number(m[1]))
      if (hit.length === 1) return hit[0]
    }
    const tail = /^(?:.*\/)?([^/!]+)!(\d+)$/.exec(r)
    if (tail) {
      const hit = all.filter(x => x.key.project.endsWith(`/${tail[1]}`) && x.key.iid === Number(tail[2]))
      if (hit.length === 1) return hit[0]
    }
    return undefined
  }
}
