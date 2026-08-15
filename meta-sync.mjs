/**
 * Dr. Spine — Meta sync (cloud copy)
 * Pulls ad performance, lead form submissions, and Page/Instagram posts from
 * the Meta Graph API and writes them into Supabase so the dashboard's Meta
 * page can read them without ever touching the access token itself.
 *
 * Identical to the PC copy in dr-spine-dashboard/meta-sync.mjs, except it
 * runs here on Render (via server.mjs's POST /meta-sync) on a Supabase
 * pg_cron schedule, so ad spend / leads / posts stay fresh even when the PC
 * and meta-server.mjs aren't running — same reasoning as sakr-auto.mjs.
 *
 * Needs these set as real environment variables in Render (never in code):
 *   META_ACCESS_TOKEN, META_AD_ACCOUNT_ID, META_PAGE_ID
 */

import { readFileSync, existsSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))

function loadEnv() {
  const path = join(__dirname, '.env')
  if (!existsSync(path)) return
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}
loadEnv()

const TOKEN = process.env.META_ACCESS_TOKEN
const AD_ACCOUNT_ID = process.env.META_AD_ACCOUNT_ID
const PAGE_ID = process.env.META_PAGE_ID
const GRAPH = 'https://graph.facebook.com/v19.0'

const SUPABASE_URL = 'https://vhbywgvboavmoyotxbel.supabase.co'
const ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZoYnl3Z3Zib2F2bW95b3R4YmVsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ4MTkyMzMsImV4cCI6MjEwMDM5NTIzM30.hca5ROK_FYJmb2v6sruAZLR_Bluuulgn3aS75YXnIsg'

if (!TOKEN || !AD_ACCOUNT_ID || !PAGE_ID) {
  console.error('Missing META_ACCESS_TOKEN / META_AD_ACCOUNT_ID / META_PAGE_ID in .env')
  process.exit(1)
}

async function metaGet(path, token, params = {}) {
  const qs = new URLSearchParams({ access_token: token, ...params })
  const res = await fetch(`${GRAPH}${path}?${qs}`)
  const json = await res.json()
  if (json.error) throw new Error(`Meta API ${path}: ${json.error.message}`)
  return json
}

// Same as metaGet but follows paging.next until exhausted, returning every
// row combined — needed for daily-granularity insights over a long date
// range, which comes back paginated (unlike the single-page monthly call
// this replaced).
async function metaGetAll(path, token, params = {}) {
  const qs = new URLSearchParams({ access_token: token, ...params })
  let url = `${GRAPH}${path}?${qs}`
  const all = []
  while (url) {
    const res = await fetch(url)
    const json = await res.json()
    if (json.error) throw new Error(`Meta API ${path}: ${json.error.message}`)
    all.push(...(json.data || []))
    url = json.paging?.next || null
  }
  return all
}

async function upsert(table, rows, conflictCol) {
  if (!rows.length) return
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflictCol}`, {
    method: 'POST',
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${ANON_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Supabase upsert ${table}: ${res.status} ${text}`)
  }
}

