/**
 * Dr. Spine — Sakr Cloud Service
 * The phone version of the dashboard can't run Puppeteer itself, so this is
 * a small always-reachable service (hosted on Render) that does exactly
 * what sakr-server.mjs does on the PC, just callable from anywhere.
 *
 * Required environment variables (set in Render's dashboard, never in code):
 *   SAKR_USERNAME, SAKR_PASSWORD  — Sakr portal login
 *   APPS_SCRIPT_URL               — same Apps Script Web App URL the PC uses
 *   SAKR_API_KEY                  — shared secret; every request must send
 *                                    it as the x-api-key header, or it's
 *                                    rejected. Without this, anyone who finds
 *                                    the URL could submit real orders to Sakr.
 */

import { createServer } from 'http'
import { spawn, execSync } from 'child_process'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { createHash, timingSafeEqual } from 'crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PORT = process.env.PORT || 3000
const API_KEY = process.env.SAKR_API_KEY

// Security audit 2026-12-29 (AT-74): plain !== leaks the key byte-by-byte via response-time
// differences; same constant-time pattern as the sibling dr-spine-automation-cloud/server.mjs.
const sameKey = (given, expected) => {
  const a = createHash('sha256').update(String(given || '')).digest()
  const b = createHash('sha256').update(String(expected || '')).digest()
  return timingSafeEqual(a, b) && Boolean(expected)
}

// The build step's own postinstall (`npx puppeteer browsers install chrome`
// in package.json) should already do this — but on Render it was observed
// to complete the build successfully while Chrome was still missing at
// runtime, breaking every real Sakr action even though this lightweight
// server itself stayed perfectly healthy. Checking again here, once per
// boot, makes it self-healing regardless of what happened at build time —
// Puppeteer's installer is a fast no-op if Chrome is already present, so a
// normal restart isn't slowed down by this, only a boot where it's missing.
try {
  console.log('Checking Chrome installation for Puppeteer...')
  execSync('npx puppeteer browsers install chrome', { cwd: __dirname, stdio: 'inherit' })
  console.log('Chrome check complete.')
} catch (err) {
  console.error('Chrome install check failed:', err.message)
}

// Lets anyone (including outside tooling) confirm exactly which commit is
// actually running on Render right now via GET /version, instead of relying
// on redeploy screenshots — a past source of confusion where a fix was
// pushed but it stayed unclear whether Render had actually picked it up yet.
let GIT_SHA = 'unknown'
try {
  GIT_SHA = execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim()
} catch (err) {
  console.error('Could not read git SHA:', err.message)
}

let running = false
let currentTask = null
let lastLog = []
let lastStatus = 'idle'

function startScript(scriptName, task) {
  if (running) return { ok: false, message: 'Already running' }

  running = true
  currentTask = task
  lastStatus = 'running'
  lastLog = [`Starting ${scriptName}...`]

  const script = join(__dirname, scriptName)
  const child = spawn('node', [script], { cwd: __dirname, env: process.env })

  child.stdout.on('data', (data) => {
    const lines = data.toString().split('\n').filter(Boolean)
    lastLog.push(...lines)
    console.log(data.toString())
  })

  child.stderr.on('data', (data) => {
    const lines = data.toString().split('\n').filter(Boolean)
    lastLog.push(...lines.map((l) => '⚠ ' + l))
    console.error(data.toString())
  })

  child.on('close', (code) => {
    running = false
    lastStatus = code === 0 ? 'done' : 'error'
    lastLog.push(code === 0 ? '✓ Done.' : `✗ Exited with code ${code}`)
  })

  return { ok: true, message: 'Started' }
}

const server = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key')
  res.setHeader('Content-Type', 'application/json')

  if (req.method === 'OPTIONS') {
    res.writeHead(200)
    res.end()
    return
  }

  // Render's own health check just needs any 200 here — no secret required
  // for a bare ping with no real action attached.
  if (req.url === '/') {
    res.writeHead(200)
    res.end(JSON.stringify({ ok: true, service: 'dr-spine-sakr-cloud' }))
    return
  }

  if (req.url === '/version') {
    res.writeHead(200)
    res.end(JSON.stringify({ sha: GIT_SHA }))
    return
  }

  if (!sameKey(req.headers['x-api-key'], API_KEY)) {
    res.writeHead(401)
    res.end(JSON.stringify({ error: 'Unauthorized' }))
    return
  }

  if (req.url === '/status') {
    res.writeHead(200)
    res.end(JSON.stringify({ running, task: currentTask, status: lastStatus, log: lastLog }))
    return
  }

  if (req.url === '/run' && req.method === 'POST') {
    res.writeHead(200)
    res.end(JSON.stringify(startScript('sakr-auto.mjs', 'submit')))
    return
  }

  if (req.url === '/check-status' && req.method === 'POST') {
    res.writeHead(200)
    res.end(JSON.stringify(startScript('sakr-status-sync.mjs', 'status')))
    return
  }

  if (req.url === '/meta-sync' && req.method === 'POST') {
    res.writeHead(200)
    res.end(JSON.stringify(startScript('meta-sync.mjs', 'meta-sync')))
    return
  }

  res.writeHead(404)
  res.end(JSON.stringify({ error: 'Not found' }))
})

server.listen(PORT, () => {
  console.log(`Sakr cloud service running on port ${PORT}`)
})
