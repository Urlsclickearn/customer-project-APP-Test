import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { createServer, get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { createProxyMiddleware } from 'http-proxy-middleware'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { dirname, extname, join, normalize, relative, isAbsolute } from 'node:path'
import { readFile, stat } from 'node:fs/promises'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const PORT = process.env.PORT || 3000
// Set VITE_API_PROXY_TARGET to override the local backend.
const API_PROXY_TARGET = process.env.VITE_API_PROXY_TARGET || 'http://localhost:5000'
const DIST_DIR = join(__dirname, 'dist')
const MAX_STATIC_CACHE_BYTES = 24 * 1024 * 1024
const staticFileCache = new Map()
const pendingStaticReads = new Map()
let staticFileCacheBytes = 0
const compressedStaticCache = new Map()
const pendingStaticCompressions = new Map()
let compressedStaticCacheBytes = 0
const gzipAsync = promisify(gzip)

const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function touchAsset(cache, filePath) {
  const value = cache.get(filePath)
  cache.delete(filePath)
  cache.set(filePath, value)
  return value
}

async function readStaticFile(filePath, isHtml) {
  if (!isHtml && staticFileCache.has(filePath)) return touchAsset(staticFileCache, filePath)
  let pending = pendingStaticReads.get(filePath)
  if (!pending) {
    pending = readFile(filePath).then(contents => {
      if (!isHtml && contents.length <= MAX_STATIC_CACHE_BYTES) {
        while (staticFileCacheBytes + contents.length > MAX_STATIC_CACHE_BYTES && staticFileCache.size) {
          const oldestPath = staticFileCache.keys().next().value
          staticFileCacheBytes -= staticFileCache.get(oldestPath).length
          staticFileCache.delete(oldestPath)
        }
        staticFileCache.set(filePath, contents)
        staticFileCacheBytes += contents.length
      }
      return contents
    }).finally(() => {
      if (pendingStaticReads.get(filePath) === pending) pendingStaticReads.delete(filePath)
    })
    pendingStaticReads.set(filePath, pending)
  }
  return pending
}

async function gzipStaticFile(filePath, contents) {
  if (compressedStaticCache.has(filePath)) return touchAsset(compressedStaticCache, filePath)
  let pending = pendingStaticCompressions.get(filePath)
  if (!pending) {
    pending = gzipAsync(contents).then(compressed => {
      if (compressed.length <= MAX_STATIC_CACHE_BYTES) {
        while (compressedStaticCacheBytes + compressed.length > MAX_STATIC_CACHE_BYTES && compressedStaticCache.size) {
          const oldestPath = compressedStaticCache.keys().next().value
          compressedStaticCacheBytes -= compressedStaticCache.get(oldestPath).length
          compressedStaticCache.delete(oldestPath)
        }
        compressedStaticCache.set(filePath, compressed)
        compressedStaticCacheBytes += compressed.length
      }
      return compressed
    }).finally(() => {
      if (pendingStaticCompressions.get(filePath) === pending) pendingStaticCompressions.delete(filePath)
    })
    pendingStaticCompressions.set(filePath, pending)
  }
  return pending
}

async function serveFile(req, res, filePath) {
  const contentType = MIME_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream'
  const isHtml = extname(filePath).toLowerCase() === '.html'
  try {
    const contents = await readStaticFile(filePath, isHtml)
    if (res.destroyed) return
    const acceptsGzip = String(req.headers['accept-encoding'] || '').split(',').some(value => {
      const [encoding, ...parameters] = value.trim().toLowerCase().split(';')
      const quality = parameters.map(parameter => parameter.trim()).find(parameter => parameter.startsWith('q='))
      return encoding === 'gzip' && (!quality || Number(quality.slice(2)) > 0)
    })
    const compressible = /^(text\/|application\/(javascript|json|xml))/.test(contentType) || contentType.includes('svg+xml')
    const compressed = acceptsGzip && compressible && contents.length >= 1024
      ? await gzipStaticFile(filePath, contents)
      : null
    if (res.destroyed) return
    res.writeHead(200, {
      'Content-Type': contentType,
      // Always revalidate the SPA entry point so a new deployment cannot keep
      // loading an older hashed JavaScript bundle from the browser cache.
      'Cache-Control': isHtml ? 'no-cache, no-store, must-revalidate' : 'public, max-age=31536000, immutable',
      ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      ...(compressed ? { 'Content-Encoding': 'gzip' } : {}),
      'Content-Length': (compressed || contents).length,
    })
    res.end(compressed || contents)
  } catch {
    if (!res.destroyed && !res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not Found')
    }
  }
}

// Create a proxy middleware for API calls
let lastWrite = Date.now()
let floor = lastWrite
let workItemsStamp = 0
// Fixed ASCII key length and a hard entry cap. Eviction advances the lower
// bound so even an idle backend cannot resurrect an evicted project's data.
const stamps = new Map()
function projectKey(value) {
  return typeof value === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(value) ? value.toUpperCase() : ''
}
function minFresh(id) {
  return id ? Math.max(floor, stamps.get(id) || 0) : lastWrite
}
// Only public, read-only JSON representations are eligible. Store the upstream
// bytes as delivered (including gzip), never decode and recompress them.
const entries = new Map(), flights = new Map()
// Pending keys only. Response buffers still have independent 8/32 MiB caps.
const maxFlights = 512
let atCapacity = 0, unshareable = 0, excluded = 0, peakFlights = 0
const capacity = 32 * 1024 * 1024
let retained = 0, reserved = 0
function cacheSeconds(req) {
  const h = req.headers
  if (req.method !== 'GET' || req.url.length > 2048 || h.authorization || h.cookie ||
      h.range || h['if-none-match'] || h['if-modified-since'] || h['x-user-id'] || h['x-user-email'] || h['x-user-name'] || h['x-forwarded-user'] ||
      h['transfer-encoding'] || Number(h['content-length']) > 0 ||
      /no-store|no-cache|max-age\s*=\s*0/i.test(h['cache-control'] || h.pragma || '')) return 0
  const url = new URL(req.url, 'http://localhost')
  const q = url.searchParams
  if (url.pathname !== req.url.split('?')[0] || q.has('refresh')) return 0
  switch (url.pathname) {
    case '/api/projects/recent': return !q.size || (q.size === 1 && q.get('summary') === 'true') ? 120 : 0
    case '/api/projects/workforce': return !q.size || (q.size === 1 && q.get('includeSbu') === 'true') ? 180 : 0
    case '/api/projects/master-data': return !q.size ? 300 : 0
    case '/api/projects/demand-options': return q.size === 1 && ['expense','service'].includes(q.get('type')) ? 300 : 0
    case '/api/projects/workspace':
      return q.get('projectId') && (q.size === 1 || (q.size === 2 && ['1','core'].includes(q.get('context')))) ? 180 : 0
    case '/api/work-packages/details': return q.get('projectId') && q.get('workPackageId') && q.get('workPackageName') &&
      [...q.keys()].every(k => ['projectId','workPackageId','workPackageName','workPackageType'].includes(k)) ? 10 : 0
    default: return 0
  }
}

// Only the full, read-only rate lookup may use this cache. Keep the exact
// request bytes (including all dates and flags) for forwarding on a miss.
const rateEntries = new Map()
let rateReaders = 0
function isRateRead(req) {
  return req.method === 'POST' && (req.url === '/api/demands/cost-rate' || req.url === '/api/demands/revenue-rates')
}

function isBudgetRead(req) {
  return req.method === 'POST' && req.url === '/api/work-packages/budget-read'
}

async function prepareRate(req) {
  const h = req.headers
  const n = Number(h['content-length'])
  if (!(isRateRead(req) || isBudgetRead(req)) ||
      !Number.isInteger(n) || n < 1 || n > 8192 || rateReaders >= 128 ||
      !/^application\/json(?:;|$)/i.test(h['content-type'] || '') ||
      h['content-encoding'] || h['transfer-encoding'] || h.authorization ||
      h.cookie || h['x-forwarded-user'] || h['x-user-id'] || h['x-user-email'] || h['x-user-name'] ||
      /no-store|no-cache|max-age\s*=\s*0/i.test(h['cache-control'] || h.pragma || '')) return req
  rateReaders++
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const copy = Object.assign(Readable.from([body]), {
      headers: { ...h }, socket: req.socket, connection: req.socket,
      method: req.method, url: req.url, httpVersion: req.httpVersion
    })
    let payload
    try { payload = JSON.parse(body.toString()) } catch { return copy }
    if (isBudgetRead(req)) {
      // Only ordinary summary batches opt in. Billing exports still read fresh.
      const project = projectKey(payload?.projectId)
      const rows = payload?.packages
      if (project && typeof payload.summaryCurrency === 'string' &&
          Array.isArray(rows) && rows.length && rows.length <= 10 &&
          rows.every(p => typeof p?.id === 'string' && p.id.trim() && typeof p.name === 'string' &&
            p.name.trim() && typeof p.type === 'string')) {
        copy.projectKey = project
        copy.budgetRows = rows.length
        copy.budgetKey = createHash('sha256').update(body).digest('hex')
      }
      return copy
    }
    const revenue = req.url === '/api/demands/revenue-rates'
    const eligible = revenue
      ? payload?.projectId && payload.customer && (payload.salesOrganization || payload.onlyTable507 === true) &&
        payload.workPackageStartDate && payload.workPackageEndDate && Array.isArray(payload.rows) &&
        payload.rows.length && payload.rows.every(row => row?.workPackage && row.type)
      : payload?.includeStandardCost === true && payload.projectId && payload.workPackageId &&
        payload.workPackageStartDate && payload.workPackageEndDate && payload.companyCode &&
        payload.activityType && payload.deliveryServiceOrg
    if (eligible && projectKey(payload.projectId)) {
      if (revenue) {
        copy.rateRows = payload.rows.length
        // The backend skips these rows before SAP lookup. A null for any
        // other material could be a partial failure, not a confirmed miss.
        copy.skippedRates = payload.rows.map(row => row.billable === false ||
          row.material == null || (typeof row.material === 'string' && !row.material.trim()))
      }
      copy.projectKey = projectKey(payload.projectId)
      copy.rateKey = createHash('sha256').update(body).digest('hex')
    }
    return copy
  } finally { rateReaders-- }
}

