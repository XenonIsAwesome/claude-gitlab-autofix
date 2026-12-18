import type { AuthMethod, HostConfig, Settings } from './types.ts'
import { normaliseHostUrl } from './gitlab/client.ts'

export const DEFAULTS: Settings = {
  hosts: [],
  pollIntervalSeconds: 30,
  maxFixAttempts: 3,
  logTailLines: 200,
  pathMap: {},
}

const AUTHS = new Set<AuthMethod>(['auto', 'token', 'glab', 'oauth'])

/** `https://gitlab.example.com auth=oauth client=ID ca=/x.pem token_env=VAR insecure=true` */
export function parseHostSpec(spec: string): HostConfig | null {
  const parts = spec.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return null
  const first = parts.shift()!
  if (!/^https?:\/\//i.test(first)) return null
  const h: HostConfig = { url: normaliseHostUrl(first), auth: 'auto', insecureSkipVerify: false }
  for (const p of parts) {
    const i = p.indexOf('=')
    if (i < 0) continue
    const k = p.slice(0, i).toLowerCase()
    const v = p.slice(i + 1)
    if (k === 'auth' && AUTHS.has(v as AuthMethod)) h.auth = v as AuthMethod
    else if (k === 'client' || k === 'oauthclientid') h.oauthClientId = v
    else if (k === 'ca' || k === 'cafile') h.caFile = v
    else if (k === 'token_env' || k === 'tokenenv') h.tokenEnv = v
    else if (k === 'port' || k === 'oauthport') h.oauthPort = Number(v) || undefined
    else if (k === 'insecure' || k === 'insecureskipverify') h.insecureSkipVerify = v === 'true' || v === '1'
  }
  return h
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : [])
const asNum = (v: unknown, d: number, min: number): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n >= min ? n : d
}

/** Merges plugin `userConfig` values over the defaults (R8.1). */
export function settingsFrom(options: Record<string, unknown> | undefined): Settings {
  const o = options ?? {}
  const hosts = asList(o.hosts).map(parseHostSpec).filter((h): h is HostConfig => !!h)
  const pathMap: Record<string, string> = {}
  for (const e of asList(o.pathMap)) {
    const i = e.indexOf('=')
    if (i > 0) pathMap[e.slice(0, i).trim()] = e.slice(i + 1).trim()
  }
  return {
    hosts,
    pollIntervalSeconds: asNum(o.pollIntervalSeconds, DEFAULTS.pollIntervalSeconds, 10),
    maxFixAttempts: Math.floor(asNum(o.maxFixAttempts, DEFAULTS.maxFixAttempts, 1)),
    logTailLines: Math.floor(asNum(o.logTailLines, DEFAULTS.logTailLines, 10)),
    pathMap,
  }
}

/** The configured host for a URL, else an auto-detected default one (R8.1). */
export function hostFor(settings: Settings, url: string): HostConfig {
  const u = normaliseHostUrl(url)
  return settings.hosts.find(h => normaliseHostUrl(h.url) === u) ?? { url: u, auth: 'auto', insecureSkipVerify: false }
}
