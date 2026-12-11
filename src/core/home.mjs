// RBL_HOME resolution and directory layout (DESIGN 4.1). All state lives outside the repository.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const NAME = 'nuisance-bark-logger'
const LEGACY_NAME = 'ring-bark-logger'  // the project's first name; an existing installation keeps its folder

export function resolveHome(env = process.env, exists = fs.existsSync) {
  if (env.RBL_HOME) return path.resolve(env.RBL_HOME)
  const base = process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : (env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'))
  const home = path.join(base, NAME), legacy = path.join(base, LEGACY_NAME)
  return !exists(home) && exists(legacy) ? legacy : home
}

const DIRS = ['secrets', 'run', 'db', 'media', 'clips', 'excerpts', 'inbox', 'manifests', 'probes', 'reports', 'logs', 'backups']  // clips, probes: kept for the historical layout

export function layout(home = resolveHome(), mediaRoot = null) {
  const m = mediaRoot ? path.resolve(mediaRoot) : home
  return {
    home,
    config: path.join(home, 'config.json'),
    secretsDir: path.join(home, 'secrets'),
    lock: path.join(home, 'run', 'daemon.lock'),
    db: path.join(home, 'db', 'rbl.sqlite'),
    mediaRoot: m,
    media: path.join(m, 'media'),
    clips: path.join(m, 'clips'),
    excerpts: path.join(m, 'excerpts'),
    inbox: path.join(home, 'inbox'),
    manifests: path.join(home, 'manifests'),
    probes: path.join(home, 'probes'),
    reports: path.join(home, 'reports'),
    logs: path.join(home, 'logs'),
    backups: path.join(home, 'backups'),
  }
}

export function ensureLayout(l) {
  for (const d of DIRS) fs.mkdirSync(path.join(l.home, d), { recursive: true })
  fs.mkdirSync(l.media, { recursive: true })
  fs.mkdirSync(l.clips, { recursive: true })
  fs.mkdirSync(l.excerpts, { recursive: true })
  fs.chmodSync(l.secretsDir, 0o700)
  return l
}

// Path of a dated file below a root: <root>/YYYY/MM/DD/... in UTC.
export function datedDir(root, ms, ...parts) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return path.join(root, String(d.getUTCFullYear()), p(d.getUTCMonth() + 1), p(d.getUTCDate()), ...parts)
}
