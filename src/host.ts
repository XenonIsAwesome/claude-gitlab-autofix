// The slice of the engine's `$` that src/ needs. hooks/register.tsx builds this
// from the real `$`; tests build it from fakes.

export interface HttpRequest {
  method: string
  url: string
  headers: Record<string, string>
  body?: string
  /** Per-host TLS options (R6.4). */
  caFile?: string
  insecureSkipVerify?: boolean
  timeoutMs?: number
}

export interface HttpResult {
  status: number
  /** Lower-cased header names. */
  headers: Record<string, string>
  text: string
}

export type Transport = (req: HttpRequest) => Promise<HttpResult>

export interface ProcResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface Host {
  http: Transport
  run: (argv: string[], opts?: { cwd?: string; stdin?: string; timeoutMs?: number; env?: Record<string, string> }) => Promise<ProcResult>
  env: (name: string) => Promise<string | undefined>
  now: () => number
  platform: () => 'linux' | 'darwin' | 'win32'
  readFile: (path: string) => Promise<string | undefined>
  writeFile: (path: string, data: string) => Promise<void>
  homeDir: () => Promise<string>
}
