// Versions live in package.json, .claude-plugin/plugin.json and .claude-plugin/marketplace.json.
//   node scripts/release.mjs check [--bundle] [--tag vX.Y.Z]   fails if they disagree (and, with --bundle, if hooks/register.js is stale)
//   node scripts/release.mjs set X.Y.Z                         updates all three and rebuilds the bundle
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { bundle } from './build.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = {
  package: path.join(root, 'package.json'),
  plugin: path.join(root, '.claude-plugin/plugin.json'),
  marketplace: path.join(root, '.claude-plugin/marketplace.json'),
}
const read = f => JSON.parse(readFileSync(f, 'utf8'))
const versions = () => ({
  'package.json': read(files.package).version,
  'plugin.json': read(files.plugin).version,
  'marketplace.json': read(files.marketplace).plugins?.[0]?.version,
})

const [cmd, ...args] = process.argv.slice(2)
if (cmd === 'check') {
  const v = versions()
  const distinct = new Set(Object.values(v))
  if (distinct.size !== 1 || distinct.has(undefined)) {
    console.error('version mismatch:', v)
    process.exit(1)
  }
  const tag = args.includes('--tag') ? args[args.indexOf('--tag') + 1] : undefined
  if (tag && tag.replace(/^v/, '') !== [...distinct][0]) {
    console.error(`tag ${tag} does not match version ${[...distinct][0]}`)
    process.exit(1)
  }
  if (args.includes('--bundle')) {
    const dir = mkdtempSync(path.join(tmpdir(), 'gla-bundle-'))
    try {
      const fresh = readFileSync(await bundle(path.join(dir, 'register.js')), 'utf8')
      const committed = readFileSync(path.join(root, 'hooks/register.js'), 'utf8')
      if (fresh !== committed) {
        console.error('hooks/register.js does not match a fresh build; run `npm run build` and commit it')
        process.exit(1)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  console.log(`versions agree: ${[...distinct][0]}`)
} else if (cmd === 'set') {
  const v = args[0]
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(v ?? '')) {
    console.error('usage: release.mjs set X.Y.Z')
    process.exit(2)
  }
  for (const k of ['package', 'plugin']) {
    const j = read(files[k])
    j.version = v
    writeFileSync(files[k], JSON.stringify(j, null, 2) + '\n')
  }
  const m = read(files.marketplace)
  m.plugins[0].version = v
  writeFileSync(files.marketplace, JSON.stringify(m, null, 2) + '\n')
  await bundle()
  console.log(`version set to ${v}`)
} else {
  console.error('usage: release.mjs check [--bundle] [--tag vX.Y.Z] | set X.Y.Z')
  process.exit(2)
}
