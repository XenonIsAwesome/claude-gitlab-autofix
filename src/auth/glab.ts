import type { Host } from '../host.ts'
import type { HostConfig } from '../types.ts'
import type { AuthProvider, Credential } from './types.ts'

export function hostnameOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** Reads the token the `glab` CLI holds for the host. Absent glab is not an error (R6.1). */
export function glabProvider(host: Host): AuthProvider {
  return {
    name: 'glab',
    async get(h: HostConfig): Promise<Credential | null> {
      const hostname = hostnameOf(h.url)
      const attempts: string[][] = [
        ['glab', 'config', 'get', 'token', '--host', hostname],
        ['glab', 'auth', 'status', '--hostname', hostname, '--show-token'],
      ]
      for (const argv of attempts) {
        let res
        try {
          res = await host.run(argv, { timeoutMs: 10000 })
        } catch {
          return null // glab is not installed
        }
        if (res.exitCode !== 0) continue
        const token = extractToken(argv[1] === 'auth' ? res.stdout + '\n' + res.stderr : res.stdout)
        if (token) return { source: 'glab', headers: { 'private-token': token } }
      }
      return null
    },
  }
}

export function extractToken(out: string): string | null {
  const m = /Token(?: found)?:\s*(\S+)/i.exec(out)
  if (m && m[1] && !/^\*+$/.test(m[1])) return m[1]
  const line = out.trim().split(/\r?\n/)
  if (line.length === 1 && /^[\w.\-]{10,}$/.test(line[0]!.trim())) return line[0]!.trim()
  return null
}