function invalidate(id = '') {
  lastWrite = Math.max(Date.now(), lastWrite + 1)
  if (!id) {
    floor = lastWrite
    stamps.clear()
  } else {
    stamps.delete(id)
    if (stamps.size >= 2048) {
      const first = stamps.keys().next().value
      floor = Math.max(floor, stamps.get(first))
      stamps.delete(first)
    }
    stamps.set(id, lastWrite)
  }
  for (const [key, item] of entries) if (!id || (!item.directory && (!item.project || item.project === id))) drop(key)
  for (const [key, item] of rateEntries) if (!id || !item.project || item.project === id) rateEntries.delete(key)
  for (const job of flights.values()) if (!id || (!job.directory && (!job.project || job.project === id))) job.finish(null)
}

// Only repeat hits qualify. Consume a nomination once, never warm idle projects.
const hot = new Map()
const summaryPath = '/api/projects/recent?summary=true'
const warmKey = JSON.stringify([summaryPath, null, 'gzip', null])
let summaryDue = Infinity
let summaryAttempts = 0
function scheduleSummary(when) {
  summaryDue = when
  summaryAttempts = 0
}
let refreshing = false
function nominate(key, item) {
  if (key === warmKey) {
    if (summaryDue === Infinity) scheduleSummary(item.until - 30000)
    return
  }
  if ((!item.summary && (!item.workspace || !item.project)) || key.length > 4096) return
  hot.delete(item.project)
  if (hot.size >= 10) hot.delete(hot.keys().next().value)
  hot.set(item.project, key)
}
async function refreshHot() {
  if (refreshing) return
  const due = Date.now() >= summaryDue
  if (!due && (flights.size || reserved)) return
  for (const [project, key] of due ? [['', warmKey]] : hot) {
    if (flights.has(key) || flights.size >= maxFlights) return
    const old = entries.get(key)
    const left = old ? old.until - Date.now() : 0
    if (due) {
      summaryDue = Infinity
      if (old && left > 30000) { scheduleSummary(old.until - 30000); return }
    } else {
      if (left > 30000) continue
      hot.delete(project)
      if (!old || left < 10000 || old.stamp !== minFresh(project)) continue
    }
    const stamp = minFresh(project)
    refreshing = true
    try {
      const [path,,encoding,language] = JSON.parse(key)
      const target = new URL(path, API_PROXY_TARGET)
      if (target.origin !== new URL(API_PROXY_TARGET).origin) return
      const headers = { 'x-cpm-background':'1', 'x-min-fresh-ts':String(stamp),
        'x-project-write-time':String(lastWrite), 'x-work-items-ts':String(workItemsStamp), 'x-read-project':project }
      if (encoding) headers['accept-encoding'] = encoding
      if (language) headers['accept-language'] = language
      await new Promise(resolve => {
        let finish
        const result = new Promise(done => { finish = done })
        const job = { key, project, stamp, previous:old, workspace:!!old?.workspace,
          overview:due || old.summary, seconds:due || old.summary ? 120 : 180, result,
          finish(value) { if (flights.get(key) === job) flights.delete(key); finish(value) } }
        flights.set(key, job)
        try {
          const read = target.protocol === 'https:' ? httpsGet : httpGet
          read(target, { headers, signal:AbortSignal.timeout(9000) }, upstream => {
            capture(upstream, { flight:job, url:path })
            upstream.resume()
          }).once('error', () => job.finish(null)).once('close', () => { job.finish(null); resolve() })
        } catch { job.finish(null); resolve() }
      })
    } finally {
      refreshing = false
      if (due && stamp === minFresh(project)) {
        const current = entries.get(key)
        if (current && current !== old) scheduleSummary(current.until - 30000)
        else if (++summaryAttempts < 3) summaryDue = Date.now() + 6000
      }
    }
    return
  }
}
setInterval(() => refreshHot().catch(() => {}), 3000).unref()

