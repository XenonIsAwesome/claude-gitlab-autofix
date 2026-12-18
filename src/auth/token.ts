import type { Host } from '../host.ts'
import type { HostConfig } from '../types.ts'
import type { AuthProvider, Credential } from './types.ts'

/** Explicit token read from the environment variable named by `tokenEnv` at use time (R6.1, R8.1). */
export function tokenProvider(host: Host): AuthProvider {
  return {
    name: 'token',
    async get(h: HostConfig): Promise<Credential | null> {
      if (!h.tokenEnv) return null
      const v = (await host.env(h.tokenEnv))?.trim()
      if (!v) return null
      return { source: 'token', headers: { 'private-token': v } }
    },
  }
}
