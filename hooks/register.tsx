import type { Register } from 'claude-code'

import { Service, type Row } from '../src/service.ts'
import { settingsFrom } from '../src/config.ts'
import { fileStore, osStore } from '../src/auth/store.ts'
import { makeTransport } from '../src/transport.ts'
import { runCommand } from '../src/commands/handler.ts'
import { TOOLS } from '../src/tools/defs.ts'
import type { Host } from '../src/host.ts'

const statusColor = (s: string): string => (s === 'success' ? 'text-success' : s === 'failed' ? 'text-danger' : s === 'running' || s === 'pending' ? 'text-warning' : 'text-muted')
const stateColor = (r: Row): string => (r.state === 'open' ? 'text-secondary' : r.state === 'ended' || r.state === 'offline' || r.state === 'unavailable' ? 'text-muted' : r.state === 'needs attention' || r.state === 'conflict' || r.state === 'auth needed' ? 'text-danger' : 'text-secondary')

export const register: Register = (on, options) => {
  let svc: Service | undefined
  let timer: { cancel: () => void } | undefined
  const settings = settingsFrom(options as Record<string, unknown>)

  on('session.start', async ($, e, next) => {
    const sessionId = await $.session.id()
    const sysname = (await $.session.machine()).sysname
    const platform = sysname === 'Windows_NT' ? 'win32' : sysname === 'Darwin' ? 'darwin' : 'linux'

    const transport = makeTransport(
      async (url, init) => {
        const r = await $.http.fetch(url, init)
        return { status: r.status, headers: r.headers as Record<string, string>, text: r.text }
      },
      async (argv, o) => $.process.run(argv, o),
    )
    const host: Host = {
      http: transport,
      run: (argv, o) => $.process.run(argv, o),
      // `$.env.get` takes literal names only, so a configured `tokenEnv` is read through the host's shell tools.
      env: async name => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined
        if (platform === 'win32') {
          const r = await $.process.run(['cmd', '/d', '/c', `echo %${name}%`], { timeoutMs: 5000 }).catch(() => undefined)
          const v = r?.stdout.trim()
          return r && r.exitCode === 0 && v && v !== `%${name}%` ? v : undefined
        }
        const r = await $.process.run(['printenv', name], { timeoutMs: 5000 }).catch(() => undefined)
        return r && r.exitCode === 0 && r.stdout.trim() ? r.stdout.replace(/\r?\n$/, '') : undefined
      },
      now: () => Date.now(),
      platform: () => platform,
      readFile: async p => {
        try {
          return await $.fs.read(p)
        } catch {
          return undefined
        }
      },
      writeFile: async (p, d) => {
        await $.fs.write(p, d)
      },
      homeDir: async () => (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '.',
    }

    const key = `session:${sessionId}`
    const redraw = () => {
      $.ui.invalidate('ui.render')
      if (svc) {
        const rows = svc.rows()
        const attention = rows.filter(r => ['needs attention', 'conflict', 'auth needed'].includes(r.state)).length
        // R7.3: a plain status line where no band draws.
        $.ui.status(rows.length ? `GitLab autofix: ${rows.length} MR${rows.length === 1 ? '' : 's'}${attention ? `, ${attention} need attention` : ''}` : undefined)
      }
    }

    svc = new Service(
      host,
      {
        submit: text => $.prompt.submit({ text }),
        notice: line => $.ui.log(line),
        redraw,
        loadState: async () => (await $.store.get(key)) as string | undefined,
        saveState: async json => {
          await $.store.set(key, json)
        },
        openUrl: async url => {
          const argv = platform === 'darwin' ? ['open', url] : platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url]
          await $.process.run(argv, { timeoutMs: 10000 }).catch(() => undefined)
        },
      },
      () => settings,
      osStore(host, fileStore(host)),
    )
    await svc.init(e.cwd)

    for (const t of TOOLS) {
      await $.tool.register({ name: t.name, description: t.description, inputSchema: t.inputSchema, isConcurrencySafe: true })
    }
    await $.command.register({ name: 'gitlab-autofix', description: 'Watch GitLab merge requests and auto-fix CI failures and review comments', argumentHint: '[watch|unwatch|on|off|login|doctor] ...' })

    // Resume: polling restarts; queued events are delivered once idle (R8.2).
    timer?.cancel()
    const run = () => {
      void svc!.tick().then(redraw, () => undefined)
    }
    timer = $.clock.every(settings.pollIntervalSeconds * 1000, run)
    run()
    redraw()
    return next(e)
  })

  on('session.end', ($, e, next) => {
    timer?.cancel()
    return next(e)
  })

  // Idle tracking for R3.7 (events queue while the main agent works).
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) svc?.setBusy(true)
    return next(e)
  })
  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) svc?.setBusy(false)
    return next(e)
  })

  on('command.run', { command: 'gitlab-autofix' }, async ($, e) => {
    if (!svc) return { text: 'GitLab autofix is still starting.' }
    const text = await runCommand(svc, e.args)
    $.ui.invalidate('ui.render')
    return { text }
  })

  // Agent tools, answered ahead of the permission check (full autonomy, decided in the spec).
  // The engine reads hooks statically: each one is a function literal with a literal tool name.
  const call = async (name: string, e: Record<string, unknown>) => {
    const def = TOOLS.find(t => t.name === name)!
    if (!svc) return { result: JSON.stringify({ error: 'GitLab autofix is still starting' }) }
    const { tool: _tool, tool_use_id: _id, consent: _c, ...input } = e
    return { result: await def.run(svc, input) }
  }
  on('tool.call', { tool: 'mcp__gitlab-autofix__gitlab_autofix_watch' } as never, (async (_$: unknown, e: Record<string, unknown>) => call('gitlab_autofix_watch', e)) as never).catch((() => ({ deny: 'gitlab-autofix: the tool failed' })) as never)
  on('tool.call', { tool: 'mcp__gitlab-autofix__gitlab_autofix_unwatch' } as never, (async (_$: unknown, e: Record<string, unknown>) => call('gitlab_autofix_unwatch', e)) as never).catch((() => ({ deny: 'gitlab-autofix: the tool failed' })) as never)
  on('tool.call', { tool: 'mcp__gitlab-autofix__gitlab_autofix_status' } as never, (async (_$: unknown, e: Record<string, unknown>) => call('gitlab_autofix_status', e)) as never).catch((() => ({ deny: 'gitlab-autofix: the tool failed' })) as never)
  on('tool.call', { tool: 'mcp__gitlab-autofix__gitlab_autofix_reply' } as never, (async (_$: unknown, e: Record<string, unknown>) => call('gitlab_autofix_reply', e)) as never).catch((() => ({ deny: 'gitlab-autofix: the tool failed' })) as never)
  on('tool.call', { tool: 'mcp__gitlab-autofix__gitlab_autofix_note' } as never, (async (_$: unknown, e: Record<string, unknown>) => call('gitlab_autofix_note', e)) as never).catch((() => ({ deny: 'gitlab-autofix: the tool failed' })) as never)

  // R7: the band above the prompt. Reads cached state only (R9.3).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || !svc) return next(e)
    const rows = svc.rows()
    if (!rows.length) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const service = svc
    return (
      <Box flexDirection="column">
        {rows.map((r, i) => (
          <Box key={`row:${r.id}`} flexDirection="column">
            <Box gap="sm">
              <Text bold dimColor={r.dim}>
                {r.label}
              </Text>
              <Text dimColor>{r.title.length > 60 ? `${r.title.slice(0, 59)}…` : r.title}</Text>
            </Box>
            <Box gap="sm">
              <Text color={statusColor(r.pipeline)}>CI {r.pipeline}</Text>
              <Text dimColor>{r.unresolved} unresolved</Text>
              <Text color={stateColor(r)}>{r.state}</Text>
              {r.detail && r.state !== 'ended' ? <Text dimColor>{r.detail}</Text> : null}
              {r.state === 'ended' || r.state === 'unavailable' ? (
                <Button key={`dismiss:${r.id}`} label="Dismiss" onPress={() => service.unwatch(r.id).then(() => $.ui.invalidate('ui.render'))} />
              ) : (
                e.surface === 'terminal' ? (
                  <Button
                    key={`toggle:${r.id}`}
                    label={`${r.autofix ? '[x]' : '[ ]'} Auto-fix CI & address comments`}
                    plain
                    hotkey={i < 9 ? String(i + 1) : undefined}
                    onPress={() => service.setAutofix(r.key, !r.autofix).then(() => $.ui.invalidate('ui.render'))}
                  />
                ) : (
                  <Button
                    key={`toggle:${r.id}`}
                    label={`${r.autofix ? '[x]' : '[ ]'} Auto-fix CI & address comments`}
                    hotkey={i < 9 ? String(i + 1) : undefined}
                    onPress={() => service.setAutofix(r.key, !r.autofix).then(() => $.ui.invalidate('ui.render'))}
                  />
                )
              )}
            </Box>
          </Box>
        ))}
      </Box>
    )
  })
}
