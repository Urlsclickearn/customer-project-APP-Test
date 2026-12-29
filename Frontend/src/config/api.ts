// Keep API calls on /api; the Vite or production server proxy selects the backend target.
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api'

const reads = new Map<string, { json: string; until: number }>()
let size = 0, generation = 0, pauseUntil = 0
const capacity = 3 * 1024 * 1024
const speculative = new WeakSet<AbortSignal>()
const packageIntents = new WeakSet<AbortSignal>()
let intent: { target: EventTarget; controller: AbortController; timer: number; claimed: boolean } | undefined
let busy = false
function cancelIntent() {
  if (!intent) return
  window.clearTimeout(intent.timer)
  if (!intent.claimed) intent.controller.abort()
  intent = undefined
}
if (typeof window !== 'undefined') {
  window.addEventListener('scroll', () => {
    pauseUntil = Math.max(pauseUntil, performance.now() + 200)
    cancelIntent()
  }, true)
  window.addEventListener('blur', cancelIntent)
}
export function intentHandlers(load: (signal: AbortSignal) => Promise<unknown>, packageRow = false) {
  const enter = ({ currentTarget }: { currentTarget: EventTarget }) => {
    if (intent?.target === currentTarget) return
    cancelIntent()
    if (document.hidden || (!packageRow && performance.now() < pauseUntil)) return
    const controller = new AbortController()
    speculative.add(controller.signal)
    const timer = window.setTimeout(async () => {
      if (controller.signal.aborted || intent?.controller !== controller || busy || document.hidden ||
          (!packageRow && (activeApiRequests || performance.now() < pauseUntil))) return
      if (packageRow) {
        if (!(currentTarget instanceof HTMLElement) || !currentTarget.isConnected || !currentTarget.offsetWidth) return
        intent.claimed = true
        packageIntents.add(controller.signal)
      }
      busy = true
      try { await load(controller.signal) }
      catch { if (!controller.signal.aborted) pauseUntil = performance.now() + 30000 }
      finally { busy = false }
    }, packageRow ? 135 : 375)
    intent = { target: currentTarget, controller, timer, claimed: false }
  }
  const leave = ({ currentTarget }: { currentTarget: EventTarget }) => {
    if (intent?.target === currentTarget) cancelIntent()
  }
  const claim = ({ currentTarget }: { currentTarget: EventTarget }) => {
    if (intent?.target === currentTarget) {
      window.clearTimeout(intent.timer)
      intent.claimed = true
    }
  }
  return { onClickCapture: claim, onMouseEnter: enter, onFocus: enter, onMouseLeave: leave, onBlur: leave }
}
export const readGeneration = () => generation
function clearReads() {
  if (typeof window !== 'undefined') delete window.__cpmSummary
  generation++
  overviewCopies.clear()
  workspaceCopy = undefined
  reads.clear()
  pendingGetRequests.clear()
  coreRead = undefined
  size = 0
  cancelIntent()
}
const channel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('cpm-read-reset') : null
function clearAfterWrite() {
  clearReads()
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('cpm-budget-invalidated'))
}
if (channel) channel.onmessage = clearAfterWrite
export function invalidateReads() {
  clearAfterWrite()
  channel?.postMessage(1)
}
// Revalidate on navigation even when another browser owns the write.
let workspaceCopy: { path: string; tag: string; json: string } | undefined
const overviewCopies = new Map<string, { tag: string; json: string }>()
function lifetime(path: string) {
  if (path.includes('refresh=true')) return 0
  if (path === '/api/projects/recent' || path === '/api/projects/recent?summary=true') return 15000
  if (path.startsWith('/api/projects/workspace?') || path.startsWith('/api/work-packages/details?')) return 10000
  if (path === '/api/projects/master-data') return 600000
  if (path.split('?')[0] === '/api/projects/workforce') return 120000
  if (/^\/api\/projects\/demand-options\?type=(expense|service)$/.test(path)) return 300000
  return 0
}
function remember(key: string, value: unknown, ttl: number) {
  const json = JSON.stringify(value)
  if (!json || json.length * 2 > capacity) return
  while (reads.size && (reads.size >= 48 || size + json.length * 2 > capacity)) {
    const [old, entry] = reads.entries().next().value!
    reads.delete(old)
    size -= entry.json.length * 2
  }
  reads.set(key, { json, until: Date.now() + ttl })
  size += json.length * 2
}
function follow<T>(job: Promise<T>, signal?: AbortSignal | null) {
  if (!signal) return job
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    job.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

let activeApiRequests = 0
const apiRequestListeners = new Set<() => void>()
const owners = new WeakMap<Promise<unknown>, AbortSignal>()
const pendingGetRequests = new Map<string, Promise<unknown>>()
let coreRead: Promise<unknown> | undefined
const readerIds = new WeakMap<Function, number>()
let nextReaderId = 1

function updateActiveApiRequests(change: number) {
  activeApiRequests = Math.max(0, activeApiRequests + change)
  apiRequestListeners.forEach(listener => listener())
}

export function subscribeToApiRequests(listener: () => void) {
  apiRequestListeners.add(listener)
  return () => apiRequestListeners.delete(listener)
}

export function getActiveApiRequestCount() {
  return activeApiRequests
}

export function apiUrl(path: string): string {
  const base = API_BASE_URL.replace(/\/$/, '')
  const normalizedPath = path.startsWith('/') ? path : `/${path}`

  if (base.endsWith('/api') && normalizedPath.startsWith('/api/')) {
    return `${base}${normalizedPath.slice(4)}`
  }

  return `${base}${normalizedPath}`
}
export class ApiError extends Error {
  status: number
  details: unknown

  constructor(status: number, message: string, details: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.details = details
  }
}

const defaultReadResponse = (response: Response) => response.json()
const summaryPath = '/api/projects/recent?summary=true'
declare global {
  interface Window {
    __cpmSummary?: { url: string; pending: Promise<Response | undefined> }
  }
}

export function currentUserHeaders(): Record<string, string> {
  const userId = import.meta.env.VITE_CURRENT_USER_ID || localStorage.getItem('currentUserId') || 'INF_SD02'
  const userEmail = import.meta.env.VITE_CURRENT_USER_EMAIL || localStorage.getItem('currentUserEmail') || ''
  const userName = import.meta.env.VITE_CURRENT_USER_NAME || localStorage.getItem('currentUserName') || 'Avula Murali'

  return {
    'X-User-Id': userId,
    'X-User-Email': userEmail,
    'X-User-Name': userName,
  }
}

export async function request<T>(
  path: string,
  options: RequestInit = {},
	readResponse: (response: Response) => Promise<T> = defaultReadResponse,
): Promise<T> {
	const method = String(options.method || 'GET').toUpperCase()
	const lookup = method === 'POST' && typeof options.body === 'string' &&
		['/api/work-packages/budget-read', '/api/demands/cost-rate', '/api/demands/revenue-rates'].includes(path)
	const write = method !== 'GET' && !lookup
	if (write || path.includes('refresh=true')) clearReads()
	const epoch = generation
	const ttl = method === 'GET' && options.cache !== 'no-store' ? lifetime(path) : 0
	const background = !!options.signal && speculative.has(options.signal)
	options.signal?.throwIfAborted()
	const functionsRead = method === 'GET' && /^\/api\/work-packages\/[^/]+\/[^/]+\/functions$/.test(path)
	const canDeduplicate = lookup || method === 'GET' && (!options.signal || ttl > 0 || functionsRead) && !path.startsWith('/api/approvals')
	let readerId = readerIds.get(readResponse)
	if (!readerId) { readerId = nextReaderId++; readerIds.set(readResponse, readerId) }
	const requestKey = lookup ? JSON.stringify([method, path, options.body, options.headers, readerId]) : canDeduplicate ? `${apiUrl(path)}:${JSON.stringify(options.headers || {})}:${readerId}` : ''
	const cached = ttl ? reads.get(requestKey) : undefined
	const overview = path === '/api/projects/recent' || path === '/api/projects/recent?summary=true'
	const workspace = !!ttl && path.startsWith('/api/projects/workspace?') && path.endsWith('&context=core')
	const summary = ttl > 0 && path === summaryPath && readResponse === defaultReadResponse &&
		JSON.stringify(options.headers) === '{"X-CPM-Prefer-Full":"1"}' &&
		Object.keys(options).every(k => k === 'signal' || k === 'headers')
	const shared = functionsRead || summary || (ttl > 0 && !options.headers && (workspace || overview || path === '/api/projects/master-data' ||
		path.startsWith('/api/projects/workforce') || path.startsWith('/api/work-packages/details?')))
	if (shared && path === '/api/projects/master-data' && !options.signal) {
		// Let sibling mount effects register their core request in this turn.
		await Promise.resolve()
		const core = coreRead
		if (core && generation === epoch) {
			const data = await core.catch(() => null) as { masterData?: T } | null
			if (data?.masterData && generation === epoch) return structuredClone(data.masterData)
		}
	}
	// A single short handoff from hover to the mounted detail view. The
	// early click without a signal must leave it for the component to consume.
	const preview = !!options.signal && packageIntents.has(options.signal)
	const handoffKey = 'wp:' + requestKey
	const handoff = (functionsRead || workspace || (ttl && path.startsWith('/api/work-packages/details?'))) && reads.get(handoffKey)
	if (handoff) {
		if (handoff.until <= Date.now() || (!preview && options.signal)) {
			reads.delete(handoffKey)
			size -= handoff.json.length * 2
		}
		if (handoff.until > Date.now()) return JSON.parse(handoff.json) as T
	}
	const previous = overview ? overviewCopies.get(path) : workspace && workspaceCopy?.path === path ? workspaceCopy : undefined
	if (cached && !overview && !path.startsWith('/api/projects/workspace?') && !path.startsWith('/api/work-packages/details?')) {
		if (cached.until > Date.now()) return JSON.parse(cached.json) as T
		size -= cached.json.length * 2
		reads.delete(requestKey)
	}
	const existing = pendingGetRequests.get(requestKey)
	if (existing) {
		if (!background && intent && intent.controller.signal === owners.get(existing)) intent.claimed = true
		return follow(existing as Promise<T>, options.signal)
	}
	const started = performance.now()
	if (!background) updateActiveApiRequests(1)
	const operation = (async () => {
	try {
    const early = summary && !previous && window.__cpmSummary?.url === apiUrl(path) ? window.__cpmSummary.pending : undefined
    if (summary) delete window.__cpmSummary
    const prefetched = early ? await early : undefined
    const response = (epoch === generation && prefetched) || await fetch(apiUrl(path), { ...options, signal: method !== 'GET' || shared ? undefined : options.signal, priority: background ? 'low' : options.priority, headers: { 'Content-Type': 'application/json', ...(previous ? { 'X-CPM-Validator': previous.tag } : {}), ...options.headers } })
    if (response.status === 304 && previous && epoch === generation) {
      const value = JSON.parse(previous.json) as T
      if (preview) remember(handoffKey, value, 2000)
      return value
    }
    if (!response.ok || performance.now() - started > 2000) pauseUntil = performance.now() + 30000
    if (!response.ok) {
      let details: unknown = null
      let message = `Request failed (${response.status})`
      try {
        details = await response.clone().json()
        if (typeof details === 'object' && details && 'message' in details && typeof (details as { message?: unknown }).message === 'string') {
          message = (details as { message: string }).message
        }
      } catch {
        const text = await response.text().catch(() => '')
        if (text) message = text
      }
      throw new ApiError(response.status, message, details)
    }
    if (path.includes('/work-packages/details?') && path.includes('refresh=true') && response.headers.get('Cache-Control') === 'no-store') {
      throw new Error('SAP returned incomplete work package data. Verify the saved values before continuing.')
    }
    if (path === '/api/work-packages/budget-read' && response.headers.get('Cache-Control') === 'no-store') {
      // Let the existing detail fallback recover incomplete groups.
      throw new Error('Incomplete budget batch')
    }
    const value = await readResponse(response)
    if (preview && response.status === 200 && epoch === generation && !/no-store/i.test(response.headers.get('Cache-Control') || '')) {
      remember(handoffKey, value, 2000)
    }
    if (overview && response.headers.get('X-CPM-Full') === '1') return { ...value, complete: true }
    if (ttl && epoch === generation && response.headers.get('Cache-Control') !== 'no-store') {
      if (overview || workspace) {
        const tag = response.headers.get('ETag')
        const json = JSON.stringify(value)
        if (tag && json.length * 2 <= capacity / 2) {
          if (workspace) workspaceCopy = { path, tag, json }
          else overviewCopies.set(path, { tag, json })
        }
      } else if (!path.startsWith('/api/projects/workspace?') && !path.startsWith('/api/work-packages/details?')) remember(requestKey, value, ttl)
    }
    return value
  } finally {
    if (write) invalidateReads()
    if (!background) updateActiveApiRequests(-1)
  }
	})()
	if (requestKey) {
		pendingGetRequests.set(requestKey, operation)
		if (workspace && shared) {
			coreRead = operation
			void operation.finally(() => { if (coreRead === operation) coreRead = undefined }).catch(() => undefined)
		}
		if (method === 'GET' && options.signal && !shared) {
			if (background) owners.set(operation, options.signal)
			options.signal.addEventListener('abort', () => {
				if (pendingGetRequests.get(requestKey) === operation) pendingGetRequests.delete(requestKey)
			}, { once: true })
		}
		void operation.finally(() => { if (pendingGetRequests.get(requestKey) === operation) pendingGetRequests.delete(requestKey) }).catch(() => undefined)
	}
	return follow(operation, method === 'GET' ? options.signal : undefined)
}
