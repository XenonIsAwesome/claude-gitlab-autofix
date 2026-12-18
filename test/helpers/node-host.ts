import http from 'node:http'
import https from 'node:https'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Host, HttpRequest, HttpResult, ProcResult } from '../../src/host.ts'

export function nodeHttp(req: HttpRequest): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(req.url)
    const lib = u.protocol === 'https:' ? https : http
    const opts: https.RequestOptions = { method: req.method, headers: req.headers }
    if (u.protocol === 'https:') {
      if (req.caFile) opts.ca = fs.readFileSync(req.caFile)
      if (req.insecureSkipVerify) opts.rejectUnauthorized = false
    }
    const r = lib.request(u, opts, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '')
        resolve({ status: res.statusCode ?? 0, headers, text: Buffer.concat(chunks).toString('utf8') })
      })
    })
    r.on('error', reject)
    r.setTimeout(req.timeoutMs ?? 20000, () => r.destroy(new Error('timeout')))
    if (req.body) r.write(req.body)
    r.end()
  })
}

export function nodeRun(argv: string[], opts: { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(argv[0]!, argv.slice(1), { cwd: opts.cwd, env: { ...process.env, ...opts.env } })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', d => (stdout += d))
    p.stderr.on('data', d => (stderr += d))
    p.on('error', reject)
    p.on('close', code => resolve({ exitCode: code ?? 1, stdout, stderr }))
    const t = setTimeout(() => p.kill('SIGKILL'), opts.timeoutMs ?? 30000)
    p.on('close', () => clearTimeout(t))
    if (opts.stdin) p.stdin.write(opts.stdin)
    p.stdin.end()
  })
}

export function nodeHost(env: Record<string, string | undefined> = {}, clock?: { now: number }): Host {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gla-home-'))
  return {
    http: nodeHttp,
    run: nodeRun,
    env: async n => (n in env ? env[n] : process.env[n]),
    now: () => (clock ? clock.now : Date.now()),
    platform: () => process.platform as 'linux',
    readFile: async p => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined),
    writeFile: async (p, d) => {
      fs.mkdirSync(path.dirname(p), { recursive: true })
      fs.writeFileSync(p, d, { mode: 0o600 })
    },
    homeDir: async () => home,
  }
}
