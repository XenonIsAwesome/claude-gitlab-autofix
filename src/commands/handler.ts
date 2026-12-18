import type { Service } from '../service.ts'

export const HELP = `GitLab autofix commands:
  /gitlab-autofix                          show the watch list
  /gitlab-autofix watch <MR URL|group/project!IID> [note]   watch an MR with autofix on
  /gitlab-autofix unwatch <MR>             stop watching (also dismisses an ended MR)
  /gitlab-autofix on <MR> | off <MR>       toggle autofix for one MR
  /gitlab-autofix login <host URL>         sign in with OAuth (PKCE)
  /gitlab-autofix doctor                   check hosts, TLS, auth, scopes, GitLab version, glab
An <MR> is a URL, group/project!IID, or just the IID when unambiguous.`

/** `/gitlab-autofix ...` (R1.4). Returns the text to print. */
export async function runCommand(svc: Service, args: string): Promise<string> {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const sub = (words.shift() ?? '').toLowerCase()
  const rest = words.join(' ')
  switch (sub) {
    case '':
    case 'status':
    case 'list':
      return svc.statusText()
    case 'help':
      return HELP
    case 'watch': {
      const ref = words.shift()
      if (!ref) return 'Usage: /gitlab-autofix watch <MR URL or group/project!IID> [note]'
      const r = await svc.watch(ref, { autofix: true, note: words.join(' ') || undefined })
      return r.ok ? `Watching ${r.mr.webUrl ?? ref} with autofix on.\n${svc.statusText()}` : r.error
    }
    case 'unwatch':
    case 'remove':
    case 'dismiss':
      if (!rest) return 'Usage: /gitlab-autofix unwatch <MR>'
      return (await svc.unwatch(rest)) ? `Stopped watching ${rest}.` : `No unambiguous watched MR matches "${rest}".\n${svc.statusText()}`
    case 'on':
    case 'off': {
      if (!rest) return `Usage: /gitlab-autofix ${sub} <MR>`
      const m = await svc.setAutofix(rest, sub === 'on')
      return m ? `Autofix ${sub} for ${m.key.project}!${m.key.iid}.` : `No unambiguous watched MR matches "${rest}".\n${svc.statusText()}`
    }
    case 'login':
      return svc.login(words[0] ?? '', words.slice(1).join(' ') || undefined)
    case 'doctor':
      return svc.doctor()
    default:
      return `Unknown subcommand "${sub}".\n${HELP}`
  }
}
