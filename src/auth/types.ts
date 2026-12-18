import type { HostConfig } from '../types.ts'

export type AuthSource = 'token' | 'glab' | 'oauth'

export interface Credential {
  source: AuthSource
  /** Header to send. Never logged. */
  headers: Record<string, string>
}

export interface AuthProvider {
  name: AuthSource
  /** null when this provider has nothing for the host; throws only on real errors. */
  get(host: HostConfig): Promise<Credential | null>
}

export class AuthError extends Error {
  hint: string
  constructor(message: string, hint: string) {
    super(message)
    this.name = 'AuthError'
    this.hint = hint
  }
}
