import type { Host } from '../host.ts'
import type { HostConfig } from '../types.ts'
import type { SecretStore } from './store.ts'
import { AuthError, type AuthProvider, type Credential } from './types.ts'
import { tokenProvider } from './token.ts'
import { glabProvider } from './glab.ts'
import { oauthProvider } from './oauth.ts'

export function providers(host: Host, store: SecretStore): Record<'token' | 'glab' | 'oauth', AuthProvider> {
  return { token: tokenProvider(host), glab: glabProvider(host), oauth: oauthProvider(host, store) }
}

/**
 * Per-host credential resolution (R6.1): explicit token, then the glab CLI
 * login, then a stored OAuth token. A fixed `auth` method restricts the search.
 */
export async function resolveCredential(h: HostConfig, host: Host, store: SecretStore): Promise<Credential> {
  const p = providers(host, store)
  const order: ('token' | 'glab' | 'oauth')[] = h.auth === 'auto' ? ['token', 'glab', 'oauth'] : [h.auth]
  for (const name of order) {
    const c = await p[name].get(h)
    if (c) return c
  }
  const hint =
    h.auth === 'token'
      ? `set the environment variable named by tokenEnv for ${h.url}`
      : h.auth === 'oauth'
        ? `run /gitlab-autofix login ${h.url}`
        : `run: glab auth login --hostname ${new URL(h.url).host}, or set tokenEnv, or /gitlab-autofix login ${h.url}`
  throw new AuthError(`no credentials for ${h.url}`, hint)
}
