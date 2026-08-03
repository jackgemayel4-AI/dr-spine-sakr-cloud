/**
 * Sakr Delivery-Status Sync — Dr. Spine
 * For every order that's been confirmed (Send to Meta = 'x') and already has
 * a Sakr Code, logs into the Sakr portal, reads that order's current status
 * (New, Picked Up, Out for Delivery, Delivered, Returned, etc.) straight off
 * Sakr's own orders table, and writes it into the sheet's "Delivery Status"
 * column — creating both status columns automatically the first time this
 * runs.
 *
 * "Delivery Status" is the live, ever-changing tracking status. Once that
 * status is Cancelled or Paid, that outcome is also written into the
 * separate "Final Status" column, and from then on this order is skipped
 * forever — it's never checked on Sakr again and neither column is touched
 * again (that lock also honors Paul typing Cancelled/Paid into "Final
 * Status" by hand, without Sakr ever having said so).
 *
 * Usage:
 *   node sakr-status-sync.mjs
 */

import puppeteer from 'puppeteer'
import Papa from 'papaparse'
import { createRequire } from 'module'
import { readFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const require = createRequire(import.meta.url)
const https = require('https')
const __dir = dirname(fileURLToPath(import.meta.url))

function loadEnv() {
  const path = join(__dir, '.env')
  if (!existsSync(path)) return
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
loadEnv()

const SHEET_ID = '1iWcGH9vH4dE0SyiO3cJUkhXL9Afb1DzcifWPMt5LKBk'
const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL || ''
const SAKR_PORTAL = 'https://portal.sakrexpress.com/clients/'
const SAKR_USER = process.env.SAKR_USERNAME || ''
const SAKR_PASS = process.env.SAKR_PASSWORD || ''
const STATUS_COL_NAME = 'Delivery Status'
const FINAL_STATUS_COL_NAME = 'Final Status'
const DELIVER_DATE_COL_NAME = 'Sakr Deliver Date'

// Cancelled / Paid are terminal — once an order lands on one of these
// (whether Sakr itself reports it, or Paul types it in by hand), that's the
// final word. We never touch that row again, so a later unrelated Sakr
// status blip can't overwrite a real "Paid" (money already collected).
function isTerminalStatus(status) {
  const s = (status || '').toLowerCase()
  return s.includes('cancel') || s.includes('paid')
}

function isCancelledStatus(status) {
  return (status || '').toLowerCase().includes('cancel')
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => resolve(data))
      })
      .on('error', reject)
  })
}

