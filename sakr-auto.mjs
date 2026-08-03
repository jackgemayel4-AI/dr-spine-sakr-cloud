/**
 * Sakr Express Auto-Submit — Dr. Spine
 * Ported from InnoVitamins Dashboard's sakr-auto.mjs (same city-matching
 * logic, separate Sakr account — credentials in .env). Since every Dr. Spine
 * order comes from the Shopify webhook, column A is always the Shopify order
 * ID — no legacy manual-row numbering to worry about.
 *
 * Usage:
 *   node sakr-auto.mjs               → process all pending orders
 *   node sakr-auto.mjs --dry-run     → preview only, no browser
 *   node sakr-auto.mjs --id 123456   → one specific Shopify order ID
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

// ─── CONFIG ──────────────────────────────────────────────────────────────────

const SHEET_ID = '1iWcGH9vH4dE0SyiO3cJUkhXL9Afb1DzcifWPMt5LKBk'
// Fill this in after deploying apps-script.gs (Settings page in the dashboard also stores it)
const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL || ''
const SAKR_PORTAL = 'https://portal.sakrexpress.com/clients/'
const SAKR_USER = process.env.SAKR_USERNAME || ''
const SAKR_PASS = process.env.SAKR_PASSWORD || ''

// ─── ARGS ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const TARGET_ID = args.includes('--id') ? args[args.indexOf('--id') + 1] : null

// ─── CITY MATCHING (identical to InnoVitamins) ──────────────────────────────

const SAKR_CITIES = JSON.parse(readFileSync(join(__dir, 'sakr-cities.json'), 'utf8')).filter(
  (c) => c.val && c.val !== '--Select Customer City--'
)

const ALIASES = {
  achrafieh: 'achrafiye', achrafie: 'achrafiye', ashrafieh: 'achrafiye',
  zalka: 'zalqa', hazmiyeh: 'hazmiye', hazmieh: 'hazmiye', hazmie: 'hazmiye',
  'bourj hammoud': 'borj hammoud', bourjhammoud: 'borj hammoud',
  jdeideh: 'jdaydeh', naccache: 'naccach', naccach: 'naccach',
  mtayleb: 'mtaileb', tayouneh: 'tayoune', tayyoune: 'tayoune', tayyouneh: 'tayoune',
  dekwaneh: 'dekwane', dekouane: 'dekwane', dekwene: 'dekwane', mansourieh: 'mansouriye', adlieh: 'adliye',
  kaskas: 'kaskas', 'ras nabeh': 'ras en nabeh', rasnabeh: 'ras en nabeh',
  'sin el fil': 'sinn el fil', sinelfil: 'sinn el fil', 'sin-el-fil': 'sinn el fil',
  bsalim: 'bsalim', baabdat: 'baabdat', baabda: 'baabda',
  dbayeh: 'dbaye', dbayyeh: 'dbaye', dbaye: 'dbaye',
  hamra: 'el hamra', 'el hamra': 'el hamra',
  'furn shebbek': 'furn ech chebak', 'furn chebbak': 'furn ech chebak',
  'furn el chebbak': 'furn ech chebak', shebbek: 'furn ech chebak', chebbak: 'furn ech chebak',
  hlelieh: 'hlaliye', 'mazraat yachouh': 'mazraat yachouaa', bikfaya: 'bickfaya',
  zahle: 'zahle', saida: 'saida', sidon: 'saida', tripoli: 'tripoli',
  baalbeck: 'baalbek', baalbek: 'baalbek',
  aajltoun: 'aajaltoun', ajaltoun: 'aajaltoun', ajltoun: 'aajaltoun',
  adma: 'edma',
}

function normalize(s) {
  return s.toLowerCase().replace(/['`]/g, '').replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim()
}

function applyAliases(text) {
  let t = normalize(text)
  for (const [from, to] of Object.entries(ALIASES)) {
    if (t.includes(from)) t = t.replace(from, to)
  }
  return t
}

// Standard edit distance — counts how many single-letter insertions,
// deletions, or swaps turn one word into the other. Lets a misspelled town
// (a missing/extra/wrong letter) still match instead of silently finding
// nothing, which is what let "Aajltoun" fail to match "Aajaltoun" until it
// was hand-added as a known alias.
function levenshtein(a, b) {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    const curr = [i]
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = curr
  }
  return prev[n]
}

// How many letters off we still accept as "close enough" — scales with word
// length (a 4-letter word only tolerates 1 typo, longer words a bit more),
// capped at 3 so it can't drift into matching an unrelated city.
function fuzzyTolerance(len) {
  return Math.min(3, Math.max(1, Math.floor(len / 4)))
}

function findBestCity(addressText) {
  if (!addressText) return null
  const addr = applyAliases(addressText)
  const addrTokens = addr.split(/[^a-z0-9]+/).filter((t) => t.length >= 4)
  let best = null
  let bestScore = 0

  for (const city of SAKR_CITIES) {
    const rawParts = city.text.split(/[|–-]/).map((p) => p.trim()).filter((p) => p.length >= 3 && !/^\d+$/.test(p))
    const parts = rawParts.map((p) => normalize(p))

    let score = 0
    for (const part of parts) {
      if (addr.includes(part)) score = Math.max(score, part.length * 2)
      const words = part.split(' ').filter((w) => w.length >= 4)
      for (const word of words) {
        if (addr.includes(word)) {
          score = Math.max(score, word.length)
          continue
        }
        // No exact match for this word — check every word actually in the
        // address for a close-enough (typo-tolerant) match instead of
        // giving up on this city entirely.
        const tol = fuzzyTolerance(word.length)
        let bestDist = Infinity
        for (const token of addrTokens) {
          const d = levenshtein(word, token)
          if (d < bestDist) bestDist = d
        }
        if (bestDist <= tol) score = Math.max(score, word.length - bestDist)
      }
    }
    if (score > bestScore) {
      bestScore = score
      best = city
    }
  }

  if (best && bestScore <= 6) {
    const addrLower = normalize(addressText)
    if (addrLower.includes('beirut') || addrLower.includes('beyrouth')) {
      const beirutGeneral = SAKR_CITIES.find((c) => c.text === 'Beirut | Beirut - بيروت')
      if (beirutGeneral) best = beirutGeneral
    }
  }

  return bestScore >= 4 ? best : null
}

// ─── FETCH PENDING ORDERS ────────────────────────────────────────────────────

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

function parseNum(val) {
  if (!val && val !== 0) return 0
  return parseFloat(String(val).replace(/[£$€,\s]/g, '')) || 0
}

async function fetchPendingOrders() {
  const url = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/gviz/tq?tqx=out:csv&sheet=Orders`
  const text = await fetchText(url)
  const { data } = Papa.parse(text, { header: true, skipEmptyLines: true })

  // Every order object below shares this exact same array (not a copy) —
  // main()'s loop pushes each newly assigned code into it as orders are
  // processed, so later orders in the same run also treat that code as
  // taken. Without this, submitting several pending orders back-to-back
  // could hand two different customers the same Sakr Code.
  const existingCodes = data
    .map((row) => String(row['Sakr Code'] || '').trim())
    .filter((c) => c && /^\d{6}$/.test(c))

  return data
    .filter((row) => {
      const name = (row['Name'] || '').trim()
      const shopifyId = String(row['Column 1'] || '').trim()
      const sakrCode = String(row['Sakr Code'] || '').trim()
      const address = (row['Adress'] || '').trim()
      // Only ship orders a human has actually confirmed with the customer —
      // same 'x' in the "Send to Meta" column (N) used to send the Purchase
      // to Meta. A brand-new Shopify order sits here unconfirmed (and
      // correctly has no Sakr Code yet) until someone calls the customer.
      const confirmed = String(row['Send to Meta'] || '').trim().toLowerCase() === 'x'
      const cancelled = String(row['Cancelled'] || '').trim().toLowerCase() === 'x'
      if (!name || !shopifyId || sakrCode || !address) return false
      if (!confirmed || cancelled) return false
      if (address.toLowerCase().includes('france')) return false
      if (TARGET_ID) return shopifyId === TARGET_ID
      return true
    })
    .map((row) => ({
      shopifyId: String(row['Column 1']).trim(),
      name: (row['Name'] || '').trim(),
      phone: String(row['Number'] || '').replace(/\s/g, ''),
      address: (row['Adress'] || '').trim(),
      sellingPrice: parseNum(row['Selling Price']),
      existingCodes,
    }))
}

// ─── WRITE BACK ──────────────────────────────────────────────────────────────

// Apps Script Web Apps respond to the initial POST with a 302 to
// script.googleusercontent.com — the doPost handler has already run and
// written the sheet by then, this redirect just carries the JSON response.
// Must be followed explicitly (Node's https module doesn't auto-follow), or
// every call here silently gets raw redirect HTML back instead of a result.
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
    // Never silently claim success on a response we couldn't even parse —
    // that previously masked genuine write failures.
    return { success: false, error: `Non-JSON response from Apps Script (status ${res.status})` }
  }
}

// colName (header text, e.g. 'Sakr Code') is looked up on the Apps Script
// side against the live header row, so this keeps working even if columns
// get reordered in the sheet's UI.
async function writeToSheet(order, colName, value) {
  return scriptPost({ action: 'updateByShopifyId', shopifyId: order.shopifyId, colName, value })
}

// ─── SUBMIT ONE ORDER ────────────────────────────────────────────────────────

async function submitToSakr(browser, order) {
  const page = await browser.newPage()
  // 60s (was 30s) — Render's free tier is slow enough that even the Chrome
  // install *check* alone (a no-op when already installed) took 47s at boot.
  // A real page navigation (server round trip + full render) can easily
  // exceed 30s there even though it's fine on a real PC, which is exactly
  // what caused "Navigation timeout of 30000ms exceeded" during login.
  await page.setDefaultTimeout(60000)

  try {
    console.log(`\n→ ${order.name} (Shopify #${order.shopifyId}) | $${order.sellingPrice} | ${order.address}`)

    await page.goto(SAKR_PORTAL, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await new Promise((r) => setTimeout(r, 2000))
    if (!page.url().includes('orders')) {
      console.log('  Logging in...')
      await page.type('input[name="username"]', SAKR_USER, { delay: 40 })
      await page.type('input[name="password"]', SAKR_PASS, { delay: 40 })
      // Sakr's login button does NOT navigate directly — it fires an AJAX
      // call to validate.php, shows a 1s success popup, and only THEN does
      // `window.location = "orders/"`. That whole chain can take 20-30s
      // even on a fast connection, and apparently much longer on Render's
      // network path to Sakr's server (confirmed by direct testing: login
      // always succeeds, just slowly). waitForNavigation()/Promise.all
      // both rely on Puppeteer catching a specific navigation-lifecycle
      // event, which is exactly what was silently getting missed. Polling
      // the URL directly sidesteps that entirely — it doesn't care whether
      // any particular event fired, only whether we ever actually landed
      // on the orders page.
      await page.click('#signinbtn')
      const loginTimeout = 120000
      const loginStart = Date.now()
      while (!page.url().includes('orders')) {
        if (Date.now() - loginStart > loginTimeout) {
          // Surface what Sakr's page actually says instead of just "timed
          // out" — a generic timeout message previously sent debugging down
          // the wrong path (suspected a Puppeteer race condition) when the
          // real cause (e.g. a rejected login, a bot/IP challenge) was
          // sitting right there in the page text the whole time.
          let pageText = '(could not read page text)'
          try {
            pageText = (await page.evaluate(() => document.body.innerText)).slice(0, 300)
          } catch {}
          throw new Error(`Login timed out after ${loginTimeout}ms — still on ${page.url()} — page says: ${JSON.stringify(pageText)}`)
        }
        await new Promise((r) => setTimeout(r, 1000))
      }
    }

    await page.goto(SAKR_PORTAL + 'orders/add.php', { waitUntil: 'domcontentloaded', timeout: 60000 })
    await new Promise((r) => setTimeout(r, 1500))

    const nameParts = order.name.trim().split(/\s+/)
    const firstName = nameParts[0]
    const lastName = nameParts.length > 1 ? nameParts.slice(1).join(' ') : '.'

    let phone = order.phone.replace(/[\s\-().+]/g, '')
    if (phone.startsWith('00961')) phone = phone.slice(5)
    else if (phone.startsWith('961')) phone = phone.slice(3)
    if (phone.length === 7 && !phone.startsWith('0')) phone = '0' + phone

    const cityMatch = findBestCity(order.address)
    console.log(`  Name: ${firstName} ${lastName} | Phone: ${phone}`)
    console.log(`  City match: ${cityMatch ? cityMatch.text : '⚠ NO MATCH FOUND'}`)

    if (DRY_RUN) {
      await page.close()
      return { dryRun: true }
    }

    async function fill(selector, value) {
      const el = await page.$(selector)
      if (!el) return false
      await el.click({ clickCount: 3 })
      await page.keyboard.press('Backspace')
      await el.type(String(value), { delay: 40 })
      return true
    }

    async function fillAndVerify(selector, value) {
      await fill(selector, value)
      await new Promise((r) => setTimeout(r, 300))
      const actual = await page.evaluate((sel) => document.querySelector(sel)?.value, selector)
      if (!actual || actual.trim() !== String(value).trim()) {
        await page.evaluate(
          (sel, val) => {
            const el = document.querySelector(sel)
            if (!el) return
            el.focus()
            el.value = val
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
            el.blur()
          },
          selector,
          String(value)
        )
      }
    }

    // Every text field uses fillAndVerify now, not just names — on a slow
    // shared-CPU host (Render's free tier vs. a dedicated PC), a keystroke
    // can drop before the page settles, and phone/address/price silently
    // missing is just as fatal to a real submission as a missing name.
    await fillAndVerify('#phone_number', phone)
    await new Promise((r) => setTimeout(r, 3000))

    await fillAndVerify('#first_name', firstName)
    await fillAndVerify('#last_name', lastName)
    await fillAndVerify('#address', order.address)
    await fillAndVerify('#total_usd_price', order.sellingPrice)

    if (cityMatch) {
      await page.evaluate((val) => {
        const sel = document.querySelector('select#region_name')
        if (!sel) return
        sel.value = val
        sel.dispatchEvent(new Event('change', { bubbles: true }))
        if (window.jQuery && window.jQuery(sel).data('select2')) window.jQuery(sel).val(val).trigger('change')
      }, cityMatch.val)
    }

    // Sakr's own JS calculates #dc_usd asynchronously after the city change
    // event — a single fixed 2.5s check was fine when the site responded
    // quickly, but silently came back null (no error, nothing written to
    // the sheet) whenever Sakr or Render's shared CPU was running slow,
    // exactly the conditions seen the night this was found. Polling for up
    // to 10s instead of checking once fixes that without slowing down the
    // common case, which usually resolves in well under a second.
    let deliveryCost = null
    const dcDeadline = Date.now() + 10000
    while (Date.now() < dcDeadline) {
      deliveryCost = await page.evaluate(() => {
        const el = document.querySelector('#dc_usd')
        if (!el) return null
        const val = parseFloat(el.value)
        return !isNaN(val) && val > 0 && val < 100 ? val : null
      })
      if (deliveryCost !== null) break
      await new Promise((r) => setTimeout(r, 500))
    }
    console.log(`  Delivery charge: ${deliveryCost !== null ? '$' + deliveryCost : '⚠ not loaded'}`)

    await page.evaluate(() => {
      const btn = document.querySelector('#sbmtorder')
      if (btn) {
        btn.disabled = false
        btn.removeAttribute('disabled')
        btn.click()
      }
    })
    // 8s (was 5s) — Render's free tier is a slow shared CPU, not a dedicated
    // PC. This exact fixed-delay-too-short race condition already caused
    // "could not extract tracking code" once before at a shorter threshold;
    // a slower host makes it easy to hit again unless the margin is generous.
    await new Promise((r) => setTimeout(r, 8000))

    // Still on the add-order page at this point if Sakr rejected the
    // submission (validation error, etc.) instead of accepting it — grab
    // any visible error text now, before navigating away to check for a
    // tracking code, so a failure is diagnosable instead of just "could not
    // extract tracking code" with no reason why.
    const validationError = await page.evaluate(() => {
      const el = document.querySelector('.alert-danger, .invalid-feedback, .text-danger, .alert.alert-danger')
      return el && el.innerText.trim() ? el.innerText.trim() : null
    })
    if (validationError) console.log(`  ⚠ Sakr showed a validation error: ${validationError}`)

    // The orders table renders client-side after Sakr's own loading splash —
    // domcontentloaded fires before it's populated, so this needs both
    // networkidle2 and a real wait, not just a short pause (this was the
    // actual cause of "could not extract tracking code" failures).
    await page.goto(SAKR_PORTAL + 'orders/', { waitUntil: 'networkidle2', timeout: 60000 })
    await new Promise((r) => setTimeout(r, 9000))

    // Matches the row by PHONE NUMBER (last 8 digits, same convention as the
    // rest of the codebase) instead of just grabbing any 6-digit number not
    // already known — that older approach could hand out a completely
    // unrelated customer's code if the actual submission silently failed
    // (form validation error, city not set, etc.) and the page still showed
    // pre-existing orders. This way, if no row genuinely matches this
    // customer's phone, it correctly returns null instead of a wrong code —
    // and still skips any matching row whose code is already known (a
    // repeat customer's older order), so it only ever returns a genuinely
    // new tracking code for THIS submission.
    const trackingCode = await page.evaluate((phone, existingCodes) => {
      const targetPhone = String(phone || '').replace(/\D/g, '').slice(-8)
      const rows = Array.from(document.querySelectorAll('table tbody tr'))
      for (const row of rows) {
        const tds = Array.from(row.querySelectorAll('td'))
        const rowOrderId = (tds[2]?.innerText || '').trim()
        const rowPhone = (tds[14]?.innerText || '').replace(/\D/g, '').slice(-8)
        if (rowOrderId && targetPhone && rowPhone === targetPhone && !existingCodes.includes(rowOrderId)) {
          return rowOrderId
        }
      }
      return null
    }, order.phone, order.existingCodes || [])

    if (trackingCode) console.log(`  ✓ Tracking code: ${trackingCode}`)
    else console.log(`  ⚠ Could not extract tracking code`)

    await page.close()
    return { trackingCode, deliveryCost }
  } catch (err) {
    console.error(`  ✗ Error: ${err.message}`)
    try {
      await page.close()
    } catch {}
    return { error: err.message }
  }
}

// ─── MAIN ────────────────────────────────────────────────────────────────────

async function main() {
  if (!APPS_SCRIPT_URL) {
    console.error('APPS_SCRIPT_URL is not set. Set it in .env or pass APPS_SCRIPT_URL=... before running.')
    process.exit(1)
  }
  if (!SAKR_USER || !SAKR_PASS) {
    console.error('SAKR_USERNAME / SAKR_PASSWORD are not set. Add them to .env.')
    process.exit(1)
  }

  console.log('=== Sakr Express Auto-Submit (Dr. Spine) ===')
  if (DRY_RUN) console.log('DRY RUN — no browser will open')

  const orders = await fetchPendingOrders()
  if (orders.length === 0) {
    console.log('No pending orders.')
    return
  }

  console.log(`\n${orders.length} order(s) to process:`)
  orders.forEach((o) => {
    const city = findBestCity(o.address)
    console.log(`  #${o.shopifyId}: ${o.name} | ${o.phone} | $${o.sellingPrice}`)
    console.log(`    City match: ${city ? city.text : '⚠ NO MATCH'}`)
  })

  if (DRY_RUN) return

  // Headless — this now also runs automatically every few minutes in the
  // background (see sakr-server.mjs), so a visible browser window popping up
  // on its own on a real desktop would be disruptive.
  const browser = await puppeteer.launch({ headless: true, defaultViewport: { width: 1280, height: 900 }, args: ['--no-sandbox', '--disable-dev-shm-usage'] })
  const results = []

  for (const order of orders) {
    const result = await submitToSakr(browser, order)
    if (result.trackingCode) {
      // Mark this code as taken for every remaining order in this run (see
      // comment on existingCodes in fetchPendingOrders — this array is
      // shared, so the push is visible to all of them, not just this one).
      order.existingCodes.push(result.trackingCode)
      try {
        const codeWrite = await writeToSheet(order, 'Sakr Code', result.trackingCode)
        if (codeWrite.success === false) throw new Error(codeWrite.error || 'Sakr Code write failed')
        if (result.deliveryCost != null) {
          const costWrite = await writeToSheet(order, 'Delivery Cost', result.deliveryCost)
          if (costWrite.success === false) throw new Error(costWrite.error || 'Delivery Cost write failed')
        }
        results.push({ order, status: 'success', code: result.trackingCode })
      } catch (err) {
        results.push({ order, status: 'sheet_error', error: err.message })
      }
    } else {
      results.push({ order, status: result.error ? 'error' : 'no_code', error: result.error })
    }
    await new Promise((r) => setTimeout(r, 1000))
  }

  await browser.close()

  console.log('\n=== Summary ===')
  results.forEach((r) => {
    if (r.status === 'success') console.log(`✓ ${r.order.name}: Code ${r.code}`)
    else console.log(`✗ ${r.order.name}: ${r.error || r.status}`)
  })
}

main().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
