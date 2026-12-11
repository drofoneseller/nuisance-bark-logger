// Which Python runs the classifier worker: classifier.python from config, else the repo's .venv, else python3.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export function pythonFor(cfg) {
  if (cfg.classifier.python) return cfg.classifier.python
  const venv = path.join(REPO, '.venv', 'bin', 'python')
  return fs.existsSync(venv) ? venv : 'python3'
}
