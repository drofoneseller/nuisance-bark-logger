// A PDF from the report HTML using a headless Chrome/Chromium/Edge if one is installed. No dependency is added:
// the browser is only run as a program, on a local file, with a throwaway profile.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const MAC = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser']
const NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome', 'microsoft-edge', 'brave-browser']

export function findChrome(env = process.env) {
  if (env.RBL_CHROME && fs.existsSync(env.RBL_CHROME)) return env.RBL_CHROME
  if (process.platform === 'darwin') for (const p of MAC) if (fs.existsSync(p)) return p
  for (const dir of String(env.PATH ?? '').split(path.delimiter)) for (const n of NAMES) { const p = path.join(dir, n); try { fs.accessSync(p, fs.constants.X_OK); return p } catch {} }
  if (process.platform === 'win32') for (const p of ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']) if (fs.existsSync(p)) return p
  return null
}

// -> { ok, pdf } or { ok: false, reason }
export async function htmlToPdf(chrome, htmlFile, pdfFile, { timeoutMs = 90_000 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rbl-chrome-'))
  try {
    const asRoot = typeof process.getuid === 'function' && process.getuid() === 0   // Chrome refuses to run its sandbox as root
    const args = ['--headless=new', '--disable-gpu', ...(asRoot ? ['--no-sandbox'] : []), '--disable-extensions', '--disable-background-networking', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`,
      '--no-pdf-header-footer', '--run-all-compositor-stages-before-draw', `--print-to-pdf=${pdfFile}`, pathToFileURL(htmlFile).href]
    const r = await new Promise((resolve) => {
      const c = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let err = ''; c.stderr.on('data', (d) => { err = (err + d).slice(-600) })
      const t = setTimeout(() => { c.kill('SIGKILL'); resolve({ code: -1, err: 'timed out' }) }, timeoutMs)
      c.on('error', (e) => { clearTimeout(t); resolve({ code: -1, err: e.message }) })
      c.on('close', (code) => { clearTimeout(t); resolve({ code, err }) })
    })
    if (fs.existsSync(pdfFile) && fs.statSync(pdfFile).size > 1000) return { ok: true, pdf: pdfFile }
    return { ok: false, reason: `Chrome did not write a PDF (${r.err.trim().split('\n').pop() || 'exit ' + r.code})` }
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
}
