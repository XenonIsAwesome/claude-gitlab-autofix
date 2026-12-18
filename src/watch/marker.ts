// Loop guard, part 1 (R5.1): every comment the mod posts carries a hidden marker
// plus a visible line; notes with the marker are never events.

export const MARKER = '<!-- claude-gitlab-autofix -->'
export const VISIBLE_LINE = 'Posted by Claude Code'

export function withMarker(body: string): string {
  if (body.includes(MARKER)) return body
  return `${body.trimEnd()}\n\n${MARKER}\n_${VISIBLE_LINE}_`
}

export function hasMarker(body: string): boolean {
  return body.includes(MARKER)
}

/** Trailer the agent puts in commits it pushes for autofix (reset detection, R5.2). */
export const COMMIT_TRAILER = 'Claude-Autofix: yes'

export function isAgentCommitMessage(message: string): boolean {
  return /^Claude-Autofix:\s*yes\s*$/im.test(message)
}
