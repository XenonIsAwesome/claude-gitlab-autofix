import type { HostConfig, MrKey } from '../types.ts'
import { normaliseHostUrl } from '../gitlab/client.ts'

export interface ParsedRemote {
  scheme: 'http' | 'https' | 'ssh'
  hostname: string
  port?: string
  /** Path segments without .git, no leading slash. */
  segments: string[]
}

/** Parses https://, http://, ssh:// and scp-style (git@host:group/project.git) remotes. */
export function parseRemote(raw: string): ParsedRemote | null {
  const s = raw.trim()
  if (!s) return null
  const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/.exec(s)
  if (scp && !/^[a-z]+:\/\//i.test(s) && !/^[a-zA-Z]:[\\/]/.test(s)) {
    return { scheme: 'ssh', hostname: scp[1]!.toLowerCase(), segments: splitPath(scp[2]!) }
  }
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return null
  }
  const scheme = u.protocol.replace(':', '')
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ssh') return null
  return {
    scheme: scheme as ParsedRemote['scheme'],
    hostname: u.hostname.toLowerCase(),
    port: u.port || undefined,
    segments: splitPath(decodeURIComponent(u.pathname)),
  }
}

function splitPath(p: string): string[] {
  return p
    .replace(/\.git$/, '')
    .split('/')
    .filter(Boolean)
}

export interface Candidate {
  host: string
  project: string
}

function hostBase(u: string): { hostname: string; segments: string[]; origin: string } | null {
  try {
    const url = new URL(normaliseHostUrl(u))
    return { hostname: url.hostname.toLowerCase(), segments: splitPath(url.pathname), origin: `${url.protocol}//${url.host}` }
  } catch {
    return null
  }
}

/**
 * Possible (host, project) readings of a git remote, best first. A configured
 * host (including one under a relative URL path) wins; otherwise the whole path
 * is the project, then shorter projects under longer path prefixes (subpath
 * hosted GitLab). Callers verify candidates against the API.
 */
export function candidatesFor(remote: ParsedRemote, hosts: HostConfig[]): Candidate[] {
  const out: Candidate[] = []
  const seen = new Set<string>()
  const push = (host: string, project: string) => {
    const k = `${host}|${project}`
    if (!seen.has(k) && project.split('/').length >= 2) {
      seen.add(k)
      out.push({ host, project })
    }
  }
  for (const h of hosts) {
    const b = hostBase(h.url)
    if (!b || b.hostname !== remote.hostname) continue
    // For http(s) remotes the port must agree when the host config names one; ssh ports are unrelated.
    if (remote.scheme !== 'ssh') {
      let cfgPort = ''
      try {
        cfgPort = new URL(normaliseHostUrl(h.url)).port
      } catch {
        /* ignore */
      }
      if ((remote.port ?? '') !== cfgPort) continue
    }
    const prefix = remote.scheme === 'ssh' ? [] : b.segments
    if (remote.scheme !== 'ssh' && prefix.length && !prefix.every((p, i) => remote.segments[i] === p)) continue
    push(normaliseHostUrl(h.url), remote.segments.slice(prefix.length).join('/'))
  }
  const origin =
    remote.scheme === 'http'
      ? `http://${remote.hostname}${remote.port ? ':' + remote.port : ''}`
      : `https://${remote.hostname}${remote.scheme === 'https' && remote.port ? ':' + remote.port : ''}`
  const maxPrefix = remote.scheme === 'ssh' ? 0 : Math.max(0, remote.segments.length - 2)
  for (let p = 0; p <= maxPrefix; p++) {
    const prefix = remote.segments.slice(0, p)
    push(normaliseHostUrl(`${origin}${prefix.length ? '/' + prefix.join('/') : ''}`), remote.segments.slice(p).join('/'))
  }
  return out
}

export interface MrRef {
  key: MrKey
}

/**
 * Parses `https://host/[prefix/]group/project/-/merge_requests/12` or
 * `group/project!12` (host from `defaultHost`).
 */
export function parseMrRef(input: string, defaultHost?: string, knownHosts: HostConfig[] = []): MrKey | null {
  const s = input.trim()
  const url = /^(https?:\/\/[^\s]+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/.exec(s)
  if (url) {
    const iid = Number(url[2])
    let u: URL
    try {
      u = new URL(url[1]!)
    } catch {
      return null
    }
    const segs = splitPath(decodeURIComponent(u.pathname))
    // Prefer a configured host (it may sit under a relative path).
    for (const h of knownHosts) {
      const b = hostBase(h.url)
      if (!b || b.hostname !== u.hostname.toLowerCase()) continue
      if (b.segments.every((p, i) => segs[i] === p) && segs.length - b.segments.length >= 2) {
        return { host: normaliseHostUrl(h.url), project: segs.slice(b.segments.length).join('/'), iid }
      }
    }
    if (segs.length < 2) return null
    return { host: `${u.protocol}//${u.host}`, project: segs.join('/'), iid }
  }
  const short = /^([\w.\-]+(?:\/[\w.\-]+)+)!(\d+)$/.exec(s)
  if (short && defaultHost) return { host: normaliseHostUrl(defaultHost), project: short[1]!, iid: Number(short[2]) }
  return null
}

export function mrWebUrl(k: MrKey): string {
  return `${k.host}/${k.project}/-/merge_requests/${k.iid}`
}

export function mrLabel(k: MrKey): string {
  return `${k.project}!${k.iid}`
}
