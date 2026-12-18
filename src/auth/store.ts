import type { Host } from '../host.ts'

/** Secret storage for OAuth tokens: OS credential store where available, else a private file (R6.2). */
export interface SecretStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  describe(): string
}

const SERVICE = 'claude-gitlab-autofix'

/** File store; the file is created 0600 (POSIX) or ACL-restricted to the user (Windows). */
export function fileStore(host: Host, path?: string): SecretStore {
  const resolve = async (): Promise<string> => {
    if (path) return path
    const home = await host.homeDir()
    const sep = host.platform() === 'win32' ? '\\' : '/'
    return `${home}${sep}.config${sep}${SERVICE}${sep}secrets.json`
  }
  const load = async (): Promise<Record<string, string>> => {
    const raw = await host.readFile(await resolve())
    if (!raw) return {}
    try {
      return JSON.parse(raw)
    } catch {
      return {}
    }
  }
  return {
    async get(key) {
      return (await load())[key] ?? null
    },
    async set(key, value) {
      const p = await resolve()
      const all = await load()
      all[key] = value
      await host.writeFile(p, JSON.stringify(all))
      if (host.platform() === 'win32') {
        await host.run(['icacls', p, '/inheritance:r', '/grant:r', '%USERNAME%:F']).catch(() => undefined)
      } else {
        await host.run(['chmod', '600', p]).catch(() => undefined)
      }
    },
    describe: () => 'private file (mode 0600)',
  }
}

/** Tries the OS store (macOS Keychain, libsecret) and falls back to the file store. */
export function osStore(host: Host, fallback: SecretStore): SecretStore {
  const plat = host.platform()
  const usable = async (): Promise<boolean> => {
    try {
      if (plat === 'darwin') return (await host.run(['security', 'help'], { timeoutMs: 5000 }).catch(() => ({ exitCode: 1 }))).exitCode !== 127
      if (plat === 'linux') return (await host.run(['secret-tool', '--version'], { timeoutMs: 5000 })).exitCode === 0
    } catch {
      /* not installed */
    }
    return false
  }
  return {
    async get(key) {
      try {
        if (plat === 'darwin' && (await usable())) {
          const r = await host.run(['security', 'find-generic-password', '-s', SERVICE, '-a', key, '-w'], { timeoutMs: 10000 })
          if (r.exitCode === 0) return r.stdout.trim()
        } else if (plat === 'linux' && (await usable())) {
          const r = await host.run(['secret-tool', 'lookup', 'service', SERVICE, 'account', key], { timeoutMs: 10000 })
          if (r.exitCode === 0 && r.stdout) return r.stdout
        }
      } catch {
        /* fall through */
      }
      return fallback.get(key)
    },
    async set(key, value) {
      try {
        if (plat === 'darwin' && (await usable())) {
          // `security -i` reads commands from stdin so the secret never appears in argv.
          const cmd = `add-generic-password -U -s ${SERVICE} -a "${key.replace(/"/g, '')}" -w "${value.replace(/(["\\])/g, '\\$1')}"\n`
          const r = await host.run(['security', '-i'], { stdin: cmd, timeoutMs: 10000 })
          if (r.exitCode === 0) return
        } else if (plat === 'linux' && (await usable())) {
          const r = await host.run(['secret-tool', 'store', '--label', SERVICE, 'service', SERVICE, 'account', key], { stdin: value, timeoutMs: 10000 })
          if (r.exitCode === 0) return
        }
      } catch {
        /* fall through */
      }
      await fallback.set(key, value)
    },
    describe: () => 'OS credential store when available, else a private file',
  }
}

/** In-memory store for tests. */
export function memoryStore(): SecretStore & { data: Record<string, string> } {
  const data: Record<string, string> = {}
  return {
    data,
    async get(k) {
      return data[k] ?? null
    },
    async set(k, v) {
      data[k] = v
    },
    describe: () => 'memory',
  }
}