function drop(key) {
  const item = entries.get(key)
  if (item) retained -= item.body.length
  entries.delete(key)
}

function replay(res, item, state) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(200, { ...item.headers, 'X-FE-Cache': state })
  res.end(item.body)
}

function capture(upstream, req) {
  const completeBudget = upstream.headers['x-cpm-budget-complete']
  delete upstream.headers['x-cpm-budget-complete']
  const confirmedMissing = upstream.headers['x-cpm-rate-miss']
  delete upstream.headers['x-cpm-rate-miss']
  if (req.isMutation && upstream.headers['x-work-items-changed'] === '1') {
    workItemsStamp = Math.max(Date.now(), workItemsStamp + 1)
    // Available work items are shared by detail responses of every project.
    for (const [key, entry] of entries) if (entry.detail) drop(key)
    for (const job of flights.values()) if (job.detail) job.finish(null)
  }
  delete upstream.headers['x-work-items-changed']
  if (req.isMutation && upstream.statusCode >= 200 && upstream.statusCode < 300) {
    invalidate(projectKey(upstream.headers['x-written-project']))
  }
  delete upstream.headers['x-written-project']
  const job = req.flight
  if (job && job.stamp !== (job.directory ? floor : minFresh(job.project))) return job.finish(null)
  if (!job) {
    if (req.method === 'GET' && req.url.startsWith('/api/projects/master-data?') && upstream.statusCode === 200 &&
        /[?&](?:refresh|fresh)=(true|1)(&|$)/i.test(req.url)) {
      upstream.once('end', invalidate)
    }
    return
  }
  if (req.budgetKey && completeBudget !== String(req.budgetRows)) return job.finish(null)
  const h = upstream.headers
  const n = Number(h['content-length'])
  if (upstream.statusCode !== 200 || !Number.isSafeInteger(n) || n < 1 || n > 4 * 1024 * 1024 ||
      n + reserved > 8 * 1024 * 1024 || !/^application\/json/i.test(h['content-type'] || '') ||
      h['set-cookie'] || h['cache-control'] || (h.vary && h.vary.toLowerCase() !== 'accept-encoding')) {
    job.finish(null)
    return
  }
  reserved += n
  const body = Buffer.allocUnsafe(n)
  let offset = 0
  upstream.on('data', chunk => {
    if (offset + chunk.length <= n) chunk.copy(body, offset)
    offset += chunk.length
  })
  upstream.once('close', () => { reserved -= n })
  upstream.once('error', () => job.finish(null))
  upstream.once('end', () => {
    if (offset !== n || !upstream.complete || flights.get(job.key) !== job) return job.finish(null)
    const headers = {}
    for (const k of ['content-type','content-length','content-encoding','vary','access-control-allow-origin','access-control-allow-headers','access-control-allow-methods']) {
      if (h[k]) headers[k] = h[k]
    }
    if ((job.overview || job.workspace) && h.etag) headers.etag = h.etag
    if (job.stamp !== (job.directory ? floor : minFresh(job.project))) return job.finish(null)
    if (job.previous) {
      if (entries.get(job.key) !== job.previous) return job.finish(null)
      drop(job.key)
    }
    const item = { workspace:job.workspace, directory:job.directory, detail: job.detail, project: job.project, stamp: job.stamp, body, headers, until: Date.now() + job.seconds * 1000 }
    if (req.rateKey) {
      // Only the backend can distinguish an exhaustive miss from an incomplete lookup.
      // At most 128 x 4 KiB, independently of the GET cache.
      if (n > 4096 || h['content-encoding']) return job.finish(null)
      try {
        const rate = JSON.parse(body.toString())
        if (confirmedMissing) {
          const missing = req.rateRows
            ? confirmedMissing === 'revenue' && Array.isArray(rate.rates) &&
              rate.rates.length === req.rateRows && rate.rates.every(row => row === null)
            : confirmedMissing === 'cost' && rate.costPerHour === null && rate.standardCost?.costPerHour === null
          if (!missing) return job.finish(null)
          item.until = Date.now() + 60000
        } else if (req.rateRows) {
          if (!Array.isArray(rate.rates) || rate.rates.length !== req.rateRows ||
              rate.rates.some((row, i) => row === null ? !req.skippedRates[i] :
                !Number.isFinite(row?.rate) || !Number.isFinite(row.unitRate) ||
                typeof row.currency !== 'string' || !row.currency.trim())) return job.finish(null)
          if (rate.rates.includes(null)) {
            if (rate.rates.every(row => row === null)) return job.finish(null)
            item.until = Date.now() + 60000
          }
        } else if (rate.costPerHour == null || !Object.hasOwn(rate.standardCost ?? {}, 'costPerHour')) return job.finish(null)
      } catch { return job.finish(null) }
      if (rateEntries.size >= 128) rateEntries.delete(rateEntries.keys().next().value)
      rateEntries.set(job.key, item)
      return job.finish(item)
    }
    while (entries.size >= 256 || retained + n > capacity) drop(entries.keys().next().value)
    item.summary = job.overview && (job.previous?.summary || req.url === '/api/projects/recent?summary=true')
    entries.set(job.key, item)
    if (item.summary && !job.previous) nominate(job.key, item)
    retained += n
    job.finish(item)
  })
}

