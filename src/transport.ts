import type { HttpRequest, HttpResult, Transport, ProcResult } from './host.ts'

export interface FetchLike {
  (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; redirect?: 'follow' | 'manual' }): Promise<{ status: number; headers: Record<string, string>; text: string }>
}

export type RunLike = (argv: string[], opts?: { stdin?: string; timeoutMs?: number }) => Promise<ProcResult>

const lower = (h: Record<string, string>): Record<string, string> => {
  const o: Record<string, string> = {}
  for (const [k, v] of Object.entries(h)) o[k.toLowerCase()] = v
  return o
}

const q = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`

/**
 * Builds the transport. The engine's `$.http.fetch` has no per-host TLS options,
 * so a host with `caFile` or `insecureSkipVerify` goes through `curl` instead
 * (R6.4); everything else uses `$.http.fetch`, which honours NODE_EXTRA_CA_CERTS.
 * curl reads its request (URL, headers, body, hence the token) from stdin, so
 * secrets never appear in a process listing (R6.3).
 */
export function makeTransport(fetchFn: FetchLike, run: RunLike, curl = 'curl'): Transport {
  return async (req: HttpRequest): Promise<HttpResult> => {
    if (!req.caFile && !req.insecureSkipVerify) {
      const r = await fetchFn(req.url, { method: req.method, headers: req.headers, body: req.body, timeoutMs: req.timeoutMs, redirect: 'manual' })
      return { status: r.status, headers: lower(r.headers), text: r.text }
    }
    const cfg: string[] = [`url = ${q(req.url)}`, `request = ${q(req.method)}`]
    for (const [k, v] of Object.entries(req.headers)) cfg.push(`header = ${q(`${k}: ${v}`)}`)
    if (req.body !== undefined) cfg.push(`data-raw = ${q(req.body)}`)
    const argv = [curl, '-sS', '-i', '--max-time', String(Math.ceil((req.timeoutMs ?? 30000) / 1000)), '--config', '-']
    if (req.caFile) argv.push('--cacert', req.caFile)
    if (req.insecureSkipVerify) argv.push('-k')
    const r = await run(argv, { stdin: cfg.join('\n') + '\n', timeoutMs: (req.timeoutMs ?? 30000) + 5000 })
    if (r.exitCode !== 0) throw new Error(`curl failed (exit ${r.exitCode}): ${r.stderr.trim().split('\n').pop() ?? ''}`)
    return parseCurlResponse(r.stdout)
  }
}

export function parseCurlResponse(out: string): HttpResult {
  let rest = out
  for (;;) {
    const m = /^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n/.exec(rest)
    if (!m) throw new Error('unparseable HTTP response from curl')
    const end = rest.search(/\r?\n\r?\n/)
    const head = end >= 0 ? rest.slice(0, end) : rest
    const sepLen = end >= 0 ? (rest.slice(end).startsWith('\r\n\r\n') ? 4 : 2) : 0
    const body = end >= 0 ? rest.slice(end + sepLen) : ''
    const status = Number(m[1])
    // skip interim responses (100 Continue, proxy CONNECT 200 with no headers handled by -i)
    if ((status === 100 || status === 102) && /^HTTP\//.test(body)) {
      rest = body
      continue
    }
    const headers: Record<string, string> = {}
    for (const line of head.split(/\r?\n/).slice(1)) {
      const i = line.indexOf(':')
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
    }
    return { status, headers, text: body }
  }
}
