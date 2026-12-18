// Repo rules that a type-checker cannot see (run by CI):
//  - src/ and hooks/ import only relative files (and 'claude-code'): no runtime dependencies.
//  - the only code that touches the network is src/transport.ts (via the engine) and the host seam:
//    no fetch(), XMLHttpRequest, WebSocket, node:http(s)/net anywhere in src/ or hooks/ (R: no calls except to configured GitLab hosts).
//  - nothing logs: no console.* in src/ or hooks/ (secrets never reach logs).
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const walk = d => readdirSync(d).flatMap(n => {
  const p = path.join(d, n)
  return statSync(p).isDirectory() ? walk(p) : [p]
})
const files = [...walk(path.join(root, 'src')), ...walk(path.join(root, 'hooks')).filter(f => /register\.tsx$/.test(f))]
let bad = 0
const fail = (f, msg) => {
  console.error(`${path.relative(root, f)}: ${msg}`)
  bad++
}
for (const f of files) {
  const s = readFileSync(f, 'utf8')
  for (const m of s.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
    const spec = m[1]
    if (!spec.startsWith('.') && spec !== 'claude-code') fail(f, `non-relative import "${spec}"`)
  }
  if (/\bconsole\./.test(s)) fail(f, 'console.* is not allowed')
  if (/\b(?:XMLHttpRequest|WebSocket|EventSource)\b/.test(s)) fail(f, 'direct network API')
  if (/(?<![.\w$])fetch\(/.test(s)) fail(f, 'bare fetch(): all HTTP goes through the Transport')
  if (/node:(?:https?|net|tls|dgram|dns)/.test(s)) fail(f, 'node network module')
}
if (bad) process.exit(1)
console.log(`lint ok (${files.length} files)`)