async function deleteStale(table, idCol, currentIds) {
  if (!currentIds.length) return
  const list = currentIds.map((id) => JSON.stringify(String(id))).join(',')
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${idCol}=not.in.(${list})`, {
    method: 'DELETE',
    headers: { apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`, Prefer: 'return=minimal' },
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Supabase delete stale ${table}: ${res.status} ${text}`)
  }
}

function num(v) {
  return v == null ? null : Math.round(Number(v))
}
function findAction(actions, type) {
  const hit = (actions || []).find((a) => a.action_type === type)
  return hit ? Number(hit.value) : null
}

// Pulls the actual words out of a creative, wherever Meta happens to store
// them for that ad's format — a single image/video ad keeps them under
// object_story_spec (link_data for image/link ads, video_data for video
// ads), while a dynamic creative ad (multiple text variants Meta rotates
// itself) keeps them under asset_feed_spec instead. Falls back through both
// so the AI Analyst always gets real copy to read, not just a thumbnail.
function extractCreativeCopy(creative) {
  const story = creative.object_story_spec || {}
  const linkData = story.link_data || {}
  const videoData = story.video_data || {}
  const assetFeed = creative.asset_feed_spec || {}

  const bodyText = linkData.message || videoData.message || assetFeed.bodies?.[0]?.text || null
  const headline = linkData.name || videoData.title || assetFeed.titles?.[0]?.text || null
  const description = linkData.description || videoData.link_description || assetFeed.descriptions?.[0]?.text || null
  return { bodyText, headline, description }
}

async function syncAds() {
  console.log('Syncing ads…')
  const data = await metaGet(`/act_${AD_ACCOUNT_ID}/ads`, TOKEN, {
    fields: [
      'id,name,status,campaign_id,campaign{name},adset{name}',
      'creative{thumbnail_url,image_url,video_id,object_story_spec{link_data{message,name,description},video_data{message,title,link_description}},asset_feed_spec{bodies{text},titles{text},descriptions{text}}}',
      'insights.date_preset(last_30d){spend,impressions,reach,clicks,ctr,cpm,actions,action_values,video_thruplay_watched_actions,video_p25_watched_actions,video_p50_watched_actions,video_p75_watched_actions,video_p100_watched_actions,video_avg_time_watched_actions}',
    ].join(','),
    limit: '200',
  })

  const rows = (data.data || []).map((ad) => {
    const creative = ad.creative || {}
    const copy = extractCreativeCopy(creative)
    const insight = ad.insights?.data?.[0] || {}
    const actions = insight.actions || []
    const actionValues = insight.action_values || []
    return {
      ad_id: ad.id,
      campaign_id: ad.campaign_id || null,
      campaign_name: ad.campaign?.name || null,
      adset_name: ad.adset?.name || null,
      ad_name: ad.name,
      status: ad.status,
      spend: insight.spend ? Number(insight.spend) : 0,
      impressions: num(insight.impressions) || 0,
      reach: num(insight.reach) || 0,
      clicks: num(insight.clicks) || 0,
      ctr: insight.ctr ? Number(insight.ctr) : 0,
      cpm: insight.cpm ? Number(insight.cpm) : 0,
      purchases: findAction(actions, 'purchase') || findAction(actions, 'offsite_conversion.fb_pixel_purchase') || 0,
      purchase_value: findAction(actionValues, 'purchase') || findAction(actionValues, 'offsite_conversion.fb_pixel_purchase') || 0,
      add_to_carts: findAction(actions, 'add_to_cart') || 0,
      video_thruplays: findAction(insight.video_thruplay_watched_actions, 'video_view') || 0,
      video_p25: findAction(insight.video_p25_watched_actions, 'video_view') || 0,
      video_p50: findAction(insight.video_p50_watched_actions, 'video_view') || 0,
      video_p75: findAction(insight.video_p75_watched_actions, 'video_view') || 0,
      video_p100: findAction(insight.video_p100_watched_actions, 'video_view') || 0,
      video_avg_watch_sec: findAction(insight.video_avg_time_watched_actions, 'video_view') || 0,
      thumbnail_url: creative.thumbnail_url || creative.image_url || null,
      body_text: copy.bodyText,
      headline: copy.headline,
      description: copy.description,
      updated_at: new Date().toISOString(),
    }
  })

  await upsert('dr_spine_meta_ads', rows, 'ad_id')
  await deleteStale('dr_spine_meta_ads', 'ad_id', rows.map((r) => r.ad_id))
  console.log(`  ${rows.length} ads synced`)
}

// Account-level spend broken down by calendar day — separate from syncAds()
// above, which only gives a rolling last-30-days window per ad. This is what
// powers the dashboard's Accounting page: daily rows so any custom date
// range (not just full months) can total ad spend exactly.
async function syncDailySpend() {
  console.log('Syncing daily ad spend…')
  const since = '2025-01-01'
  const until = new Date().toISOString().slice(0, 10)
  const periods = await metaGetAll(`/act_${AD_ACCOUNT_ID}/insights`, TOKEN, {
    fields: 'spend,impressions,clicks,actions,action_values',
    time_increment: '1',
    time_range: JSON.stringify({ since, until }),
    level: 'account',
    limit: '500',
  })

  const rows = periods.map((period) => ({
    date: period.date_start,
    spend: period.spend ? Number(period.spend) : 0,
    impressions: num(period.impressions) || 0,
    clicks: num(period.clicks) || 0,
    purchases: findAction(period.actions, 'purchase') || findAction(period.actions, 'offsite_conversion.fb_pixel_purchase') || 0,
    purchase_value: findAction(period.action_values, 'purchase') || findAction(period.action_values, 'offsite_conversion.fb_pixel_purchase') || 0,
    updated_at: new Date().toISOString(),
  }))

  await upsert('dr_spine_meta_daily', rows, 'date')
  console.log(`  ${rows.length} days synced`)
}

async function getPageToken() {
  const data = await metaGet('/me/accounts', TOKEN, { fields: 'id,name,access_token' })
  const page = (data.data || []).find((p) => p.id === PAGE_ID)
  return page ? page.access_token : TOKEN
}

async function syncLeads(pageToken) {
  console.log('Syncing lead forms…')
  const forms = await metaGet(`/${PAGE_ID}/leadgen_forms`, pageToken, { fields: 'id,name' }).catch(() => ({ data: [] }))
  let total = 0

  for (const form of forms.data || []) {
    const leads = await metaGet(`/${form.id}/leads`, pageToken, {
      fields: 'id,created_time,field_data,ad_name,campaign_name',
      limit: '200',
    }).catch(() => ({ data: [] }))

    const rows = (leads.data || []).map((lead) => {
      const fields = {}
      ;(lead.field_data || []).forEach((f) => {
        fields[f.name] = (f.values || []).join(', ')
      })
      return {
        lead_id: lead.id,
        full_name: fields.full_name || fields.name || null,
        phone: fields.phone_number || fields.phone || null,
        email: fields.email || null,
        campaign_name: lead.campaign_name || null,
        ad_name: lead.ad_name || null,
        form_id: form.id,
        field_data: lead.field_data || [],
        created_time: lead.created_time || null,
        synced_at: new Date().toISOString(),
      }
    })

    await upsert('dr_spine_meta_leads', rows, 'lead_id')
    total += rows.length
  }
  console.log(`  ${total} leads synced across ${forms.data?.length || 0} forms`)
}

async function syncPosts(pageToken) {
  console.log('Syncing Page + Instagram posts…')
  const rows = []

  // Note: 'likes.summary(true)' and 'comments.summary(true)' need Meta App
  // Review for the "Page Public Content Access" feature — without it the
  // whole request errors out, so they're left off. 'shares' works fine.
  // Likes/comments show as 0 here until that review is done; nothing else
  // is affected.
  const fbPosts = await metaGet(`/${PAGE_ID}/posts`, pageToken, {
    fields: 'id,message,full_picture,permalink_url,created_time,shares',
    limit: '25',
  }).catch(() => ({ data: [] }))

  ;(fbPosts.data || []).forEach((p) => {
    rows.push({
      post_id: p.id,
      platform: 'facebook',
      message: p.message || null,
      full_picture: p.full_picture || null,
      permalink: p.permalink_url || null,
      post_type: 'post',
      likes: 0,
      comments: 0,
      shares: p.shares?.count || 0,
      created_time: p.created_time || null,
      synced_at: new Date().toISOString(),
    })
  })

  const pageInfo = await metaGet(`/${PAGE_ID}`, pageToken, { fields: 'instagram_business_account' }).catch(() => ({}))
  const igId = pageInfo.instagram_business_account?.id
  if (igId) {
    const igMedia = await metaGet(`/${igId}/media`, pageToken, {
      fields: 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
      limit: '25',
    }).catch(() => ({ data: [] }))

    ;(igMedia.data || []).forEach((m) => {
      rows.push({
        post_id: m.id,
        platform: 'instagram',
        message: m.caption || null,
        full_picture: m.thumbnail_url || m.media_url || null,
        permalink: m.permalink || null,
        post_type: m.media_type || 'post',
        likes: m.like_count || 0,
        comments: m.comments_count || 0,
        shares: 0,
        created_time: m.timestamp || null,
        synced_at: new Date().toISOString(),
      })
    })
  }

  await upsert('dr_spine_meta_posts', rows, 'post_id')
  console.log(`  ${rows.length} posts synced`)
}

async function main() {
  await syncAds()
  await syncDailySpend()
  const pageToken = await getPageToken()
  await syncLeads(pageToken)
  await syncPosts(pageToken)
  console.log('Done.')
}

main().catch((err) => {
  console.error('Sync failed:', err.message)
  process.exit(1)
})