// Same 302-following POST helper as sakr-auto.mjs — Apps Script's initial
// response is always a redirect to script.googleusercontent.com carrying the
// real JSON result.
function request(method, targetUrl, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl)
    const opts = { hostname: url.hostname, path: url.pathname + url.search, method, headers: {} }
    if (body) {
      opts.headers['Content-Type'] = 'application/json'
      opts.headers['Content-Length'] = Buffer.byteLength(body)
    }
    const req = https.request(opts, (res) => {
      let d = ''
      res.on('data', (c) => (d += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function scriptPost(payload) {
  const body = JSON.stringify(payload)
  let res = await request('POST', APPS_SCRIPT_URL, body)
  let hops = 0
  while ((res.status === 302 || res.status === 301) && res.headers.location && hops < 5) {
    res = await request('GET', res.headers.location)
    hops++
  }
  try {
    return JSON.parse(res.body)
  } catch {
    return { success: false, error: `Non-JSON response from Apps Script (status ${res.status})` }
  }
}

async function fetchOrdersToCheck() {
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=Orders`
  const text = await fetchText(url)
  const parsed = Papa.parse(text, { header: false, skipEmptyLines: true })
  const header = parsed.data[0]
  const idx = {}
  header.forEach((h, i) => {
    const name = (h || '').trim()
    if (name && !(name in idx)) idx[name] = i
  })

  const hasStatusCol = STATUS_COL_NAME in idx
  const hasFinalStatusCol = FINAL_STATUS_COL_NAME in idx
  const hasDeliverDateCol = DELIVER_DATE_COL_NAME in idx
  const lastCol = header.length

  const confirmed = parsed.data
    .slice(1)
    .map((row) => ({
      shopifyId: (row[idx['Column 1']] || '').trim(),
      name: (row[idx['Name']] || '').trim(),
      sendToMeta: (row[idx['Send to Meta']] || '').trim().toLowerCase(),
      sakrCode: (row[idx['Sakr Code']] || '').trim(),
      finalStatus: hasFinalStatusCol ? (row[idx[FINAL_STATUS_COL_NAME]] || '').trim() : '',
    }))
    // Only orders a human has actually confirmed ('x') are Sakr orders at
    // all — anything else was never sent to Sakr and has no business being
    // status-checked here.
    .filter((o) => o.shopifyId && o.sendToMeta === 'x' && /^\d{6}$/.test(o.sakrCode))

  // The lock reads "Final Status", not "Delivery Status" — that's what
  // keeps it a one-way door instead of something a fresh Sakr scrape could
  // ever quietly reopen.
  const orders = confirmed.filter((o) => !isTerminalStatus(o.finalStatus))
  const lockedCount = confirmed.length - orders.length

  return { orders, lockedCount, hasStatusCol, hasFinalStatusCol, hasDeliverDateCol, lastCol }
}

async function ensureColumns(hasStatusCol, hasFinalStatusCol, hasDeliverDateCol, lastCol) {
  let col = lastCol + 1
  if (!hasStatusCol) {
    console.log(`Adding "${STATUS_COL_NAME}" column to the sheet...`)
    const res = await scriptPost({ action: 'updateCell', row: 1, col, value: STATUS_COL_NAME })
    if (res.success === false) {
      console.error('  Failed to add column:', res.error)
      process.exit(1)
    }
    col++
  }
  if (!hasFinalStatusCol) {
    console.log(`Adding "${FINAL_STATUS_COL_NAME}" column to the sheet...`)
    const res = await scriptPost({ action: 'updateCell', row: 1, col, value: FINAL_STATUS_COL_NAME })
    if (res.success === false) {
      console.error('  Failed to add column:', res.error)
      process.exit(1)
    }
    col++
  }
  if (!hasDeliverDateCol) {
    // Sakr's own order table already shows the exact date each order was
    // delivered — this column just captures it instead of leaving it
    // unread, so the dashboard can compute real delivery-time stats
    // (average days to deliver, which orders ran past 4 days) instead of
    // guessing from whenever a status check happened to run.
    console.log(`Adding "${DELIVER_DATE_COL_NAME}" column to the sheet...`)
    const res = await scriptPost({ action: 'updateCell', row: 1, col, value: DELIVER_DATE_COL_NAME })
    if (res.success === false) {
      console.error('  Failed to add column:', res.error)
      process.exit(1)
    }
    col++
  }
}

async function scrapeSakrStatuses() {
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const page = await browser.newPage()
  // 60s (was 30s) — on Render's free tier a real page navigation can
  // easily exceed 30s under load (see sakr-auto.mjs for the same fix and
  // the reasoning: the Chrome install check alone took 47s at boot there).
  await page.setDefaultTimeout(60000)
  await page.setViewport({ width: 1400, height: 1000 })

  // domcontentloaded, not networkidle2 — this page keeps background
  // connections open (analytics/polling), so networkidle2 can hang here far
  // longer than the page actually takes to become usable. Same fix already
  // proven out in sakr-auto.mjs; the orders/ goto further down is different
  // (needs networkidle2, see comment there) so it's left alone.
  await page.goto(SAKR_PORTAL, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await new Promise((r) => setTimeout(r, 1500))

  if (!page.url().includes('orders')) {
    await page.type('input[name="username"]', SAKR_USER, { delay: 30 })
    await page.type('input[name="password"]', SAKR_PASS, { delay: 30 })
    // See sakr-auto.mjs for why this polls the URL instead of using
    // waitForNavigation() — the login button triggers an AJAX call + a 1s
    // popup + a delayed window.location, not an immediate navigation, and
    // that whole chain runs long enough on Render's network path to Sakr
    // that Puppeteer's navigation-event listener was missing it entirely.
    await page.click('#signinbtn')
    const loginTimeout = 120000
    const loginStart = Date.now()
    while (!page.url().includes('orders')) {
      if (Date.now() - loginStart > loginTimeout) {
        // Surface what Sakr's page actually says instead of just "timed
        // out" — see sakr-auto.mjs for why this matters (a generic timeout
        // message previously hid a real rejection/IP-block sitting right
        // there in the page text).
        let pageText = '(could not read page text)'
        try {
          pageText = (await page.evaluate(() => document.body.innerText)).slice(0, 300)
        } catch {}
        throw new Error(`Login timed out after ${loginTimeout}ms — still on ${page.url()} — page says: ${JSON.stringify(pageText)}`)
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  // The orders table renders client-side after the page's own loading splash
  // — domcontentloaded fires before it's populated, so this needs both
  // networkidle2 and a real wait, not just a short pause.
  await page.goto(SAKR_PORTAL + 'orders/', { waitUntil: 'networkidle2', timeout: 60000 })
  await new Promise((r) => setTimeout(r, 6000))

  // It's a DataTable defaulting to 25 rows/page — with more than 25 orders
  // on file, everything past page 1 would silently read as "not found".
  // Bump it to the max page size (500) so every order is on one page before
  // scraping. Only present once the table itself is ready, which the wait
  // above already guarantees.
  const hasLengthSelect = await page.$('select[name="ordersTable_length"]')
  if (hasLengthSelect) {
    await page.select('select[name="ordersTable_length"]', '500')
    await new Promise((r) => setTimeout(r, 2000))
  }

  // Column positions match the pattern already confirmed working for the
  // ranking/audit scrapes this session: [.., Order ID, Reference ID, LBP,
  // USD, Delivery LBP, Delivery USD, Total LBP, Total USD, Status, Creation
  // Date, Deliver Date, Customer Name, Phone, Address, ...]
  const rows = await page.evaluate(() => {
    const table = document.querySelectorAll('table')[0]
    return Array.from(table.querySelectorAll('tbody tr'))
      .map((tr) => {
        const tds = Array.from(tr.querySelectorAll('td'))
        return {
          orderId: tds[2]?.innerText.trim(),
          status: tds[10]?.innerText.trim(),
          deliverDate: tds[12]?.innerText.trim(),
        }
      })
      .filter((r) => r.orderId)
  })

  await browser.close()

  // Sakr's status cell sometimes renders the label twice in the DOM (an
  // icon's title text plus the visible text), which .innerText concatenates
  // into things like "DeliveredDelivered" — collapse an exact-repeated
  // status back down to the real single word before it ever reaches the
  // sheet.
  function dedupeStatus(status) {
    if (!status) return status
    const s = status.trim()
    const half = s.length / 2
    if (Number.isInteger(half) && s.slice(0, half) === s.slice(half)) return s.slice(0, half)
    return s
  }

  const byCode = {}
  rows.forEach((r) => {
    // Sakr leaves this column blank (or a placeholder dash) until an order
    // actually has a delivery outcome — never write a meaningless value into
    // the sheet just because the cell existed.
    const deliverDate = r.deliverDate && !/^[-—\s]*$/.test(r.deliverDate) ? r.deliverDate : ''
    byCode[r.orderId] = { status: dedupeStatus(r.status), deliverDate }
  })
  return byCode
}

async function main() {
  if (!APPS_SCRIPT_URL) {
    console.error('APPS_SCRIPT_URL is not set. Set it in .env.')
    process.exit(1)
  }
  if (!SAKR_USER || !SAKR_PASS) {
    console.error('SAKR_USERNAME / SAKR_PASSWORD are not set. Add them to .env.')
    process.exit(1)
  }

  console.log('=== Sakr Delivery-Status Sync (Dr. Spine) ===')

  const { orders, lockedCount, hasStatusCol, hasFinalStatusCol, hasDeliverDateCol, lastCol } = await fetchOrdersToCheck()
  await ensureColumns(hasStatusCol, hasFinalStatusCol, hasDeliverDateCol, lastCol)

  if (lockedCount > 0) {
    console.log(`${lockedCount} order(s) already Cancelled/Paid — locked, not re-checked.`)
  }

  if (orders.length === 0) {
    console.log('No orders left to check.')
    return
  }

  console.log(`Checking status for ${orders.length} order(s)...`)
  const byCode = await scrapeSakrStatuses()

  let updated = 0, notFound = 0, failed = 0
  for (const order of orders) {
    const found = byCode[order.sakrCode]
    if (!found || !found.status) {
      console.log(`  ⚠ ${order.name} (#${order.sakrCode}): not found on Sakr's order list`)
      notFound++
      continue
    }
    const status = found.status
    const res = await scriptPost({ action: 'updateByShopifyId', shopifyId: order.shopifyId, colName: STATUS_COL_NAME, value: status })
    if (res.success === false) {
      console.log(`  ✗ ${order.name}: sheet write failed — ${res.error}`)
      failed++
      continue
    }
    console.log(`  ✓ ${order.name} (#${order.sakrCode}): ${status}`)
    updated++

    if (found.deliverDate) {
      const dateRes = await scriptPost({ action: 'updateByShopifyId', shopifyId: order.shopifyId, colName: DELIVER_DATE_COL_NAME, value: found.deliverDate })
      if (dateRes.success === false) {
        console.log(`  ⚠ ${order.name}: writing deliver date failed — ${dateRes.error}`)
      }
    }

    if (isTerminalStatus(status)) {
      const finalRes = await scriptPost({ action: 'updateByShopifyId', shopifyId: order.shopifyId, colName: FINAL_STATUS_COL_NAME, value: status })
      if (finalRes.success === false) {
        console.log(`  ⚠ ${order.name}: locked into "Final Status" failed — ${finalRes.error}`)
      } else {
        console.log(`  🔒 ${order.name}: locked as "${status}" — won't be checked again`)
      }

      // A Sakr cancellation also marks the sheet's own "Cancelled" column,
      // the same 'x' a manual/Shopify cancellation uses — so it drops out of
      // Sales/COGS/order counts everywhere on the dashboard while its
      // Delivery Cost still counts (that sum already runs over every order).
      if (isCancelledStatus(status)) {
        const cancelRes = await scriptPost({ action: 'updateByShopifyId', shopifyId: order.shopifyId, colName: 'Cancelled', value: 'x' })
        if (cancelRes.success === false) {
          console.log(`  ⚠ ${order.name}: writing 'x' to "Cancelled" failed — ${cancelRes.error}`)
        } else {
          console.log(`  ✗ ${order.name}: marked Cancelled in the sheet`)
        }
      }
    }
  }

  console.log(`\n=== Summary === ${updated} updated, ${notFound} not found on Sakr, ${failed} failed`)
}

main().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