async function proxyRead(req, res) {
  const url = new URL(req.url, 'http://localhost')
  const overview = url.pathname === '/api/projects/recent'
  const project = req.projectKey || projectKey(url.searchParams.get('projectId'))
  const workspace = url.pathname === '/api/projects/workspace'
  const directory = url.pathname === '/api/projects/workforce'
  if ((req.rateKey || req.budgetKey) && project) {
    const minimum = Number(req.headers['x-min-fresh-ts'])
    if (Number.isSafeInteger(minimum) && minimum > minFresh(project) && minimum <= Date.now()) invalidate(project)
  }
  const stamp = directory ? floor : minFresh(project)
  delete req.headers['x-cpm-background']
  res.setHeader('X-FE-Cache', 'BYPASS')
  const validator = overview || workspace ? req.headers['x-cpm-validator'] || req.headers['if-none-match'] : undefined
  const preferFull = overview && req.headers['x-cpm-prefer-full'] === '1'
  delete req.headers['x-cpm-validator']
  delete req.headers['x-cpm-prefer-full']
  if ((workspace || overview) && !req.headers.authorization && !req.headers.cookie) delete req.headers['if-none-match']
  const respond = (item, state) => {
    if (validator && item.headers.etag === validator && item.stamp === minFresh(project)) {
      res.writeHead(304, { ETag: validator, Vary: 'Accept-Encoding', 'X-FE-Cache': state })
      return res.end()
    }
    return replay(res, item, state)
  }
  const seconds = req.rateKey ? 300 : req.budgetKey ? 180 : cacheSeconds(req)
  if (!seconds) excluded++
  if (seconds) {
    // Public summary has no language-dependent fields. Only reuse gzip for
    // clients explicitly accepting it. Capture rejects non-encoding Vary.
    const key = req.url === summaryPath && /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'] || '')
      ? warmKey : JSON.stringify([req.url, req.rateKey || req.budgetKey, req.headers['accept-encoding'], req.headers['accept-language']])
    const store = req.rateKey ? rateEntries : entries
    if (preferFull && req.url === '/api/projects/recent?summary=true') {
      const full = store.get(JSON.stringify(['/api/projects/recent', null, req.headers['accept-encoding'], req.headers['accept-language']]))
      if (full && full.stamp === stamp && full.until > Date.now()) {
        res.setHeader('X-CPM-Full', '1')
        return replay(res, full, 'HIT')
      }
    }
    const hit = store.get(key)
    if (hit && hit.stamp === stamp && hit.until > Date.now()) {
      store.delete(key)
      store.set(key, hit)
      nominate(key, hit)
      return respond(hit, 'HIT')
    }
    if (hit) { if (req.rateKey) store.delete(key); else drop(key) }
    const pending = flights.get(key)
    if (pending) {
      const item = await pending.result
      if (res.destroyed) return
      if (pending.stamp !== (directory ? floor : minFresh(project))) return proxyRead(req, res)
      if (item && item.until > Date.now()) return respond(item, 'COALESCE')
      // Rejoin a replacement flight when a disconnected leader released
      // the old one. A no-store result must still bypass shared storage.
      if (pending.disconnected || flights.has(key)) return proxyRead(req, res)
      unshareable++
    } else if (flights.size >= maxFlights) {
      atCapacity++
    } else {
      let resolve
      const result = new Promise(done => { resolve = done })
      const job = { key, seconds, project, overview, workspace, directory, stamp, detail: !!req.budgetKey || url.pathname === '/api/work-packages/details', result, finish(item) {
        if (flights.get(key) === job) flights.delete(key)
        resolve(item)
      } }
      flights.set(key, job)
      peakFlights = Math.max(peakFlights, flights.size)
      req.flight = job
      res.once('close', () => {
        if (flights.get(key) === job) {
          job.disconnected = !res.writableFinished
          job.finish(null)
        }
      })
      res.setHeader('X-FE-Cache', 'MISS')
    }
  }
  req.headers['x-project-write-time'] = String(lastWrite)
  req.headers['x-min-fresh-ts'] = String(stamp)
  req.headers['x-work-items-ts'] = String(workItemsStamp)
  req.headers['x-read-project'] = project
  return apiProxy(req, res)
}

