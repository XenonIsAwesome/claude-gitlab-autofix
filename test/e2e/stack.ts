// Starts a fake GitLab with one MR, a fake model API and a control port; writes ports.json and runs until killed.
//   node --experimental-strip-types test/e2e/stack.ts <outdir>
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { MockGitLab } from '../helpers/mock-gitlab.ts'
import { startMockModel } from './mock-model.ts'

const out = process.argv[2]
if (!out) throw new Error('usage: stack.ts <outdir>')
fs.mkdirSync(out, { recursive: true })

const gl = await new MockGitLab({ token: 'e2e-token' }).start()
const mr = gl.createMr('g/p', 'feat', { title: 'Rename foo to bar' })
gl.addDiscussion(mr, 'please rename foo to bar in a.ts', { file: 'a.ts', line: 3 })
gl.addPipeline(mr, 'success', [])
const model = await startMockModel(path.join(out, 'model-requests.jsonl'))

const control = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    const j = body ? JSON.parse(body) : {}
    if (req.url === '/comment') gl.addDiscussion(mr, j.body ?? 'new comment', { file: 'a.ts', line: 9 })
    else if (req.url === '/pipeline-fail') gl.addPipeline(mr, 'failed', [{ name: 'unit', trace: j.trace ?? 'AssertionError: e2e failure line' }])
    else if (req.url === '/requests') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(gl.requests.map(r => `${r.method} ${r.path}`)))
    }
    res.writeHead(200).end('ok')
  })
})
await new Promise<void>(r => control.listen(0, '127.0.0.1', r))
fs.writeFileSync(path.join(out, 'ports.json'), JSON.stringify({ gitlab: gl.url, model: model.port, control: (control.address() as { port: number }).port }))
process.on('SIGTERM', () => process.exit(0))
setInterval(() => undefined, 1 << 30)
