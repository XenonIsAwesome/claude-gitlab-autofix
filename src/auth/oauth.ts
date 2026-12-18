import type { Host, Transport } from '../host.ts'
import type { HostConfig } from '../types.ts'
import type { AuthProvider, Credential } from './types.ts'
import { AuthError } from './types.ts'
import type { SecretStore } from './store.ts'

export interface OAuthTokens {
  access_token: string
  refresh_token?: string
  /** epoch ms when the access token expires */
  expires_at?: number
}

// ---- PKCE helpers (RFC 7636) ----

export function base64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function randomVerifier(): string {
  const b = new Uint8Array(48)
  crypto.getRandomValues(b)
  return base64url(b)
}

export async function challengeFor(verifier: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier) as BufferSource)
  return base64url(new Uint8Array(d))
}

export function authorizeUrl(host: HostConfig, redirectUri: string, challenge: string, state: string): string {
  const q = new URLSearchParams({
    client_id: host.oauthClientId ?? '',
    redirect_uri: redirectUri,
    response_type: 'code',
    state,
    scope: 'api',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  return `${host.url.replace(/\/+$/, '')}/oauth/authorize?${q}`
}

async function tokenRequest(http: Transport, host: HostConfig, params: Record<string, string>): Promise<OAuthTokens> {
  const body = new URLSearchParams({ client_id: host.oauthClientId ?? '', ...params }).toString()
  const res = await http({
    method: 'POST',
    url: `${host.url.replace(/\/+$/, '')}/oauth/token`,
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    caFile: host.caFile,
    insecureSkipVerify: host.insecureSkipVerify,
  })
  if (res.status < 200 || res.status >= 300) {
    throw new AuthError(`OAuth token request failed (HTTP ${res.status})`, `run /gitlab-autofix login ${host.url}`)
  }
  const j = JSON.parse(res.text) as { access_token: string; refresh_token?: string; expires_in?: number; created_at?: number }
  const created = (j.created_at ?? Math.floor(Date.now() / 1000)) * 1000
  return {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    expires_at: j.expires_in ? created + j.expires_in * 1000 : undefined,
  }
}

export function exchangeCode(http: Transport, host: HostConfig, code: string, verifier: string, redirectUri: string): Promise<OAuthTokens> {
  return tokenRequest(http, host, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri })
}

export function refresh(http: Transport, host: HostConfig, refreshToken: string): Promise<OAuthTokens> {
  return tokenRequest(http, host, { grant_type: 'refresh_token', refresh_token: refreshToken })
}

const storeKey = (h: HostConfig): string => `oauth:${h.url.replace(/\/+$/, '')}`

export async function saveTokens(store: SecretStore, h: HostConfig, t: OAuthTokens): Promise<void> {
  await store.set(storeKey(h), JSON.stringify(t))
}

/** Stored OAuth token, refreshed automatically a minute before expiry (R6.2). */
export function oauthProvider(host: Host, store: SecretStore): AuthProvider {
  return {
    name: 'oauth',
    async get(h: HostConfig): Promise<Credential | null> {
      const raw = await store.get(storeKey(h))
      if (!raw) return null
      let t = JSON.parse(raw) as OAuthTokens
      if (t.expires_at && t.expires_at - 60_000 < host.now()) {
        if (!t.refresh_token || !h.oauthClientId) return null
        t = await refresh(host.http, h, t.refresh_token)
        await saveTokens(store, h, t)
      }
      return { source: 'oauth', headers: { authorization: `Bearer ${t.access_token}` } }
    },
  }
}
