import { createServer } from 'node:http'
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
const apiProxy = createProxyMiddleware({
  target: API_PROXY_TARGET,
  changeOrigin: true,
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
    apiProxy(req, res)
    return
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
  console.log(`Frontend server listening on ${PORT}`)
  console.log(`Proxying API requests to: ${API_PROXY_TARGET}`)
})

server.on('error', (error) => {
  console.error('Server error:', error)
  process.exit(1)
})

export { server }
