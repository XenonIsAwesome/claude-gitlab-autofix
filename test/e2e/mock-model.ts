// A tiny Anthropic Messages API double: every request is answered with one short text turn and logged.
import http from 'node:http'
import fs from 'node:fs'

export function startMockModel(logFile: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      const url = req.url ?? ''
      if (req.method === 'POST' && url.startsWith('/v1/messages/count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ input_tokens: 10 }))
      }
      if (req.method === 'POST' && url.startsWith('/v1/messages')) {
        fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), body: safe(body) }) + '\n')
        let stream = false
        let model = 'claude-sonnet-4-5'
        try {
          const j = JSON.parse(body)
          stream = !!j.stream
          model = j.model ?? model
        } catch {
          /* ignore */
        }
        const text = 'Acknowledged: looking at the GitLab event now.'
        const msg = { id: 'msg_mock', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 8 } }
        if (!stream) {
          res.writeHead(200, { 'content-type': 'application/json' })
          return res.end(JSON.stringify(msg))
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const ev = (name: string, data: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
        ev('message_start', { type: 'message_start', message: { ...msg, content: [], stop_reason: null } })
        ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
        ev('content_block_stop', { type: 'content_block_stop', index: 0 })
        ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } })
        ev('message_stop', { type: 'message_stop' })
        return res.end()
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'mock' } }))
    })
  })
  return new Promise(resolve =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as { port: number }).port,
        close: () => new Promise<void>(r => (server.closeAllConnections?.(), server.close(() => r()))),
      }),
    ),
  )
}

const safe = (s: string): unknown => {
  try {
    return JSON.parse(s)
  } catch {
    return s
  }
}