setInterval(() => {
  console.log(JSON.stringify({event:'fe_memory', atCapacity, unshareable, excluded, peakFlights, rssMiB: Math.ceil(process.memoryUsage.rss()/1048576),
  cachedMiB: Math.ceil(retained/1048576), flights: flights.size }))
  atCapacity = unshareable = excluded = 0
  peakFlights = flights.size
}, 5000).unref()

const apiProxy = createProxyMiddleware({
  target: API_PROXY_TARGET,
  changeOrigin: true,
  onProxyRes: capture,
  pathRewrite: {
    '^/api/': '/api/',
  },
})

// Create HTTP server
async function handleRequest(req, res) {
  // Handle API requests
  if (req.url.startsWith('/api/')) {
    if (req.method === 'POST' && req.url.split('?')[0] === '/api/projects') {
      const started = Date.now()
      const tag = req.headers['x-request-id']
      res.once('finish', () => {
        if (res.statusCode < 500) return
        const backendId = res.getHeader('x-request-id')
        console.warn(JSON.stringify({
          event: 'project_proxy_failure', status: res.statusCode, durationMs: Date.now() - started,
          testClient: /^CREATE-[0-9]{3}$/.test(tag) ? tag : undefined,
          backendId: /^[a-z0-9]{6,12}$/.test(backendId || '') ? backendId : null,
        }))
      })
    }
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) && !(req.method === 'POST' &&
        ['/api/work-packages/budget-read', '/api/demands/cost-rate', '/api/demands/revenue-rates'].includes(req.url.split('?')[0]))) {
      req.isMutation = true
    }
    if (isRateRead(req) || isBudgetRead(req)) {
      try { req = await prepareRate(req) }
      catch { if (!res.destroyed) res.writeHead(400).end(); return }
    }
    return proxyRead(req, res)
  }

  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    const requestedPath = normalize(join(DIST_DIR, pathname))
    const relativePath = relative(DIST_DIR, requestedPath)
    const isInsideDist = relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath))

    if (isInsideDist) {
      try {
        if ((await stat(requestedPath)).isFile()) {
          void serveFile(req, res, requestedPath)
          return
        }
      } catch {
        // Missing files use the SPA entry point below.
      }
    }

    // SPA fallback for client-side routes.
    void serveFile(req, res, join(DIST_DIR, 'index.html'))
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
  }
}

const server = createServer((req, res) => { void handleRequest(req, res) })

server.listen(PORT, '0.0.0.0', () => {
  if (process.env.CF_INSTANCE_INDEX != null) {
    const startupStamp = lastWrite
    setImmediate(() => {
      if (lastWrite !== startupStamp || entries.has(warmKey) || flights.has(warmKey)) return
      scheduleSummary(Date.now())
      void refreshHot().catch(() => {})
    })
  }
  console.log(`Frontend server listening on ${PORT}`)
  console.log("API proxy configured")
})

server.on('error', (error) => {
  console.error('Server error:', error)
  process.exit(1)
})

export { server }
