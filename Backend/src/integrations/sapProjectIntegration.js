import {
	ATTACHMENT_SERVICE_URL,
	ATTACHMENT_CONTENT_URL,
	COST_CENTER_URL,
	COMPANY_DATA_URL,
	PROFIT_CENTER_URL,
	PROFIT_CENTER_MASTER_URL,
	PROFIT_CENTER_COMPANY_ASSIGNMENT_URL,
	SERVICE_ORGANIZATION_COST_CENTER_URL,
	SERVICE_ORGANIZATION_TEXT_URL,
	SERVICE_ORGANIZATION_URL,
	SERVICE_COST_RATE_URL,
	CURRENCY_URL,
	EXCHANGE_RATE_URL,
	CUSTOMER_URL,
	CUSTOMER_DATA_URL,
	CUSTOMER_PAYMENT_TERMS_URL,
	PAYMENT_TERMS_CATALOG_URL,
	BUSINESS_PARTNER_URL,
	PROJECT_SET_URL,
	PROJECT_NATURE_SET_URL,
	PROJECT_ROLE_SET_URL,
	WORK_PACKAGE_SET_URL,
	WORK_PACKAGE_FUNCTION_SET_URL,
	WORK_ITEM_SET_URL,
	WORK_PACKAGE_ROLE_TYPES_URL,
	STAFFING_DATA_SET_URL,
	DEMAND_SET_URL,
	CUSTOMER_PROJECT_SALES_ORDER_URL,
	CUSTOMER_PROJECT_SALES_ORDER_ITEM_URL,
	CUSTOMER_PROJECT_BILLING_PLAN_ITEM_URL,
	BILLING_INSTRUCTIONS_ENTITY,
	WORK_PACKAGE_SERVICES_URL,
	PROJECT_DEMAND_ROLES_URL,
	PRICING_CONDITION_VALIDITY_URL,
	PRICING_CONDITION_RECORD_URL,
	SAP_CSRF_URL,
	WORKFORCE_SERVICE_URL,
	WORKFORCE_ENTITY_URL,
} from '../config/sapEndpoints.js'

const SAP_TIMEOUT_MS = Number(process.env.SAP_TIMEOUT_MS || 30000)
const positiveIntegerEnv = (name, fallback, minimum = 1) => {
	const value = Number(process.env[name])
	return Number.isFinite(value) && value >= minimum ? Math.floor(value) : fallback
}
const SAP_MAX_CONCURRENT_READS = Math.min(24, positiveIntegerEnv('SAP_MAX_CONCURRENT_READS', 12))
const SAP_MAX_QUEUED_READS = positiveIntegerEnv('SAP_MAX_QUEUED_READS', 4096)
const SAP_READ_QUEUE_TIMEOUT_MS = positiveIntegerEnv('SAP_READ_QUEUE_TIMEOUT_MS', 60000, 1000)
const SAP_MAX_CONCURRENT_WRITES = Math.min(8, positiveIntegerEnv('SAP_MAX_CONCURRENT_WRITES', 8))
const SAP_MAX_QUEUED_WRITES = positiveIntegerEnv('SAP_MAX_QUEUED_WRITES', 512)
const SAP_WRITE_QUEUE_TIMEOUT_MS = positiveIntegerEnv('SAP_WRITE_QUEUE_TIMEOUT_MS', 60000, 1000)
const SAP_MAX_QUEUED_WRITE_BYTES = positiveIntegerEnv('SAP_MAX_QUEUED_WRITE_BYTES', 32 * 1024 * 1024)
const SAP_CSRF_CACHE_TTL_MS = Number(process.env.SAP_CSRF_CACHE_TTL_MS || 5 * 60 * 1000)
const csrfCache = new Map()
const pendingProjectIdReads = new Map()
const lastGeneratedProjectIds = new Map()
let activeSapReads = 0
const sapReadWaiters = []
let activeSapWrites = 0
let queuedSapWriteBytes = 0
const sapWriteWaiters = []
let pendingWorkPackageWorkItems
export function detachWorkItemRead() { pendingWorkPackageWorkItems = undefined }
let timingSample = 0
export async function timeDependency(name, operation, state = 'read') {
	const started = performance.now()
	let ok = false
	try {
		const result = await operation()
		ok = true
		return result
	} finally {
		const ms = Math.round(performance.now() - started)
		if (!ok || ms >= 5 || state === 'read' || ++timingSample % 64 === 0)
			console.log(JSON.stringify({ event: 'dependency_ms', name, state, ms, ok }))
	}
}
let pendingBusinessPartners
let businessPartnerRetryAt = 0
export function masterDataCacheLifetime(ttl) {
	return businessPartnerRetryAt ? Math.max(0, Math.min(ttl, businessPartnerRetryAt - Date.now())) : ttl
}

// Only actual queued reads contribute to wait time. Keep local queue failures
// separate from throttling responses received over the wire (including retries).
function newReadStats() {
	return { queuedCount: 0, queuePeak: sapReadWaiters.length, waitSumMs: 0, waitMaxMs: 0,
		queueExpired: 0, sapAttempts: 0, sap429: 0, sap503: 0 }
}
let minute = newReadStats(), interval = newReadStats()
function recordWait(waiter, expired = false) {
	const elapsed = Math.round(performance.now() - waiter.enqueued)
	for (const stats of [minute, interval]) {
		stats.queuedCount++
		stats.waitSumMs += elapsed
		stats.waitMaxMs = Math.max(stats.waitMaxMs, elapsed)
		if (expired) stats.queueExpired++
	}
}
function recordAttempt(status) {
	for (const stats of [minute, interval]) {
		stats.sapAttempts++
		if (status === 429) stats.sap429++
		if (status === 503) stats.sap503++
	}
}
setInterval(() => {
	if (interval.sapAttempts || interval.queuedCount || sapReadWaiters.length) {
		console.log(JSON.stringify({ event: 'sap_window', ...interval, queuedReads: sapReadWaiters.length }))
	}
	interval = newReadStats()
}, 5000).unref()

export function queueMetrics(reset = false) {
	if (reset) {
		const stats = minute
		minute = newReadStats()
		return { ...queueMetrics(), ...stats, waitAvgMs: stats.queuedCount ? stats.waitSumMs / stats.queuedCount : 0 }
	}
	return { activeSapReads, queuedReads: sapReadWaiters.length, activeSapWrites, queuedWrites: sapWriteWaiters.length, queuedSapWriteBytes }
}

async function withSapWriteSlot(operation, bodyBytes = 0) {
	if (activeSapWrites < SAP_MAX_CONCURRENT_WRITES) {
		activeSapWrites += 1
	} else {
		if (sapWriteWaiters.length >= SAP_MAX_QUEUED_WRITES || queuedSapWriteBytes + bodyBytes > SAP_MAX_QUEUED_WRITE_BYTES) {
			const error = new Error('SAP write queue is full; the write was not submitted.')
			error.code = 'SAP_WRITE_QUEUE_FULL'
			error.status = 503
			throw error
		}
		await new Promise((resolve, reject) => {
			const waiter = { resolve, bodyBytes, timer: undefined }
			waiter.timer = setTimeout(() => {
				const index = sapWriteWaiters.indexOf(waiter)
				if (index < 0) return
				sapWriteWaiters.splice(index, 1)
				queuedSapWriteBytes -= bodyBytes
				const error = new Error('Timed out waiting for a SAP write slot; the write was not submitted.')
				error.code = 'SAP_WRITE_QUEUE_TIMEOUT'
				error.status = 503
				reject(error)
			}, SAP_WRITE_QUEUE_TIMEOUT_MS)
			waiter.timer.unref?.()
			queuedSapWriteBytes += bodyBytes
			sapWriteWaiters.push(waiter)
		})
	}
	try { return await operation() }
	finally {
		const next = sapWriteWaiters.shift()
		if (next) {
			clearTimeout(next.timer)
			queuedSapWriteBytes -= next.bodyBytes
			next.resolve()
		} else {
			activeSapWrites -= 1
		}
	}
}

function acquireSapReadSlot() {
	if (activeSapReads < SAP_MAX_CONCURRENT_READS) {
		activeSapReads += 1
		return Promise.resolve()
	}
	if (sapReadWaiters.length >= SAP_MAX_QUEUED_READS) {
		const error = new Error('SAP read queue is full.')
		error.code = 'SAP_READ_QUEUE_FULL'
		error.status = 503
		return Promise.reject(error)
	}
	return new Promise((resolve, reject) => {
		const waiter = { resolve, reject, timer: undefined, enqueued: performance.now() }
		waiter.timer = setTimeout(() => {
			recordWait(waiter, true)
			const index = sapReadWaiters.indexOf(waiter)
			if (index >= 0) sapReadWaiters.splice(index, 1)
			const error = new Error('Timed out waiting for a SAP read slot.')
			error.code = 'SAP_READ_QUEUE_TIMEOUT'
			error.status = 503
			reject(error)
		}, SAP_READ_QUEUE_TIMEOUT_MS)
		waiter.timer.unref?.()
		sapReadWaiters.push(waiter)
		for (const stats of [minute, interval]) stats.queuePeak = Math.max(stats.queuePeak, sapReadWaiters.length)
	})
}

async function withSapReadSlot(operation) {
	await acquireSapReadSlot()
	try { return await operation() }
	finally {
		const next = sapReadWaiters.shift()
		if (next) {
			recordWait(next)
			clearTimeout(next.timer)
			next.resolve()
		} else {
			activeSapReads -= 1
		}
	}
}

const PROJECT_ATTACHMENT_OBJECT_TYPE = '/CPD/EP'
const attachmentKeyFields = [
	'DocumentInfoRecordDocType', 'DocumentInfoRecordDocNumber', 'DocumentInfoRecordDocPart',
	'DocumentInfoRecordDocVersion', 'LogicalDocument', 'ArchiveDocumentID',
]

const SAP_DEBUG = process.env.SAP_DEBUG === 'true'
const PROJECT_ID_PREFIX = (process.env.PROJECT_ID_PREFIX || 'DEV').trim()
const SAP_ROLE_RETRY_ATTEMPTS = Number(process.env.SAP_ROLE_RETRY_ATTEMPTS || 3)
const SAP_ROLE_RETRY_DELAY_MS = Number(process.env.SAP_ROLE_RETRY_DELAY_MS || 1500)
const SAP_PROJECT_READY_RETRY_ATTEMPTS = Number(process.env.SAP_PROJECT_READY_RETRY_ATTEMPTS || 6)
const SAP_PROJECT_READY_RETRY_DELAY_MS = Number(process.env.SAP_PROJECT_READY_RETRY_DELAY_MS || 1500)

function createTimeoutController(timeoutMs) {
	const controller = new AbortController()
	const timeout = setTimeout(() => {
		const abortError = new Error('timeout')
		abortError.name = 'AbortError'
		controller.abort(abortError)
	}, timeoutMs)
	return {
		signal: controller.signal,
		clear: () => clearTimeout(timeout),
	}
}

function normalizeODataCollection(payload) {
	if (Array.isArray(payload?.value)) return payload.value
	if (Array.isArray(payload?.d?.results)) return payload.d.results
	if (Array.isArray(payload?.d)) return payload.d
	return []
}

// Keep lookup provenance out of the SAP payload and the public response.
const confirmedRateReads = new WeakSet()
export const isConfirmedRateRead = value => confirmedRateReads.has(value)

async function fetchAllODataCollection(url, proof) {
	const items = []
	const visited = new Set()
	let nextUrl = url

	while (nextUrl) {
		if (visited.has(nextUrl)) throw new Error('SAP returned a repeated pagination link.')
		visited.add(nextUrl)
		const payload = await fetchJson(nextUrl, {}, false, proof)
		items.push(...normalizeODataCollection(payload))
		const nextLink = payload?.['@odata.nextLink'] || payload?.['odata.nextLink'] || payload?.d?.__next || payload?.__next
		nextUrl = nextLink ? new URL(nextLink, nextUrl).toString() : ''
	}

	return items
}

function projectAttachmentKeys(objectKey, keys, objectType) {
	const values = { ...keys, LinkedSAPObjectKey: objectKey, BusinessObjectTypeName: objectType }
	const fields = [...attachmentKeyFields, 'LinkedSAPObjectKey', 'BusinessObjectTypeName']
	return fields.map(field => {
		if (typeof values[field] !== 'string' || values[field].length > 256) {
			throw Object.assign(new Error('Invalid attachment key.'), { code: 'invalid-attachment' })
		}
		return [field, `'${toSafeODataString(values[field])}'`]
	})
}

function projectAttachmentUrl(objectKey, keys, objectType) {
	const predicate = projectAttachmentKeys(objectKey, keys, objectType)
		.map(([field, value]) => `${field}=${encodeURIComponent(value)}`).join(',')
	return `${ATTACHMENT_CONTENT_URL}(${predicate})`
}

function normalizeODataEntity(payload) {
	if (payload?.d) return payload.d
	return payload
}

function normalizeSapDate(value) {
	if (!value) return ''
	const raw = String(value).trim()
	const odataDate = raw.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/)
	if (odataDate) {
		const timestamp = Number(odataDate[1])
		if (Number.isFinite(timestamp)) return new Date(timestamp).toISOString().slice(0, 10)
	}
	const isoDate = raw.match(/^\d{4}-\d{2}-\d{2}/)
	return isoDate ? isoDate[0] : ''
}

function normalizeWorkPackageDate(value) {
	const sapDate = normalizeSapDate(value)
	if (sapDate) return sapDate
	const displayDate = String(value ?? '').trim()
	if (!/^\d{1,2} [A-Za-z]{3} \d{4}$/.test(displayDate)) return ''
	const timestamp = Date.parse(`${displayDate} UTC`)
	return Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : ''
}

function isSapTrue(value) {
	return value === true || String(value).trim().toLowerCase() === 'true'
}

function isSapFalse(value) {
	return value === false || String(value).trim().toLowerCase() === 'false'
}

function toSapDate(value) {
	const date = normalizeSapDate(value)
	if (!date) throw new Error('A valid pricing validity date is required.')
	const timestamp = Date.parse(`${date}T00:00:00.000Z`)
	if (!Number.isFinite(timestamp)) throw new Error('A valid pricing validity date is required.')
	return `/Date(${timestamp})/`
}

const demandRevenueWrites = new Map()
const demandCostWrites = new Map()
const projectBillingWrites = new Map()

function buildPricingCondition({ table, type, fields, amount, conditionCurrency, quantityUnit, validityStartDate, validityEndDate }) {
	const startDate = toSapDate(validityStartDate)
	const endDate = toSapDate(validityEndDate)
	return {
		ConditionSequentialNumber: '1',
		ConditionTable: table,
		ConditionApplication: 'V',
		ConditionType: type,
		ConditionValidityStartDate: startDate,
		ConditionValidityEndDate: endDate,
		ConditionCalculationType: 'C',
		ConditionRateValue: String(amount),
		ConditionRateValueUnit: conditionCurrency,
		ConditionRateAmount: String(amount),
		ConditionCurrency: conditionCurrency,
		ConditionQuantity: '1',
		ConditionQuantityUnit: quantityUnit || 'H',
		ConditionIsDeleted: false,
		to_SlsPrcgCndnRecdValidity: {
			results: [{
				ConditionValidityStartDate: startDate,
				ConditionValidityEndDate: endDate,
				ConditionApplication: 'V',
				ConditionType: type,
				...fields,
			}],
		},
	}
}

function buildHeaders(extraHeaders = {}) {
	const headers = {
		Accept: 'application/json',
		...extraHeaders,
	}

	const username =
		process.env.SAP_API_USERNAME || process.env.SAP_CLIENT_ID || process.env.SAP_USERNAME
	const password =
		process.env.SAP_API_PASSWORD || process.env.SAP_CLIENT_SECRET || process.env.SAP_PASSWORD
	const bearerToken = process.env.SAP_API_BEARER_TOKEN

	if (bearerToken) {
		headers.Authorization = `Bearer ${bearerToken}`
	} else if (username && password) {
		headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
	}

	return headers
}

async function parseError(response) {
	let details = ''
	const rawBody = await response.text()
	if (response.status === 403 && /blocked by UCON/i.test(rawBody)) {
		return 'The request was blocked by SAP UCON.'
	}

	if (rawBody) {
		try {
			const body = JSON.parse(rawBody)
			details =
				body?.error?.message?.value ||
				body?.error?.message ||
				body?.message ||
				rawBody
		} catch {
			details = rawBody
		}
	}

	return details || `HTTP ${response.status}`
}

function makeSapError({ method, url, status, details, message, payload }) {
	const error = new Error(message)
	error.code = 'sap-request-failed'
	error.details = {
		method,
		url,
		status,
		sapResponse: details,
		...(payload && Object.hasOwn(payload, 'Effort') ? { sentEffort: payload.Effort } : {}),
	}
	return error
}

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms))
}

function isProjectNotReadyError(error) {
	const status = error?.details?.status
	const message = `${error?.details?.sapResponse || ''} ${error?.message || ''}`
	return status === 400 && /project\s+.+\s+does\s+not\s+exist/i.test(message)
}

function extractCookieHeader(headers) {
	if (typeof headers.getSetCookie === 'function') {
		const cookies = headers.getSetCookie()
		if (Array.isArray(cookies) && cookies.length > 0) {
			return cookies.map(cookie => cookie.split(';')[0]).join('; ')
		}
	}

	const setCookie = headers.get('set-cookie') || ''
	if (!setCookie) return ''

	return setCookie
		.split(/,(?=[^;]+=[^;]+)/)
		.map(cookie => cookie.split(';')[0].trim())
		.filter(Boolean)
		.join('; ')
}

// Some SAP entity sets, such as DemandSet, support POST but deliberately do not
// implement GET_ENTITYSET. Fetch the CSRF token from the OData service root so
// the token request does not invoke that unsupported entity-set GET handler.
function getCsrfEndpoint(entitySetUrl) {
	if (SAP_CSRF_URL) return SAP_CSRF_URL

	const url = new URL(entitySetUrl)
	const segments = url.pathname.split('/').filter(Boolean)
	segments.pop()
	url.pathname = `/${segments.join('/')}/`
	url.search = ''
	url.hash = ''
	return url.toString()
}

// Limit retry amplification per SAP service without blocking first attempts or writes.
const readRetryWindows = new Map()
function reserveReadRetry(url) {
	const endpoint = new URL(url)
	const service = endpoint.origin + endpoint.pathname.split('/').slice(0, -1).join('/')
	const now = Date.now()
	for (const [key, window] of readRetryWindows) {
		if (window.until <= now) readRetryWindows.delete(key)
	}
	const window = readRetryWindows.get(service) || { until: now + 1000, used: 0 }
	if (window.used >= Math.min(12, SAP_MAX_CONCURRENT_READS)) return false
	window.used++
	readRetryWindows.set(service, window)
	return true
}

async function fetchJson(url, options = {}, includeEtag = false, proof) {
	// Limit bursts sent to SAP. Only repeat idempotent GETs after transient
	// capacity responses; writes remain untouched to avoid duplicate mutations.
	const isRead = String(options.method || 'GET').toUpperCase() === 'GET'
	if (!isRead) return fetchJsonOnce(url, options, includeEtag)
	for (let attempt = 0; ; attempt += 1) {
		try { return await withSapReadSlot(() => fetchJsonOnce(url, options, includeEtag, proof)) }
		catch (error) {
			if (proof) proof.complete = false
			if (attempt >= 1 || error?.code !== 'sap-request-failed' || ![429, 502, 503, 504].includes(Number(error?.status))) throw error
			const wait = Math.max(300, error.retryAfterMs || 0)
			if (wait > 1500 || !reserveReadRetry(url)) throw error
			await delay(wait + Math.floor(Math.random() * 150))
		}
	}
}

async function fetchJsonOnce(url, options = {}, includeEtag = false, proof) {
	const startedAt = Date.now()
	let status
	let failureCode
	const timeout = createTimeoutController(SAP_TIMEOUT_MS)
	try {
		const response = await fetch(url, {
			method: 'GET',
			...options,
			headers: buildHeaders(options.headers),
			signal: timeout.signal,
		})
		status = response.status
		if (!response.ok) {
			const details = await parseError(response)
			const error = makeSapError({
				method: 'GET',
				url,
				status: response.status,
				details,
				message: `SAP request failed (${response.status}): ${details}`,
			})
			error.status = response.status
			const retryAfter = response.headers.get('retry-after')?.trim()
			if (retryAfter) {
				error.retryAfterMs = /^\d+$/.test(retryAfter)
					? Number(retryAfter) * 1000
					: Math.max(0, Date.parse(retryAfter) - Date.now())
			}
			throw error
		}
		if (SAP_DEBUG) {
			console.log(`[SAP] GET ${url} -> ${response.status}`)
		}
		if (!includeEtag && new URL(url).pathname.endsWith('/WorkPackageSet')) {
			const text = await response.text()
			const payload = JSON.parse(text)
			console.log(JSON.stringify({ event: 'wp_payload', bytes: Buffer.byteLength(text), rows: normalizeODataCollection(payload).length }))
			return payload
		}
		if (proof) {
			const data = await response.json()
			if (status !== 200 || data?.error || data?.['odata.error'] || data?.d?.error ||
				response.headers.get('sap-message') || response.headers.get('content-range') ||
				![data?.value, data?.d?.results, data?.d].some(Array.isArray)) proof.complete = false
			return data
		}
		return includeEtag ? { entity: await response.json(), etag: response.headers.get('etag') } : response.json()
	} catch (error) {
		failureCode = error?.code || error?.name || 'sap-request-failed'
		if (error?.name === 'AbortError') {
			const timeoutError = new Error(`SAP request timed out: GET ${url}`)
			timeoutError.code = 'sap-timeout'
			timeoutError.details = { method: 'GET', url }
			throw timeoutError
		}
		throw error
	} finally {
		timeout.clear()
		const durationMs = Date.now() - startedAt
		if (String(options.method || 'GET').toUpperCase() === 'GET') recordAttempt(status)
		if (durationMs >= 1000 || (status && status >= 400) || failureCode) {
			let path = 'unknown'
			try { path = new URL(url).pathname } catch {}
			console.log(JSON.stringify({ level: failureCode || status >= 500 ? 'error' : 'warn', event: 'sap_read', path, status, durationMs, failureCode }))
		}
	}
}

const pendingTokens = new Map()
async function getCsrfToken(endpoint) {
	const key = String(endpoint)
	if (!pendingTokens.has(key)) {
		pendingTokens.set(key, withSapReadSlot(() => loadCsrfToken(key)).finally(() => pendingTokens.delete(key)))
	}
	return pendingTokens.get(key)
}

async function loadCsrfToken(endpoint) {
	const cached = csrfCache.get(endpoint)
	if (cached && cached.expiresAt > Date.now()) {
		return cached.value
	}

	const timeout = createTimeoutController(SAP_TIMEOUT_MS)
	try {
		const response = await fetch(endpoint, {
			method: 'GET',
			headers: buildHeaders({ 'x-csrf-token': 'Fetch', Accept: 'application/json' }),
			signal: timeout.signal,
		})
		if (!response.ok) {
			const details = await parseError(response)
			throw makeSapError({
				method: 'GET',
				url: endpoint,
				status: response.status,
				details,
				message: `Unable to fetch SAP CSRF token (${response.status}): ${details}`,
			})
		}
		await response.body?.cancel().catch(() => {})
		const token = response.headers.get('x-csrf-token') || ''
		const cookie = extractCookieHeader(response.headers)

		if (!token) {
			throw makeSapError({
				method: 'GET',
				url: endpoint,
				status: response.status,
				details: 'Missing x-csrf-token in response headers.',
				message: 'Unable to fetch SAP CSRF token: missing x-csrf-token header.',
			})
		}

		if (!cookie) {
			throw makeSapError({
				method: 'GET',
				url: endpoint,
				status: response.status,
				details: 'Missing session cookie in response headers.',
				message: 'Unable to fetch SAP CSRF session cookie.',
			})
		}
		const value = { token, cookie }
		if (csrfCache.size >= 64) csrfCache.delete(csrfCache.keys().next().value)
		csrfCache.set(endpoint, { value, expiresAt: Date.now() + SAP_CSRF_CACHE_TTL_MS })
		return value
	} finally {
		timeout.clear()
	}
}

function postToOData(endpoint, payload) {
	return postODataBody(endpoint, JSON.stringify(payload), { 'Content-Type': 'application/json' })
}

function postODataBody(endpoint, body, headers) {
	const bodyBytes = body == null ? 0 : Buffer.byteLength(body)
	return withSapWriteSlot(() => postODataBodyInSlot(endpoint, body, headers), bodyBytes)
}

async function postODataBodyInSlot(endpoint, body, headers, attempt = 1) {
	const csrfEndpoint = getCsrfEndpoint(endpoint)
	const csrf = await getCsrfToken(csrfEndpoint)
	// A dispatched mutation must settle without a client abort.
	try {
		const response = await fetch(endpoint, {
			method: 'POST',
			headers: buildHeaders({
				...headers,
				'x-csrf-token': csrf.token,
				Cookie: csrf.cookie,
			}),
			body,
			redirect: 'error',
		})

		if (!response.ok) {
			const details = await parseError(response)
			if (response.status === 403 && /csrf/i.test(details)) csrfCache.delete(String(csrfEndpoint))

			throw makeSapError({
				method: 'POST',
				url: endpoint,
				status: response.status,
				details,
				message: `SAP POST failed (${response.status}): ${details}`,
			})
		}

		if (SAP_DEBUG) {
			console.log(`[SAP] POST ${endpoint} -> ${response.status}`)
		}

		const contentType = response.headers.get('content-type') || ''
		if (!contentType.includes('application/json')) {
			return {}
		}

		return response.json()
	} catch (error) {
		if (error?.name === 'AbortError') {
			const timeoutError = new Error(`SAP request timed out: POST ${endpoint}`)
			timeoutError.code = 'sap-timeout'
			timeoutError.details = { method: 'POST', url: endpoint }
			throw timeoutError
		}
		throw error
	}
}

function patchToOData(endpoint, payload, attempt = 1, etagMode = false) {
	return withSapWriteSlot(() => patchToODataInSlot(endpoint, payload, attempt, etagMode), Buffer.byteLength(JSON.stringify(payload) ?? ""))
}

async function patchToODataInSlot(endpoint, payload, attempt = 1, etagMode = false) {
	const csrfEndpoint = getCsrfEndpoint(endpoint)
	const csrf = await getCsrfToken(csrfEndpoint)
	let ifMatch = '*'
	if (etagMode) {
		const options = csrf.cookie && etagMode === 'required' ? { headers: { Cookie: csrf.cookie } } : {}
		const { entity, etag } = await fetchJson(endpoint, options, true)
		ifMatch = etag || entity?.d?.__metadata?.etag || entity?.__metadata?.etag || entity?.d?.ETag || entity?.ETag || ''
		if (!ifMatch && etagMode === 'required') throw new Error('SAP did not return an ETag for the pricing condition record.')
		ifMatch ||= '*'
	}
	// A dispatched mutation must settle without a client abort.
	{
		const response = await fetch(endpoint, {
			method: 'PATCH',
			headers: buildHeaders({
				'Content-Type': 'application/json',
				'x-csrf-token': csrf.token,
				Cookie: csrf.cookie,
				'If-Match': ifMatch,
			}),
			body: JSON.stringify(payload),
			redirect: 'error',
		})
		if (!response.ok) {
			const details = await parseError(response)
			if (response.status === 403 && /csrf/i.test(details)) csrfCache.delete(String(csrfEndpoint))
			throw makeSapError({ method: 'PATCH', url: endpoint, status: response.status, details, payload, message: `SAP PATCH failed (${response.status}): ${details}` })
		}
		return {}
	}
}

function deleteFromOData(endpoint, attempt = 1) {
	return withSapWriteSlot(() => deleteFromODataInSlot(endpoint, attempt))
}

async function deleteFromODataInSlot(endpoint, attempt = 1) {
	const csrfEndpoint = getCsrfEndpoint(endpoint)
	const csrf = await getCsrfToken(csrfEndpoint)
	// A dispatched mutation must settle without a client abort.
	{
		const response = await fetch(endpoint, {
			method: 'DELETE',
			headers: buildHeaders({ 'x-csrf-token': csrf.token, Cookie: csrf.cookie, 'If-Match': '*' }),
			redirect: 'error',
		})
		if (!response.ok) {
			const details = await parseError(response)
			if (response.status === 403 && /csrf/i.test(details)) csrfCache.delete(String(csrfEndpoint))
			throw makeSapError({ method: 'DELETE', url: endpoint, status: response.status, details, message: `SAP DELETE failed (${response.status}): ${details}` })
		}
		return {}
	}
}

function mapCostCenter(item) {
	return {
		code: item.CostCenter,
		name: item.CostCenterName || item.CostCenter,
		description: item.CostCenterDescription || '',
		companyCode: item.CompanyCode || '',
		profitCenter: item.ProfitCenter || '',
		profitCenterName: item.ProfitCenterName || item.ProfitCenter || '',
		currency: item.CostCenterCurrency || '',
	}
}

function mapCompanyCode(item) {
	return {
		code: item.CompanyCode,
		name: item.CompanyCodeName || item.CompanyCode,
		currency: item.Currency || '',
	}
}

function mapProfitCenter(item) {
	return {
		code: item.ProfitCenter,
		name: item.ProfitCenterLongName || item.ProfitCenterName || item.ProfitCenter,
		buName: item.BUName || '',
		buHead: item.BUHead || item.BusinessUnitHead || '',
		buHeadEmployeeId:
			item.BUHeadEmpID ||
			item.BUHeadEmpId ||
			item.BUHeadEmployeeID ||
			item.BusinessUnitHeadEmployeeID ||
			'',
		sbuHead: item.ProfitCtrResponsiblePersonName || '',
		sbuHeadUserId: item.ProfitCtrResponsibleUser || '',
		standardHierarchy: item.ProfitCenterStandardHierarchy || item.BUName || '',
	}
}

function mapServiceOrganizationCostCenter(item) {
	const orgId = item.ProjectServiceOrganization || item.ServiceOrganization || item.ProjectServiceOrganizationID || item.ServiceOrganizationID || ''
	const orgName =
		item.ProjectServiceOrganizationName ||
		item.ServiceOrganizationName ||
		item.ProjectServiceOrganizationText ||
		item.ServiceOrganizationText ||
		item.OrganizationName ||
		item.Name ||
		orgId
	return {
		costCenter: item.ProjSrvcOrgCostCenter || item.ProjectServiceOrganizationCostCenter || item.CostCenter || '',
		orgId,
		name: orgName,
	}
}

function mapCurrency(item) {
	return {
		code: item.Currency || item.CurrencyCode,
		name: item.CurrencyName || item.Currency || item.CurrencyCode,
	}
}

function mapCustomer(item, { additionalGroupOnly = false } = {}) {
	return {
		code: item.Customer || item.CustomerID,
		name: item.CustomerName || item.BusinessPartnerName || item.Customer,
		customerAccountGroup: item.CustomerAccountGroup || item.CustomerGroup || '',
		customerGroupName:
			String(item.AdditionalCustomerGroup1Name ?? '').trim() ||
			(additionalGroupOnly ? '' : item.CustomerAccountGroup || item.CustomerGroup || ''),
		customerGroup:
			String(item.AdditionalCustomerGroup1 ?? '').trim() ||
			(additionalGroupOnly ? '' : item.CustomerClassification || item.CustomerGroup || ''),
		salesOrganization: item.SalesOrganization || '',
	}
}

function mapBusinessPartner(item) {
	return {
		id: item.BusinessPartner || item.BusinessPartnerID,
		name: item.BusinessPartnerName || item.BusinessPartnerFullName || item.PersonFullName ||
			[item.FirstName, item.LastName].filter(Boolean).join(' ') || item.OrganizationBPName1 || item.BusinessPartner,
	}
}

function mapWorkforcePerson(item) {
	return {
		person: item.Person || item.BusinessPartner || item.PersonID || item.BusinessPartnerID || '',
		personFullName: item.PersonFullName || item.BusinessPartnerName || item.FullName || item.PersonName || item.Person || '',
		personExternalId: item.PersonExternalID || item.PersonExternalId || item.ExternalID || item.ExternalId || '',
		defaultEmailAddress: item.DefaultEmailAddress || item.EmailAddress || item.Email || '',
	}
}

function trimTrailingSlash(value) {
	return value.endsWith('/') ? value.slice(0, -1) : value
}

function v3FiscalPeriod(dateValue) {
	const value = String(dateValue ?? '').trim()
	const isoDate = value.match(/^\d{4}-\d{2}-\d{2}(?=$|T)/)?.[0]
	const displayDate = /^\d{1,2} [A-Za-z]{3} \d{4}$/.test(value) ? value : ''
	const date = new Date(isoDate || (displayDate ? `${displayDate} UTC` : NaN))
	if (!Number.isFinite(date.getTime())) return NaN
	const month = date.getUTCMonth() + 1
	const year = date.getUTCFullYear() - (month < 4 ? 1 : 0)
	const period = month < 4 ? month + 9 : month - 3
	return year * 100 + period
}

function costRateFiscalPeriod(yearValue, periodValue) {
	const year = Number(yearValue)
	const period = Number(periodValue)
	return Number.isInteger(year) && year > 0 && Number.isInteger(period) && period >= 1 && period <= 16
		? year * 100 + period
		: NaN
}

function toSafeODataString(value) {
	return String(value || '').replace(/'/g, "''")
}

function buildNextProjectId(existingIds, prefix) {
	const normalizedPrefix = prefix.trim()
	const escapedPrefix = normalizedPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	const pattern = new RegExp(`^${escapedPrefix}(\\d+)$`, 'i')

	let max = 0
	for (const id of existingIds) {
		const match = String(id || '').trim().match(pattern)
		if (!match) continue
		const numericValue = Number(match[1])
		if (Number.isFinite(numericValue) && numericValue > max) {
			max = numericValue
		}
	}

	return `${normalizedPrefix}${max + 1}`
}

async function loadProjectIdsByPrefix(prefix) {
	const safePrefix = toSafeODataString(prefix)
	const query = new URLSearchParams({
		$select: 'ProjectID',
		$filter: `startswith(ProjectID,'${safePrefix}')`,
	})

	const rows = await fetchAllODataCollection(`${PROJECT_SET_URL}?${query.toString()}`)
	return rows
		.map(item => item.ProjectID)
		.filter(Boolean)
}

async function loadProjectById(projectId, expectedName) {
	const safeProjectId = toSafeODataString(projectId)
	const query = new URLSearchParams({
		$select: expectedName ? 'ProjectID,ProjectName' : 'ProjectID',
		$filter: `ProjectID eq '${safeProjectId}'`,
		$top: '1',
	})

	const payload = await fetchJson(`${PROJECT_SET_URL}?${query.toString()}`)
	const rows = normalizeODataCollection(payload)
	return rows.find(item => item?.ProjectID === projectId &&
		(!expectedName || String(item.ProjectName || '').trim() === expectedName.trim())) || null
}

async function loadProjectDetailsById(projectId, onFallback) {
	const safeProjectId = toSafeODataString(projectId)
	// The keyed ProjectSet read returns the full project node (including ProjectDesc)
	// on SAP tenants where the collection read omits long text fields.
	try {
		const entity = normalizeODataEntity(await fetchJson(`${PROJECT_SET_URL}('${safeProjectId}')`))
		if (entity?.ProjectID === projectId) return entity
	} catch {
		// Older tenants may only support the filtered entity-set read below.
	}
	onFallback?.()
	const query = new URLSearchParams({
		$filter: `ProjectID eq '${safeProjectId}'`,
		$top: '1',
	})

	const payload = await fetchJson(`${PROJECT_SET_URL}?${query.toString()}`)
	const rows = normalizeODataCollection(payload)
	return rows.find(item => item?.ProjectID === projectId) || null
}

function buildNextWorkPackageId(projectId, existingIds) {
	const prefix = `${String(projectId || '').trim()}.1.`
	let maxSequence = 0

	for (const id of existingIds) {
		const value = String(id || '').trim()
		if (!value.startsWith(prefix)) continue
		const sequence = Number(value.slice(prefix.length))
		if (Number.isInteger(sequence) && sequence > maxSequence) maxSequence = sequence
	}

	return `${prefix}${maxSequence + 1}`
}

async function loadWorkPackageIds(projectId) {
	const safeProjectId = toSafeODataString(projectId)
	const query = new URLSearchParams({
		$select: 'WorkPackageID',
		$filter: `ProjectID eq '${safeProjectId}'`,
		$top: '500',
	})
	const payload = await fetchJson(`${WORK_PACKAGE_SET_URL}?${query.toString()}`)
	return normalizeODataCollection(payload).map(item => item.WorkPackageID).filter(Boolean)
}

async function getODataCollectionFromServiceRoot(serviceRootUrl) {
	const normalizedRoot = trimTrailingSlash(serviceRootUrl)
	const rootPayload = await fetchJson(`${normalizedRoot}/?$format=json`)

	const rootRows = normalizeODataCollection(rootPayload)
	if (rootRows.length > 0) {
		return rootRows
	}

	const entitySets = rootPayload?.d?.EntitySets || rootPayload?.EntitySets || []
	if (!Array.isArray(entitySets) || entitySets.length === 0) {
		return []
	}

	const preferredEntitySet =
		entitySets.find(name => /person|workforce|yy1/i.test(name)) || entitySets[0]
	const entityPayload = await fetchJson(`${normalizedRoot}/${preferredEntitySet}?$format=json`)
	return normalizeODataCollection(entityPayload)
}

const BILLING_INSTRUCTIONS_TEXT_ID = 'TX05'
const BILLING_INSTRUCTIONS_LANGUAGE = 'EN'

export function findBillingInstructionsText(texts, salesOrderItem) {
	const matches = texts.filter(text => Number(text.SalesOrderItem) === Number(salesOrderItem))
	return matches.find(text => text.Language === BILLING_INSTRUCTIONS_LANGUAGE) ?? matches[0]
}

// A group is only usable when SAP returned the entire page with unambiguous keys.
// Otherwise keep the original per-package query, including its limits and error handling.
function budgetUrl(endpoint, key, ids, limit, suffix) {
	const conditions = ids.map(id => key + " eq '" + toSafeODataString(id) + "'")
	const query = new URLSearchParams({
		$filter: '(' + conditions.join(' or ') + ')' + suffix,
		$format: 'json',
		$top: String(limit),
	})
	return endpoint + '?' + query.toString()
}

async function fetchBudgetRows(url, key, ids, limit, demandUrl) {
	const data = await fetchJson(url)
	if (data?.d?.__next || data?.__next || data?.['@odata.nextLink'] || data?.['odata.nextLink']) return undefined
	if (![data?.value, data?.d?.results, data?.d].some(Array.isArray)) return undefined
	const rows = normalizeODataCollection(data)
	if (rows.length >= limit) {
		if (!demandUrl || ids.length < 2) return undefined
		// Discard truncated data. Re-read the largest contributor with the original
		// single-WP query and cap. Split once only; another overflow uses fallback.
		const counts = new Map(ids.map(id => [id, 0]))
		for (const row of rows) {
			if (!counts.has(row?.[key])) return undefined
			counts.set(row[key], counts.get(row[key]) + 1)
		}
		const heavy = ids.reduce((a, b) => counts.get(b) > counts.get(a) ? b : a)
		const rest = ids.filter(id => id !== heavy)
		const single = workPackageId => sapProjectIntegration.getWorkPackageResourceDemands({ workPackageId })
		const [first, others] = await Promise.allSettled([
			single(heavy),
			rest.length === 1 ? single(rest[0]).then(items => new Map([[rest[0], items]]))
				: fetchBudgetRows(demandUrl(rest), key, rest, limit),
		])
		const split = (others.status === 'fulfilled' && others.value) || new Map()
		if (first.status === 'fulfilled') split.set(heavy, first.value)
		return split
	}
	const result = new Map(ids.map(id => [id, []]))
	for (const row of rows) {
		const bucket = result.get(row?.[key])
		if (!bucket) return undefined
		bucket.push(row)
	}
	return result
}

// Combine only reads waiting to start. Once dispatched, later requests get fresh data.
const pendingBudgetGroups = new Map()

function readBudgetRows(endpoint, key, ids, limit, suffix = '') {
	if (!ids.length || ids.length > 10) return undefined
	const signature = JSON.stringify([endpoint, key, limit, suffix])
	const urlFor = keys => budgetUrl(endpoint, key, keys, limit, suffix)
	let batch = pendingBudgetGroups.get(signature)
	if (batch) {
		const combined = [...new Set([...batch.ids, ...ids])]
		if (combined.length > 32 || urlFor(combined).length > 1900) {
			batch.flush()
			batch = undefined
		} else batch.ids = combined
	}
	if (!batch) {
		if (urlFor(ids).length > 1900) return undefined
		batch = { ids, jobs: [] }
		pendingBudgetGroups.set(signature, batch)
		batch.flush = async () => {
			clearTimeout(batch.timer)
			pendingBudgetGroups.delete(signature)
			const keys = batch.ids
			let result
			try {
				if (keys.length > 1) result = await fetchBudgetRows(urlFor(keys), key, keys, limit,
					endpoint === WORK_PACKAGE_ROLE_TYPES_URL ? urlFor : undefined)
			} catch {
				// Unavailable or unsupported group reads use the original per-package path.
			}
			for (const job of batch.jobs) {
				job.resolve(result && new Map(job.ids.map(id => [id, result.get(id)])))
			}
		}
		batch.timer = setTimeout(batch.flush, 6)
	}
	return new Promise(resolve => {
		batch.jobs.push({ ids, resolve })
		if (batch.ids.length === 32 || batch.jobs.length >= 32) batch.flush()
	})
}

// Only opt-in, read-only callers share snapshots. Writes detach pending loads.
const snapshots = new Map(), loading = new Map()
const limit = 6 * 1024 * 1024
let retained = 0
let workforceRowsInFlight
export function clearProjectReads(projectId) {
	if (projectId) {
		for (const key of new Set([...snapshots.keys(), ...loading.keys()])) {
			if (key.slice(key.indexOf(':') + 1).toUpperCase() !== projectId.toUpperCase()) continue
			retained -= snapshots.get(key)?.size || 0
			snapshots.delete(key)
			loading.delete(key)
		}
		return
	}
	snapshots.clear()
	loading.clear()
	retained = 0
}
export async function cachedProjectRead(key, load, complete = () => true) {
	const hit = snapshots.get(key)
	if (hit) {
		snapshots.delete(key)
		if (hit.until > Date.now()) {
			snapshots.set(key, hit)
			return hit.value
		}
		retained -= hit.size
	}
	if (loading.has(key)) return loading.get(key)
	const job = Promise.resolve().then(load).then(value => {
		if (loading.get(key) !== job || !value || !complete(value)) return value
		// Measure the serialized snapshot including its key. Do not retain both
		// the large raw SAP collection and the assembled workspace indefinitely.
		const size = Buffer.byteLength(JSON.stringify(value)) + Buffer.byteLength(key)
		const now = Date.now()
		for (const [id, entry] of snapshots) {
			if (entry.until <= now) {
				snapshots.delete(id)
				retained -= entry.size
			}
		}
		if (size <= limit) {
			while (snapshots.size >= 64 || retained + size > limit) {
				const [old, entry] = snapshots.entries().next().value
				snapshots.delete(old)
				retained -= entry.size
			}
			snapshots.set(key, { value, size, until: now + (key.startsWith('wp:') ? 15000 : 20000) })
			retained += size
		}
		return value
	}).finally(() => { if (loading.get(key) === job) loading.delete(key) })
	loading.set(key, job)
	return job
}

export const sapProjectIntegration = {
	async getBudgetRows(packages) {
		const ids = [...new Set(packages.map(item => item.id))]
		const services = [...new Set(packages.filter(item =>
			['U', 'SERVICE'].includes(String(item.type || '').trim().toUpperCase())).map(item => item.id))]
		const [demands, staffing, service] = await Promise.allSettled([
			readBudgetRows(WORK_PACKAGE_ROLE_TYPES_URL, 'WorkPackage', ids, 500,
				" and (EngagementProjectResourceType eq '0ACT' or EngagementProjectResourceType eq '0ADL' or EngagementProjectResourceType eq '0EXP')"),
			readBudgetRows(STAFFING_DATA_SET_URL, 'WorkPackageID', ids, 1000),
			readBudgetRows(WORK_PACKAGE_SERVICES_URL, 'WorkPackage', services, 1000),
		])
		return { demands: demands.value, staffing: staffing.value, service: service.value }
	},

	async generateProjectId(prefix = PROJECT_ID_PREFIX) {
		const cleanPrefix = String(prefix || '').trim() || 'DEV'
		const key = cleanPrefix.toUpperCase()

		try {
			let pending = pendingProjectIdReads.get(key)
			if (!pending) {
				pending = loadProjectIdsByPrefix(cleanPrefix).finally(() => pendingProjectIdReads.delete(key))
				pendingProjectIdReads.set(key, pending)
			}
			const existingIds = await pending
			// Reserve synchronously after the shared read so concurrent requests in
			// this process cannot receive the same generated ID.
			const id = buildNextProjectId([...existingIds, lastGeneratedProjectIds.get(key)], cleanPrefix)
			lastGeneratedProjectIds.set(key, id)
			return id
		} catch (error) {
			if (error?.status === 503) throw error
			if (SAP_DEBUG) {
				console.warn(`[SAP] Unable to generate ProjectID from SAP list: ${error?.message || error}`)
			}
			throw new Error('Unable to verify the next ProjectID with SAP. Please retry when SAP is available.', { cause: error })
		}
	},

	async waitForProjectAvailability(projectId, expectedName) {
		const attempts =
			Number.isFinite(SAP_PROJECT_READY_RETRY_ATTEMPTS) && SAP_PROJECT_READY_RETRY_ATTEMPTS > 0
				? SAP_PROJECT_READY_RETRY_ATTEMPTS
				: 6

		for (let attempt = 1; attempt <= attempts; attempt += 1) {
			try {
				let found = await loadProjectById(projectId)
				// SAP can echo the submitted spelling but persist an uppercase key.
				// Only use the alternate key after confirming the saved name too.
				if (!found && expectedName && /[a-z]/.test(projectId)) {
					found = await loadProjectById(projectId.toUpperCase(), expectedName)
				}
				if (found) return { ok: true, projectId: found.ProjectID, attempts: attempt }
			} catch (error) {
				if (SAP_DEBUG) {
					console.warn(
						`[SAP] Project visibility check ${attempt}/${attempts} failed for ${projectId}: ${error?.message || error}`,
					)
				}
			}

			if (attempt < attempts) {
				await delay(SAP_PROJECT_READY_RETRY_DELAY_MS)
			}
		}

		const error = new Error(
			`Created project ${projectId} is not yet visible in SAP for role assignment. Please retry responsibilities.`,
		)
		error.code = 'sap-project-not-visible'
		throw error
	},

	async getCostCenters() {
		const rows = await fetchAllODataCollection(COST_CENTER_URL)
		return rows.map(mapCostCenter).filter(item => item.code)
	},

	async getCostCenterCompanyCode(costCenter) {
		const query = new URLSearchParams({
			$filter: `CostCenter eq '${toSafeODataString(costCenter)}'`,
			$select: 'CostCenter,CompanyCode',
		})
		const rows = await fetchAllODataCollection(`${COST_CENTER_URL}?${query.toString()}`)
		const companyCodes = new Set(rows
			.filter(row => String(row.CostCenter || '').trim() === costCenter)
			.map(row => String(row.CompanyCode || '').trim())
			.filter(Boolean))
		return companyCodes.size === 1 ? companyCodes.values().next().value : ''
	},

	async getProjectAttachments(projectId, objectType = PROJECT_ATTACHMENT_OBJECT_TYPE) {
		const url = new URL('GetAllOriginals', ATTACHMENT_CONTENT_URL)
		url.searchParams.set('BusinessObjectTypeName', `'${objectType}'`)
		url.searchParams.set('LinkedSAPObjectKey', `'${toSafeODataString(projectId)}'`)
		url.searchParams.set('$format', 'json')
		const rows = await fetchAllODataCollection(url.toString())
		return rows.map(row => ({
			keys: Object.fromEntries(attachmentKeyFields.map(field => [field, String(row[field] ?? '')])),
			fileName: row.FileName || 'Attachment',
			url: /^https?:\/\//i.test(row.DocumentURL || '') ? row.DocumentURL : undefined,
			documentType: row.DocumentInfoRecordDocType || '',
			size: Number(row.FileSize) || 0,
			uploadedBy: row.CreatedByUserFullName || row.LastChangedByUserFullName || row.CreatedByUser || '',
			uploadedOn: row.CreationDateTime || '',
			source: row.Source || '',
			canDelete: isSapTrue(row.AttachmentDeletionIsAllowed),
			canRename: isSapTrue(row.AttachmentRenameIsAllowed),
		}))
	},

	async uploadProjectAttachment(projectId, fileName, contentType, content, objectType = PROJECT_ATTACHMENT_OBJECT_TYPE) {
		return postODataBody(ATTACHMENT_CONTENT_URL.toString(), content, {
			Slug: fileName,
			'Content-Type': contentType,
			BusinessObjectTypeName: objectType,
			LinkedSAPObjectKey: projectId,
		})
	},

	async addWorkPackageAttachmentLink(workPackageId, link, description) {
		const url = new URL('CreateUrlAsAttachment', ATTACHMENT_CONTENT_URL)
		for (const [key, value] of Object.entries({
			SemanticObject: '',
			BusinessObjectTypeName: '/CPD/PFP',
			LinkedSAPObjectKey: workPackageId,
			Url: link,
			UrlDescription: description,
			MIMEType: 'text/url',
		})) url.searchParams.set(key, `'${toSafeODataString(value)}'`)
		return postODataBody(url.toString(), undefined, {})
	},

	async renameProjectAttachment(projectId, keys, fileName, objectType = PROJECT_ATTACHMENT_OBJECT_TYPE) {
		const url = new URL('RenameAttachment', ATTACHMENT_CONTENT_URL)
		url.search = new URLSearchParams([
			...projectAttachmentKeys(projectId, keys, objectType),
			['FileName', `'${toSafeODataString(fileName)}'`],
		]).toString()
		return postODataBody(url.toString(), undefined, {})
	},

	async deleteProjectAttachment(projectId, keys, objectType = PROJECT_ATTACHMENT_OBJECT_TYPE) {
		return deleteFromOData(projectAttachmentUrl(projectId, keys, objectType))
	},

	async downloadProjectAttachment(projectId, keys, objectType = PROJECT_ATTACHMENT_OBJECT_TYPE) {
		const response = await fetch(`${projectAttachmentUrl(projectId, keys, objectType)}/$value`, {
			headers: buildHeaders({ Accept: '*/*' }),
			signal: AbortSignal.timeout(SAP_TIMEOUT_MS),
		})
		if (!response.ok) throw new Error(`SAP download failed (${response.status}): ${await parseError(response)}`)
		return response
	},

	async getCompanyCodes() {
		const payload = await fetchJson(`${COMPANY_DATA_URL}?$format=json`)
		return normalizeODataCollection(payload).map(mapCompanyCode).filter(item => item.code)
	},

	async getBusinessUnits() {
		const url = new URL(PROFIT_CENTER_URL)
		url.searchParams.set('$format', 'json')
		const rows = await fetchAllODataCollection(url.toString())
		return rows.map(row => ({
			name: String(row.BUName ?? '').trim(),
			hierarchyId: String(row.BUID ?? '').trim(),
			buHead: String(row.BUHead ?? '').trim(),
			buHeadEmployeeId: String(row.BUHeadEmpID ?? '').trim(),
		})).filter(unit => unit.name)
	},

	async getProfitCenters({ allowMasterFallback = false } = {}) {
		const mappingQuery = new URLSearchParams({ $format: 'json', $top: '1000' })
		const masterQuery = new URLSearchParams({
			$select: 'ProfitCenter,ProfitCenterName,ProfitCenterLongName,ProfitCenterStandardHierarchy,ProfitCtrResponsiblePersonName,ProfitCtrResponsibleUser',
			$top: '1000',
		})
		const [mappingResult, masterResult] = await Promise.allSettled([
			fetchAllODataCollection(`${PROFIT_CENTER_URL}?${mappingQuery.toString()}`),
			fetchAllODataCollection(`${PROFIT_CENTER_MASTER_URL}?${masterQuery.toString()}`),
		])
		if (mappingResult.status === 'rejected' && (!allowMasterFallback || masterResult.status === 'rejected')) {
			throw mappingResult.reason
		}
		const mappingItems = mappingResult.status === 'fulfilled' ? mappingResult.value : []
		const masterItems = masterResult.status === 'fulfilled' ? masterResult.value : []

		const profitCentersByCode = new Map()
		for (const item of masterItems.map(mapProfitCenter)) {
			if (item.code && !profitCentersByCode.has(item.code)) profitCentersByCode.set(item.code, item)
		}
		for (const item of mappingItems.map(mapProfitCenter)) {
			if (!item.code) continue
			const masterItem = profitCentersByCode.get(item.code)
			profitCentersByCode.set(item.code, {
				...masterItem,
				...item,
				name: masterItem?.name && masterItem.name !== item.code ? masterItem.name : item.name,
				buHead: item.buHead || masterItem?.buHead,
				buHeadEmployeeId: masterItem?.buHeadEmployeeId || item.buHeadEmployeeId,
				sbuHead: masterItem?.sbuHead || item.sbuHead,
				sbuHeadUserId: masterItem?.sbuHeadUserId || item.sbuHeadUserId,
				standardHierarchy: masterItem?.standardHierarchy || item.standardHierarchy,
			})
		}

		return [...profitCentersByCode.values()]
	},

	async getServiceOrganizationCostCenters() {
		const items = await fetchAllODataCollection(SERVICE_ORGANIZATION_COST_CENTER_URL)
		return items
			.map(mapServiceOrganizationCostCenter)
			.filter(item => item.costCenter && item.orgId)
	},

	async getServiceOrganizationTexts() {
		const items = await fetchAllODataCollection(SERVICE_ORGANIZATION_TEXT_URL)
		return items
			.map(item => ({
				code: item.ProjectServiceOrganization || '',
				name: item.ProjSrvcOrgName || '',
				language: item.Language || '',
			}))
			.filter(item => item.code && item.name)
	},

	async getDeliveryOrganizationDivisions() {
		const organizations = await fetchAllODataCollection(SERVICE_ORGANIZATION_URL)
		return organizations
			.filter(item => String(item.ProjSrvcOrgIsProjDeliveryOrg || '').trim().toUpperCase() === 'X' || isSapTrue(item.ProjSrvcOrgIsProjDeliveryOrg))
			.map(item => ({
				code: String(item.ProjectServiceOrganization || '').trim(),
				division: String(item.ProjSrvcOrgDivision || '').trim(),
			}))
			.filter(item => item.code)
	},

	async getDemandCostOrganization(deliveryServiceOrg) {
		const proof = { complete: true }
		const organizationFilter = `ProjectServiceOrganization eq '${toSafeODataString(deliveryServiceOrg)}'`
		const orgQuery = new URLSearchParams({ $filter: organizationFilter, $top: '1' })
		const costCenterQuery = new URLSearchParams({ $filter: organizationFilter })
		const [orgPayload, orgCostCenters] = await Promise.all([
			fetchJson(`${SERVICE_ORGANIZATION_URL}?${orgQuery.toString()}`, {}, false, proof),
			fetchAllODataCollection(`${SERVICE_ORGANIZATION_COST_CENTER_URL}?${costCenterQuery.toString()}`, proof),
		])
		const organization = normalizeODataCollection(orgPayload)[0]
		const sourceCompanyCode = String(organization?.ProjSrvcOrgCompanyCode || '').trim()
		const mappedCostCenters = orgCostCenters.filter(row => String(row.ProjSrvcOrgCostCenter || '').trim())
		const mainCostCenter = mappedCostCenters.find(row =>
			String(row.ProjSrvcOrgIsMainCostCenter || '').trim().toUpperCase() === 'X' || isSapTrue(row.ProjSrvcOrgIsMainCostCenter),
		)
		const costCenter = String((mainCostCenter || mappedCostCenters[0])?.ProjSrvcOrgCostCenter || '').trim()
		const result = { sourceCompanyCode, costCenter, controllingArea: String(organization?.ProjSrvcOrgControllingArea || '').trim() }
		if (proof.complete && sourceCompanyCode && costCenter) confirmedRateReads.add(result)
		return result
	},

	async getDemandCostRate({ workPackageId, workPackageStartDate, workPackageEndDate, wbsElementExternalID, workItem, activityType, deliveryServiceOrg, companyCode, intercompanyOnly = false }, organization, workPackageOnly = false, standardOnly = false, reads = new Map()) {
		const start = v3FiscalPeriod(workPackageStartDate)
		const end = v3FiscalPeriod(workPackageEndDate)
		if (!(start <= end)) return null

		const { sourceCompanyCode, costCenter } = organization || await this.getDemandCostOrganization(deliveryServiceOrg)
		if (!sourceCompanyCode || !costCenter) return null

		const receivingCompany = String(companyCode || '').trim()
		const wbs = String(wbsElementExternalID || '').trim() || String(workPackageId || '').trim()
		const item = String(workItem || '').trim()
		const workPackageFields = { ReceivingCompanyCode: '', WBSElementExternalID: wbs, WorkItem: item }
		const receivingCompanyFields = { ReceivingCompanyCode: receivingCompany, WBSElementExternalID: '', WorkItem: '' }
		const isIntercompany = Boolean(receivingCompany && receivingCompany !== sourceCompanyCode)
		if (!standardOnly && intercompanyOnly && !isIntercompany) return null
		const standardFields = { ReceivingCompanyCode: '', WBSElementExternalID: '', WorkItem: '' }
		const combinations = standardOnly ? [standardFields] : isIntercompany && !workPackageOnly ? [receivingCompanyFields] : workPackageOnly ? [workPackageFields] : [
			receivingCompany && receivingCompanyFields,
			wbs && item && workPackageFields,
			wbs && { ReceivingCompanyCode: '', WBSElementExternalID: wbs, WorkItem: '' },
			item && { ReceivingCompanyCode: '', WBSElementExternalID: '', WorkItem: item },
			standardFields,
		]
		const baseFields = { CompanyCode: sourceCompanyCode, CostCenter: costCenter, ActivityType: String(activityType || '').trim() }
		for (const combination of combinations) {
			if (!combination) continue
			const fields = Object.entries({ ...baseFields, ...combination })
			// SAP may omit blank fields, so match blank dimensions locally.
			const filter = fields.filter(([, value]) => value)
				.map(([field, value]) => `${field} eq '${toSafeODataString(value)}'`).join(' and ')
			const query = new URLSearchParams({ $filter: filter, $format: 'json' })
			const url = `${SERVICE_COST_RATE_URL}?${query.toString()}`
			if (!reads.has(url)) reads.set(url, fetchAllODataCollection(url, reads.proof))
			const rates = await reads.get(url)
			if (reads.proof && rates.some(row => !row?.CompanyCode || !row.CostCenter || !row.ActivityType ||
				!Number.isFinite(costRateFiscalPeriod(row.ValidityStartFiscalYear, row.ValidityStartFiscalPeriod)) ||
				!Number.isFinite(costRateFiscalPeriod(row.ValidityEndFiscalYear, row.ValidityEndFiscalPeriod)) ||
				![row.CostRateTotalAmount, row.CostRateFixedAmount, row.CostRateVarblAmount].some(v => v != null && String(v).trim() && Number.isFinite(Number(v))))) reads.proof.complete = false
			const rate = rates.find(row => {
				const amount = row.CostRateTotalAmount ?? row.CostRateFixedAmount ?? row.CostRateVarblAmount
				return fields.every(([field, value]) => String(row[field] ?? '').trim() === value) &&
					amount != null && String(amount).trim() !== '' && Number.isFinite(Number(amount)) &&
					costRateFiscalPeriod(row.ValidityStartFiscalYear, row.ValidityStartFiscalPeriod) <= start &&
					costRateFiscalPeriod(row.ValidityEndFiscalYear, row.ValidityEndFiscalPeriod) >= end
			})
			if (rate) return rate
		}
		if (reads.proof) reads.proof.exhausted++
		return null
	},

	async saveDemandCostRate(payload) {
		const { deliveryServiceOrg, activityType, workItem, workPackageId, wbsElementExternalID } = payload
		const currency = String(payload.currency || '').trim().toUpperCase()
		const amount = Number(payload.rate)
		const wbs = String(wbsElementExternalID || '').trim() || String(workPackageId || '').trim()
		if (!deliveryServiceOrg || !activityType || !wbs || !/^[A-Z]{3}$/.test(currency)
			|| !/^\d+(?:\.\d+)?$/.test(String(payload.rate)) || !Number.isFinite(amount)) {
			throw new Error('Enter a non-negative cost rate with a currency, activity type, delivery organization, and WBS.')
		}
		const start = v3FiscalPeriod(payload.workPackageStartDate)
		const end = v3FiscalPeriod(payload.workPackageEndDate)
		if (!(start <= end)) throw new Error('The work package must have valid start and end dates to save a cost rate.')

		const organization = await this.getDemandCostOrganization(deliveryServiceOrg)
		const { sourceCompanyCode, costCenter, controllingArea } = organization
		if (!sourceCompanyCode || !costCenter) throw new Error('The delivery organization has no company or cost center in SAP.')
		const key = JSON.stringify([sourceCompanyCode, costCenter, activityType])
		const previous = demandCostWrites.get(key)
		const write = (async () => {
			await previous?.catch(() => {})
			const existing = await this.getDemandCostRate(payload, organization, true)
			if (existing) {
				const uuid = String(existing.AccountingCostRateUUID || '')
				const existingCurrency = String(existing.Currency || '').trim().toUpperCase()
				if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid) || !/^[A-Z]{3}$/.test(existingCurrency)) {
					throw new Error('The matched SAP cost rate has no valid ID or currency.')
				}
				let rate = amount
				if (existingCurrency !== currency) {
					const [exchange] = await this.getCurrencyExchangeRates({ targetCurrency: currency, sourceCurrencies: [existingCurrency] })
					if (!exchange) throw new Error(`The exchange rate for ${existingCurrency} to ${currency} is unavailable.`)
					rate = exchange.quotation === 'indirect' ? amount * exchange.exchangeRate : amount / exchange.exchangeRate
				}
				const scale = Number(existing.CostRateScaleFactor) || 1
				const variableAmount = Number((rate * scale).toFixed(10))
				if (!Number.isFinite(variableAmount)) throw new Error('The converted cost rate is outside the supported range.')
				if (Number(existing.CostRateVarblAmount) !== variableAmount) {
					await patchToOData(`${SERVICE_COST_RATE_URL}(${uuid})`, {
						CostRateVarblAmount: variableAmount,
						Currency: existingCurrency,
					})
				}
			} else {
				if (!controllingArea) throw new Error('The delivery organization has no controlling area in SAP.')
				await postToOData(SERVICE_COST_RATE_URL, {
					CompanyCode: sourceCompanyCode,
					CostCenter: costCenter,
					ActivityType: activityType,
					Currency: currency,
					ControllingArea: controllingArea,
					WBSElementExternalID: wbs,
					WorkItem: String(workItem || '').trim(),
					ReceivingCompanyCode: '',
					IsIntercompanyRate: false,
					ValidityStartFiscalYear: String(Math.floor(start / 100)),
					ValidityStartFiscalPeriod: String(start % 100),
					ValidityEndFiscalYear: String(Math.floor(end / 100)),
					ValidityEndFiscalPeriod: String(end % 100),
					CostRateVarblAmount: amount,
					CostRateScaleFactor: 1,
					CostCtrActivityTypeQtyUnit: payload.unit || 'H',
				})
			}
			for (let attempt = 0; attempt < 3; attempt += 1) {
				const refreshed = await this.getDemandCostRate(payload, organization, true)
				if (refreshed) return refreshed
				await delay(300)
			}
			throw new Error('SAP accepted the cost rate, but it could not be read back yet. Recalculate to check it before retrying.')
		})()
		demandCostWrites.set(key, write)
		try {
			return await write
		} finally {
			if (demandCostWrites.get(key) === write) demandCostWrites.delete(key)
		}
	},

	async getCurrencyExchangeRates({ targetCurrency, sourceCurrencies = [] }) {
		const target = String(targetCurrency || '').trim().toUpperCase()
		const sources = [...new Set(sourceCurrencies.map(currency => String(currency || '').trim().toUpperCase()).filter(currency => currency && currency !== target))]
		if (!target || !sources.length) return []

		const sourceFilter = sources.map(source => `SourceCurrency eq '${toSafeODataString(source)}'`).join(' or ')
		const filter = `(ExchangeRateType eq 'M' or ExchangeRateType eq 'P') and TargetCurrency eq '${toSafeODataString(target)}' and (${sourceFilter})`
		const query = new URLSearchParams({ $filter: filter, $format: 'json' })
		const rows = await fetchAllODataCollection(`${EXCHANGE_RATE_URL}?${query.toString()}`)
		const today = new Date().toISOString().slice(0, 10)
		const latestBySource = new Map()
		for (const row of rows) {
			const exchangeRateType = String(row.ExchangeRateType || '').trim().toUpperCase()
			if (exchangeRateType !== 'M' && exchangeRateType !== 'P') continue
			if (String(row.TargetCurrency || '').trim().toUpperCase() !== target) continue
			const sourceCurrency = String(row.SourceCurrency || '').trim().toUpperCase()
			if (!sources.includes(sourceCurrency)) continue
			const rate = Number(row.ExchangeRate)
			const effectiveDate = normalizeSapDate(row.ExchangeRateEffectiveDate)
			if (!effectiveDate || effectiveDate > today || !Number.isFinite(rate) || rate === 0) continue
			const latest = latestBySource.get(sourceCurrency)
			const preferSameDateM = effectiveDate === latest?.effectiveDate && exchangeRateType === 'M' && latest.exchangeRateType === 'P'
			if (!latest || effectiveDate > latest.effectiveDate || preferSameDateM) latestBySource.set(sourceCurrency, {
				sourceCurrency,
				targetCurrency: target,
				exchangeRateType,
				effectiveDate,
				exchangeRate: Math.abs(rate),
				quotation: rate < 0 ? 'indirect' : 'direct',
			})
		}
		return [...latestBySource.values()]
	},

	async getDemandRevenueRates({ projectId, customer, salesOrganization, workPackageStartDate, workPackageEndDate, rows = [] }, onlyTable507 = false) {
		const materialKeys = [...new Set(rows.map(row => String(row.material || '').trim()).filter(Boolean))]
		const proof = onlyTable507 ? { complete: Boolean(projectId && customer && materialKeys.length) } : undefined
		const validityByMaterial = new Map()
		await Promise.all(materialKeys.flatMap(material => (onlyTable507 ? ['PSP0'] : ['PCP0', 'PSP0']).map(async conditionType => {
			const filter = `ConditionType eq '${conditionType}' and Material eq '${toSafeODataString(material)}'`
			const query = new URLSearchParams({ $filter: filter, $format: 'json' })
			const records = await fetchAllODataCollection(`${PRICING_CONDITION_VALIDITY_URL}?${query.toString()}`, proof)
			if (proof && records.some(row => !row?.ConditionRecord || !normalizeSapDate(row.ConditionValidityStartDate) ||
				!normalizeSapDate(row.ConditionValidityEndDate))) proof.complete = false
			validityByMaterial.set(`${conditionType}:${material}`, records)
		})))

		const matches = rows.map(row => {
			const material = String(row.material || '').trim()
			if (!material || row.billable === false) return null
			const packageStart = normalizeWorkPackageDate(row.workPackageStartDate ?? workPackageStartDate)
			const packageEnd = normalizeWorkPackageDate(row.workPackageEndDate ?? workPackageEndDate)
			if (proof && (!packageStart || !packageEnd || packageStart > packageEnd ||
				!String(row.deliveryServiceOrg || '').trim() || !String(row.workPackage || '').trim())) proof.complete = false
			if (!packageStart || !packageEnd || packageStart > packageEnd) return null
			const org = String(row.deliveryServiceOrg || '').trim()
			const workItem = String(row.workItem || '').trim()
			const workPackage = String(row.workPackage || '').trim()
			const table507 = { type: 'PSP0', table: '507', fields: { EngagementProjectServiceOrg: org, Customer: String(customer || '').trim(), WorkPackage: workPackage } }
			const conditions = onlyTable507 ? [table507] : [
				{ type: 'PCP0', table: '4PB', fields: { EngagementProject: String(projectId || '').trim() } },
				{ type: 'PSP0', table: '509', fields: { EngagementProjectServiceOrg: org, WorkItem: workItem } },
				table507,
				{ type: 'PSP0', table: '508', fields: { EngagementProjectServiceOrg: org, Customer: String(customer || '').trim() } },
				{ type: 'PSP0', table: '505', fields: { EngagementProjectServiceOrg: org } },
				{ type: 'PSP0', table: '304', fields: { SalesOrganization: String(salesOrganization ?? '').trim() } },
			]
			const orderedConditions = row.type === 'service' && !onlyTable507
				? [table507, ...conditions.filter(condition => condition.table !== '507')]
				: conditions
			const prioritizedMatches = []
			for (let priority = 0; priority < orderedConditions.length; priority += 1) {
				const condition = orderedConditions[priority]
				const validityRecords = validityByMaterial.get(`${condition.type}:${material}`) || []
				const matching = validityRecords.filter(record => {
					const startDate = normalizeSapDate(record.ConditionValidityStartDate)
					const endDate = normalizeSapDate(record.ConditionValidityEndDate)
					return (!onlyTable507 || !isSapTrue(record.ConditionIsDeleted)) &&
						Object.entries(condition.fields).every(([field, expected]) => expected && String(record[field] || '').trim() === expected) &&
						startDate && startDate <= packageStart && endDate && endDate >= packageEnd
				}).sort((left, right) => normalizeSapDate(right.ConditionValidityStartDate).localeCompare(normalizeSapDate(left.ConditionValidityStartDate)))
				prioritizedMatches.push(...matching
					.filter(record => record.ConditionRecord)
					.map(record => ({
						conditionRecord: String(record.ConditionRecord),
						conditionType: condition.type,
						conditionTable: condition.table,
						priority: priority + 1,
					})))
			}
			return prioritizedMatches.length ? prioritizedMatches : null
		})

		const conditionRecordsByType = new Map()
		for (const match of matches.filter(Boolean).flat()) {
			const key = `${match.conditionType}:${match.conditionTable}`
			const records = conditionRecordsByType.get(key) || new Set()
			records.add(match.conditionRecord)
			conditionRecordsByType.set(key, records)
		}
		const detailsByRecord = new Map()
		if (conditionRecordsByType.size) {
			const details = (await Promise.all([...conditionRecordsByType.entries()].flatMap(([key, records]) => {
				const [conditionType, conditionTable] = key.split(':')
				const conditionRecords = [...records]
				return Array.from({ length: Math.ceil(conditionRecords.length / 30) }, async (_, chunkIndex) => {
					const chunk = conditionRecords.slice(chunkIndex * 30, chunkIndex * 30 + 30)
					const conditionRecordFilter = chunk.map(id => `ConditionRecord eq '${toSafeODataString(id)}'`).join(' or ')
					const filter = `(${conditionRecordFilter}) and ConditionTable eq '${conditionTable}' and ConditionType eq '${conditionType}' and ConditionReleaseStatus eq ''`
					const query = new URLSearchParams({ $filter: filter, $format: 'json' })
					return fetchAllODataCollection(`${PRICING_CONDITION_RECORD_URL}?${query.toString()}`)
				})
			}))).flat()
			for (const detail of details) {
				if (detail.ConditionIsDeleted === true || String(detail.ConditionIsDeleted).trim().toLowerCase() === 'true') continue
				if (String(detail.ConditionReleaseStatus || '').trim() !== '') continue
				if (!onlyTable507 && !Number.isFinite(Number(detail.ConditionRateValue))) continue
				const key = `${detail.ConditionType}:${detail.ConditionTable}:${detail.ConditionRecord}`
				const current = detailsByRecord.get(key) || []
				current.push(detail)
				detailsByRecord.set(key, current)
			}
			for (const detailsForRecord of detailsByRecord.values()) {
				detailsForRecord.sort((left, right) => Number(left.ConditionSequentialNumber || 0) - Number(right.ConditionSequentialNumber || 0))
			}
		}
		const results = matches.map((rowCandidates, rowIndex) => {
			for (const match of rowCandidates || []) {
				const detailKey = `${match.conditionType}:${match.conditionTable}:${match.conditionRecord}`
				const detail = detailsByRecord.get(detailKey)?.[0]
				if (detail) {
					const conditionRate = Number(detail.ConditionRateValue)
					const pricingQuantity = Number(detail.ConditionQuantity)
					const conditionQuantity = Number.isFinite(pricingQuantity) && pricingQuantity > 0 ? pricingQuantity : 1
					const unitRate = conditionRate / conditionQuantity
					return {
						conditionRecord: match.conditionRecord,
						priority: match.priority,
						// The app's demand detail endpoint already exposes the SAP condition
						// amount as the rate for an additional resource. Keep recalculation
						// consistent with that value: dividing by ConditionQuantity here
						// can inflate the unit price when SAP stores a fractional condition
						// quantity (for example 0.01).
						rate: conditionRate,
						unitRate,
						conditionQuantity,
						currency: onlyTable507
							? detail.ConditionRateValueUnit || detail.ConditionCurrency || ''
							: detail.ConditionCurrency || detail.ConditionRateValueUnit || '',
						unit: detail.ConditionQuantityUnit || '',
					}
				}
			}
			return null
		})
		// A matched validity record with a missing detail is ambiguous.
		if (proof?.complete && !conditionRecordsByType.size && results.every(row => row === null)) confirmedRateReads.add(results)
		return results
	},

	async saveDemandRevenueRate({ material, deliveryServiceOrg, customer, workPackage, workPackageStartDate, workPackageEndDate, rate, currency, unit, perUnit = false }) {
		const product = String(material || '').trim()
		const org = String(deliveryServiceOrg || '').trim()
		const customerCode = String(customer || '').trim()
		const packageId = String(workPackage || '').trim()
		const amount = String(rate ?? '').trim()
		const conditionCurrency = String(currency || '').trim().toUpperCase()
		if (!product || !org || !customerCode || !packageId) {
			throw new Error('Material, delivery service organization, customer, and work package are required for table 507 pricing.')
		}
		if (!/^\d+(?:\.\d+)?$/.test(amount) || !Number.isFinite(Number(amount)) || !/^[A-Z]{3}$/.test(conditionCurrency)) {
			throw new Error('Enter a valid non-negative revenue rate and currency.')
		}

		const validityStartDate = normalizeWorkPackageDate(workPackageStartDate)
		const validityEndDate = normalizeWorkPackageDate(workPackageEndDate)
		if (!validityStartDate || !validityEndDate || validityStartDate > validityEndDate) {
			throw new Error('The work package must have valid start and end dates to save a revenue rate.')
		}

		const key = JSON.stringify([product, org, customerCode, packageId])
		const previous = demandRevenueWrites.get(key)
		const write = (async () => {
			// Re-read SAP after any in-flight save for the same combination.
			await previous?.catch(() => {})
			const [existing] = await this.getDemandRevenueRates({
				customer: customerCode,
				workPackageStartDate: validityStartDate,
				workPackageEndDate: validityEndDate,
				rows: [{ material: product, deliveryServiceOrg: org, workPackage: packageId }],
			}, true)
			if (existing) {
				const { conditionRecord } = existing
				const existingCurrency = String(existing.currency || '').trim().toUpperCase()
				if (!/^[A-Z]{3}$/.test(existingCurrency)) throw new Error('The existing table 507 record has no valid pricing currency.')
				const recordAmount = perUnit ? String(Number(amount) * existing.conditionQuantity) : amount
				let existingCurrencyAmount = recordAmount
				if (existingCurrency !== conditionCurrency) {
					const [exchange] = await this.getCurrencyExchangeRates({
						targetCurrency: conditionCurrency,
						sourceCurrencies: [existingCurrency],
					})
					if (!exchange) throw new Error(`The exchange rate for ${existingCurrency} to ${conditionCurrency} is unavailable.`)
					const convertedAmount = exchange.quotation === 'indirect'
						? Number(recordAmount) * exchange.exchangeRate
						: Number(recordAmount) / exchange.exchangeRate
					existingCurrencyAmount = convertedAmount.toFixed(10).replace(/\.?0+$/, '')
				}
				if (existing.rate === Number(existingCurrencyAmount)) {
					return { action: 'unchanged', conditionRecord }
				}
				await patchToOData(
					`${PRICING_CONDITION_RECORD_URL}('${toSafeODataString(conditionRecord)}')`,
					{ ConditionRateValue: existingCurrencyAmount, ConditionRateValueUnit: existingCurrency },
					1,
					'required',
				)
				return { action: 'updated', conditionRecord }
			}

			const orgQuery = new URLSearchParams({
				$filter: `ProjectServiceOrganization eq '${toSafeODataString(org)}'`,
				$select: 'ProjSrvcOrgDistributionChannel',
				$top: '1',
			})
			const orgRows = normalizeODataCollection(await fetchJson(`${SERVICE_ORGANIZATION_URL}?${orgQuery.toString()}`))
			const distributionChannel = String(orgRows[0]?.ProjSrvcOrgDistributionChannel || '').trim()
			if (!distributionChannel) throw new Error(`SAP has no distribution channel for delivery organization ${org}.`)

			const payload = buildPricingCondition({
				table: '507',
				type: 'PSP0',
				fields: { Material: product, EngagementProjectServiceOrg: org, Customer: customerCode, WorkPackage: packageId, DistributionChannel: distributionChannel },
				amount,
				conditionCurrency,
				quantityUnit: String(unit || '').trim().toUpperCase() || 'H',
				validityStartDate,
				validityEndDate,
			})
			const created = await postToOData(PRICING_CONDITION_RECORD_URL, payload)
			return { action: 'created', conditionRecord: String(created?.ConditionRecord || created?.d?.ConditionRecord || '') }
		})()
		demandRevenueWrites.set(key, write)
		try {
			return await write
		} finally {
			if (demandRevenueWrites.get(key) === write) demandRevenueWrites.delete(key)
		}
	},

	async getProjectServicePrices({ projectId, salesOrganization }) {
		const today = new Date().toISOString().slice(0, 10)
		const readValidity = async filter => {
			const query = new URLSearchParams({ $filter: filter, $format: 'json' })
			return fetchAllODataCollection(`${PRICING_CONDITION_VALIDITY_URL}?${query.toString()}`)
		}
		const [standardRecords, projectRecords] = await Promise.all([
			readValidity(`ConditionType eq 'PSP0' and SalesOrganization eq '${toSafeODataString(salesOrganization)}'`),
			projectId ? readValidity(`ConditionType eq 'PCP0' and EngagementProject eq '${toSafeODataString(projectId)}'`) : Promise.resolve([]),
		])
		const standardActiveRecords = standardRecords.filter(record => {
			const start = normalizeSapDate(record.ConditionValidityStartDate)
			const end = normalizeSapDate(record.ConditionValidityEndDate)
			return (!record.ConditionValidityStartDate || Boolean(start && start <= today)) && (!record.ConditionValidityEndDate || Boolean(end && end >= today))
		})
		const projectActiveRecords = projectRecords.filter(record => {
			if (isSapTrue(record.ConditionIsExclusive) || isSapTrue(record.ConditionIsDeleted)) return false
			const start = normalizeSapDate(record.ConditionValidityStartDate)
			const end = normalizeSapDate(record.ConditionValidityEndDate)
			return (!record.ConditionValidityStartDate || Boolean(start && start <= today)) && (!record.ConditionValidityEndDate || Boolean(end && end >= today))
		})
		const readConditionDetails = async (records, table, type) => {
			const ids = [...new Set(records.map(record => String(record.ConditionRecord || '')).filter(Boolean))]
			if (!ids.length) return new Map()
			const idFilter = ids.map(id => `ConditionRecord eq '${toSafeODataString(id)}'`).join(' or ')
			const filter = `(${idFilter}) and ConditionTable eq '${table}' and ConditionType eq '${type}' and ConditionReleaseStatus eq ''`
			const query = new URLSearchParams({ $filter: filter, $format: 'json' })
			const details = await fetchAllODataCollection(`${PRICING_CONDITION_RECORD_URL}?${query.toString()}`)
			return new Map(details.filter(detail => String(detail.ConditionIsDeleted).toLowerCase() !== 'true').map(detail => [String(detail.ConditionRecord), detail]))
		}
		const [standardDetails, projectDetails] = await Promise.all([
			readConditionDetails(standardRecords, '304', 'PSP0'),
			readConditionDetails(projectActiveRecords, '4PB', 'PCP0'),
		])
		const latestProjectByMaterial = new Map()
		for (const record of projectActiveRecords) {
			const detail = projectDetails.get(String(record.ConditionRecord || ''))
			if (!detail || !Number.isFinite(Number(detail.ConditionRateValue))) continue
			const material = String(record.Material || '').trim()
			const current = latestProjectByMaterial.get(material)
			if (!current || normalizeSapDate(record.ConditionValidityStartDate) > normalizeSapDate(current.validityStartDate)) {
				latestProjectByMaterial.set(material, {
					conditionRecord: String(record.ConditionRecord),
					validityStartDate: normalizeSapDate(record.ConditionValidityStartDate),
					validityEndDate: normalizeSapDate(record.ConditionValidityEndDate),
					rate: String(detail.ConditionRateValue),
					currency: detail.ConditionCurrency || detail.ConditionRateValueUnit || '',
				})
			}
		}
		return standardRecords.map(record => {
			const detail = standardDetails.get(String(record.ConditionRecord || ''))
			if (!detail || !Number.isFinite(Number(detail.ConditionRateValue))) return null
			const material = String(record.Material || '').trim()
			return {
				material,
				standardConditionRecord: String(record.ConditionRecord),
				validityStartDate: normalizeSapDate(record.ConditionValidityStartDate),
				validityEndDate: normalizeSapDate(record.ConditionValidityEndDate),
				current: standardActiveRecords.includes(record),
				standardRate: String(detail.ConditionRateValue),
				standardCurrency: detail.ConditionCurrency || detail.ConditionRateValueUnit || '',
				unit: detail.ConditionQuantityUnit || '',
				projectPrice: latestProjectByMaterial.get(material) || null,
			}
		}).filter(Boolean).sort((left, right) => left.material.localeCompare(right.material) || right.validityStartDate.localeCompare(left.validityStartDate))
	},

	async updateProjectServicePrice({ projectId, material, rate, currency, unit, validityStartDate, validityEndDate }) {
		const project = String(projectId || '').trim()
		const product = String(material || '').trim()
		const amount = Number(rate)
		const conditionCurrency = String(currency || '').trim().toUpperCase()
		const quantityUnit = String(unit || 'H').trim()
		if (!project || !product) throw new Error('Project ID and service material are required to save project pricing.')
		if (!Number.isFinite(amount) || amount < 0) throw new Error('Enter a valid project-specific service price.')
		if (!conditionCurrency) throw new Error('A currency is required to save project pricing.')

		const validityFilter = `ConditionType eq 'PCP0' and EngagementProject eq '${toSafeODataString(project)}' and Material eq '${toSafeODataString(product)}'`
		const validityQuery = new URLSearchParams({ $filter: validityFilter, $format: 'json' })
		const validityRecords = await fetchAllODataCollection(`${PRICING_CONDITION_VALIDITY_URL}?${validityQuery.toString()}`)
		const eligibleRecords = validityRecords
			.filter(record => String(record.EngagementProject || '').trim() === project &&
				String(record.Material || '').trim() === product &&
				String(record.ConditionType || '').trim() === 'PCP0' &&
				!isSapTrue(record.ConditionIsExclusive) &&
				// SAP exposes ConditionIsDeleted on the condition record entity; the
				// validity entity may omit it. Reject an explicitly deleted validity
				// row, but let the condition record detail determine update eligibility.
				!isSapTrue(record.ConditionIsDeleted))
			.sort((left, right) => normalizeSapDate(right.ConditionValidityStartDate).localeCompare(normalizeSapDate(left.ConditionValidityStartDate)))
		const recordIds = [...new Set(eligibleRecords.map(record => String(record.ConditionRecord || '').trim()).filter(Boolean))]
		let detailsById = new Map()
		if (recordIds.length) {
			const idFilter = recordIds.map(id => `ConditionRecord eq '${toSafeODataString(id)}'`).join(' or ')
			const detailFilter = `(${idFilter}) and ConditionTable eq '4PB' and ConditionType eq 'PCP0'`
			const detailQuery = new URLSearchParams({ $filter: detailFilter, $format: 'json' })
			const details = await fetchAllODataCollection(`${PRICING_CONDITION_RECORD_URL}?${detailQuery.toString()}`)
			detailsById = new Map(details.map(detail => [String(detail.ConditionRecord || '').trim(), detail]))
		}

		const existingValidity = eligibleRecords.find(record => {
			const detail = detailsById.get(String(record.ConditionRecord || '').trim())
			return detail && isSapFalse(detail.ConditionIsDeleted) && String(detail.ConditionReleaseStatus || '').trim() === ''
		})
		if (existingValidity) {
			const conditionRecord = String(existingValidity.ConditionRecord).trim()
			const detail = detailsById.get(conditionRecord)
			const updatePayload = {
				ConditionRateValue: String(amount),
				ConditionRateValueUnit: conditionCurrency,
				ConditionRateAmount: String(amount),
				ConditionCurrency: conditionCurrency,
				ConditionQuantity: String(detail.ConditionQuantity || '1'),
				ConditionQuantityUnit: quantityUnit || detail.ConditionQuantityUnit || 'H',
				ConditionCalculationType: detail.ConditionCalculationType || 'C',
			}
			await patchToOData(`${PRICING_CONDITION_RECORD_URL}('${toSafeODataString(conditionRecord)}')`, updatePayload, 1, true)
			return { status: 'success', action: 'updated', conditionRecord }
		}

		const createPayload = buildPricingCondition({
			table: '4PB', type: 'PCP0', fields: { EngagementProject: project, Material: product },
			amount, conditionCurrency, quantityUnit, validityStartDate, validityEndDate,
		})
		const created = await postToOData(PRICING_CONDITION_RECORD_URL, createPayload)
		return { status: 'success', action: 'created', conditionRecord: String(created?.ConditionRecord || created?.d?.ConditionRecord || '') }
	},

	async getProfitCenterByCode(code) {
		const safeCode = toSafeODataString(code)
		const query = new URLSearchParams({
			$format: 'json',
			$filter: `ProfitCenter eq '${safeCode}'`,
		})
		const payload = await fetchJson(`${PROFIT_CENTER_URL}?${query.toString()}`)
		const all = normalizeODataCollection(payload)
		const selected = all.find(item => String(item.ProfitCenter || '').trim() === String(code || '').trim())
		return selected ? mapProfitCenter(selected) : null
	},

	async getCurrencies() {
		const payload = await fetchJson(CURRENCY_URL)
		return normalizeODataCollection(payload)
			.map(mapCurrency)
			.filter(item => item.code)
	},

	async getCustomersBySalesOrg(salesOrganization) {
		const encodedSalesOrg = encodeURIComponent(salesOrganization)
		const payload = await fetchJson(`${CUSTOMER_URL}?$filter=SalesOrganization eq '${encodedSalesOrg}'`)
		return normalizeODataCollection(payload)
			.map(item => mapCustomer(item))
			.filter(item => item.code && item.salesOrganization === salesOrganization)
	},

	async getProfitCenterCompanyAssignments() {
		const url = new URL(PROFIT_CENTER_COMPANY_ASSIGNMENT_URL)
		url.searchParams.set('$filter', 'PrftCtrIsAssignedToCompCode eq true')
		url.searchParams.set('$select', 'ProfitCenter,CompanyCode,PrftCtrIsAssignedToCompCode')
		const rows = await fetchAllODataCollection(url.toString())
		const companyCodesByProfitCenter = new Map()
		for (const row of rows) {
			const profitCenter = String(row.ProfitCenter ?? '').trim()
			const companyCode = String(row.CompanyCode ?? '').trim()
			if (!profitCenter || !companyCode || row.PrftCtrIsAssignedToCompCode !== true) continue
			const companyCodes = companyCodesByProfitCenter.get(profitCenter) || new Set()
			companyCodes.add(companyCode)
			companyCodesByProfitCenter.set(profitCenter, companyCodes)
		}
		return companyCodesByProfitCenter
	},

	async getCustomerData() {
		const rows = await fetchAllODataCollection(CUSTOMER_DATA_URL)
		const customersByCodeAndGroup = new Map()
		const companyCodesByCustomer = new Map()
		for (const row of rows) {
			const customer = mapCustomer(row, { additionalGroupOnly: true })
			if (!customer.code) continue
			const companyCode = String(row.CompanyCode ?? '').trim()
			if (companyCode) {
				const companyCodes = companyCodesByCustomer.get(customer.code) || new Set()
				companyCodes.add(companyCode)
				companyCodesByCustomer.set(customer.code, companyCodes)
			}
			const key = `${customer.code}::${customer.customerGroup}`
			if (!customersByCodeAndGroup.has(key)) customersByCodeAndGroup.set(key, customer)
		}
		return [...customersByCodeAndGroup.values()].map(customer => ({
			...customer,
			companyCodes: [...(companyCodesByCustomer.get(customer.code) || [])],
		}))
	},

	async getPaymentTermOptions() {
		const query = new URLSearchParams({ $format: 'json' })
		const rows = await fetchAllODataCollection(`${PAYMENT_TERMS_CATALOG_URL}?${query.toString()}`)
		const options = new Map()
		for (const row of rows) {
			const value = String(row.CustomerPaymentTerms || '').trim()
			const name = String(row.CustomerPaymentTermsName_1 || '').trim()
			if (value && (name || !options.has(value))) options.set(value, name ? `${value} - ${name}` : value)
		}
		return [...options].sort(([left], [right]) => left.localeCompare(right)).map(([value, label]) => ({ value, label }))
	},

	async getCustomerPaymentTerms({ customerCode, companyCode }) {
		const safeCustomerCode = toSafeODataString(customerCode)
		const safeCompanyCode = toSafeODataString(companyCode)
		const query = new URLSearchParams({
			$filter: `Customer eq '${safeCustomerCode}' and CompanyCode eq '${safeCompanyCode}'`,
			$format: 'json',
		})
		const rows = await fetchAllODataCollection(`${CUSTOMER_PAYMENT_TERMS_URL}?${query.toString()}`)
		const match = rows.find(row =>
			String(row.Customer || '').trim() === String(customerCode || '').trim() &&
			String(row.CompanyCode || '').trim() === String(companyCode || '').trim(),
		)
		return {
			paymentTerms: match?.CustomerPaymentTerms || '',
			paymentTermsName: match?.CustomerPaymentTermsName || '',
		}
	},

	async getBusinessPartners() {
		if (Date.now() < businessPartnerRetryAt) return []
		const started = performance.now()
		pendingBusinessPartners ??= fetchAllODataCollection(BUSINESS_PARTNER_URL)
			.then(rows => rows.map(mapBusinessPartner).filter(item => item.id))
			.then(partners => {
				businessPartnerRetryAt = 0
				return partners
			})
			.catch(error => {
				if (error?.status === 403) {
					const message = String(error.details?.sapResponse || '')
					const reason = /blocked by (SAP )?UCON/i.test(message) ? 'ucon'
						: /not authorized|no authori[sz]ation|insufficient privilege/i.test(message) ? 'authorization'
						: /communication arrangement/i.test(message) ? 'communication_arrangement' : 'unspecified'
					console.warn(JSON.stringify({ event: 'business_partner_denied', status: 403, reason, ms: Math.round(performance.now() - started) }))
					if (reason === 'ucon') {
						businessPartnerRetryAt = Date.now() + 30 * 60 * 1000
						return []
					}
				}
				throw error
			})
			.finally(() => { pendingBusinessPartners = undefined })
		return pendingBusinessPartners
	},

	async getWorkforceDirectory({ includeSbu = false } = {}) {
		// The SBU and standard views read the same raw rows, then map independently.
		if (!workforceRowsInFlight) {
			const pending = fetchAllODataCollection(`${WORKFORCE_ENTITY_URL}?$format=json`)
				.finally(() => { if (workforceRowsInFlight === pending) workforceRowsInFlight = undefined })
			workforceRowsInFlight = pending
		}
		const rows = await workforceRowsInFlight
		if (!includeSbu) return rows.map(mapWorkforcePerson).filter(item => item.person)

		const profitCenterByCostCenter = new Map()
		const profitCentersByCode = new Map()
		const buNameByHierarchy = new Map()
		if (rows.some(item => String(item.CostCenter || '').trim())) {
			const today = new Date().toISOString().slice(0, 10)
			const query = new URLSearchParams({
				$select: 'CostCenter,ProfitCenter',
				$filter: `ValidityStartDate le ${today} and ValidityEndDate ge ${today}`,
			})
			const [costCenters, profitCenters, businessUnits] = await Promise.all([
				fetchAllODataCollection(`${COST_CENTER_URL}?${query.toString()}`).catch(() => []),
				this.getProfitCenters({ allowMasterFallback: true }).catch(() => []),
				this.getBusinessUnits().catch(() => []),
			])

			for (const item of costCenters) {
				const costCenter = String(item.CostCenter || '').trim()
				const profitCenter = String(item.ProfitCenter || '').trim()
				if (!costCenter || !profitCenter) continue
				const existing = profitCenterByCostCenter.get(costCenter)
				profitCenterByCostCenter.set(costCenter, existing === undefined || existing === profitCenter ? profitCenter : '')
			}
			for (const item of profitCenters) {
				const code = String(item.code || '').trim()
				if (code) profitCentersByCode.set(code, item)
			}
			for (const { hierarchyId, name } of businessUnits) {
				if (!hierarchyId) continue
				const existing = buNameByHierarchy.get(hierarchyId)
				buNameByHierarchy.set(hierarchyId, existing === undefined || existing === name ? name : '')
			}
		}

		return rows.map(item => {
			const profitCenterCode = profitCenterByCostCenter.get(String(item.CostCenter || '').trim())
			const profitCenter = profitCentersByCode.get(profitCenterCode)
			const hierarchyId = String(profitCenter?.standardHierarchy || '').trim()
			const sbuName = String(profitCenter?.name || '').trim()
			return {
				...mapWorkforcePerson(item),
				buName: buNameByHierarchy.get(hierarchyId) || String(profitCenter?.buName || '').trim(),
				sbuName: sbuName === profitCenterCode ? '' : sbuName,
			}
		}).filter(item => item.person)
	},

	async createProject(projectPayload) {
		const payload = await postToOData(PROJECT_SET_URL, projectPayload)
		const data = normalizeODataEntity(payload)
		const generatedProjectId = data?.ProjectID || data?.d?.ProjectID || ''
		if (!generatedProjectId) {
			throw new Error('SAP response did not return ProjectID.')
		}
		return {
			projectId: generatedProjectId,
			raw: payload,
		}
	},

	async createProjectRole(rolePayload) {
		await postToOData(PROJECT_ROLE_SET_URL, rolePayload)
		return { ok: true }
	},

	async getProjectRoles(projectId) {
		const safeProjectId = toSafeODataString(projectId)
		const query = new URLSearchParams({ $filter: `ProjectID eq '${safeProjectId}'`, $top: '100' })
		const payload = await fetchJson(`${PROJECT_ROLE_SET_URL}?${query.toString()}`)
		return normalizeODataCollection(payload)
	},

	async getProjectNatures() {
		const rows = await fetchAllODataCollection(`${PROJECT_NATURE_SET_URL}?${new URLSearchParams({ $top: '1000' }).toString()}`)
		return rows
			.map(item => ({ code: String(item.Code || '').trim(), name: String(item.Description || item.Code || '').trim() }))
			.filter(item => item.code)
	},

	async updateProjectStage(projectId, projectStage) {
		const safeProjectId = toSafeODataString(projectId)
		await patchToOData(`${PROJECT_SET_URL}('${safeProjectId}')`, { ProjectStage: projectStage })
		return { ok: true }
	},

	async updateProject(projectId, projectPayload) {
		const safeProjectId = toSafeODataString(projectId)
		await patchToOData(`${PROJECT_SET_URL}('${safeProjectId}')`, projectPayload)
		return { ok: true }
	},

	async deleteProjectRole(projectId, projectRoleId) {
		const safeProjectId = toSafeODataString(projectId)
		const safeRoleId = toSafeODataString(projectRoleId)
		await deleteFromOData(`${PROJECT_ROLE_SET_URL}(ProjectID='${safeProjectId}',ProjectRoleID='${safeRoleId}')`)
	},

	async updateProjectRole(projectId, projectRoleId, businessPartnerId) {
		const safeProjectId = toSafeODataString(projectId)
		const safeProjectRoleId = toSafeODataString(projectRoleId)
		await patchToOData(
			`${PROJECT_ROLE_SET_URL}(ProjectID='${safeProjectId}',ProjectRoleID='${safeProjectRoleId}')`,
			{ BusinessPartnerID: businessPartnerId },
		)
		return { ok: true }
	},

	async generateWorkPackageId(projectId) {
		const existingIds = await loadWorkPackageIds(projectId)
		return buildNextWorkPackageId(projectId, existingIds)
	},

	async getExistingWorkPackageIds({ projectId, workPackageIds }) {
		const safeProjectId = toSafeODataString(projectId)
		const found = new Set()
		for (let offset = 0; offset < workPackageIds.length; offset += 25) {
			const ids = workPackageIds.slice(offset, offset + 25).map(toSafeODataString).filter(Boolean)
			if (!ids.length) continue
			const filter = `ProjectID eq '${safeProjectId}' and (${ids.map(id => `WorkPackageID eq '${id}'`).join(' or ')})`
			const query = new URLSearchParams({ $select: 'WorkPackageID', $filter: filter, $top: '1000', $format: 'json' })
			const payload = await fetchJson(`${WORK_PACKAGE_SET_URL}?${query.toString()}`)
			for (const item of normalizeODataCollection(payload)) if (item.WorkPackageID) found.add(String(item.WorkPackageID))
		}
		return [...found]
	},

	// Overview and full workspace use the same authoritative title fields.
	projectHeader(project, fallbackId = '') {
		return {
			id: project.ProjectID || fallbackId,
			name: project.ProjectName || project.ProjectDescription || fallbackId,
		}
	},

	async getProjectWorkspace(projectId, cacheRead = false) {
		const [project, packagesResult] = await Promise.all([
			timeDependency('ProjectSet', () => {
				if (!cacheRead) return loadProjectDetailsById(projectId)
				let direct = true
				return cachedProjectRead('header:' + projectId,
					() => loadProjectDetailsById(projectId, () => { direct = false }),
					row => direct && row.ProjectID === projectId)
			}),
			Promise.allSettled([this.getProjectWorkPackages(projectId, cacheRead)]).then(([result]) => result),
		])
		if (!project) return null
		if (packagesResult.status === 'rejected') throw packagesResult.reason
		return { project, workPackages: packagesResult.value }
	},

	async getProjectWorkPackages(projectId, cacheRead = false) {
		if (cacheRead) return cachedProjectRead('wp:' + projectId, () => this.getProjectWorkPackages(projectId))
		const safeProjectId = toSafeODataString(projectId)
		const query = new URLSearchParams({ $filter: `ProjectID eq '${safeProjectId}'` })
		return timeDependency('WorkPackageSet', () => fetchAllODataCollection(`${WORK_PACKAGE_SET_URL}?${query.toString()}`))
	},

	async waitForDefaultWorkPackage(projectId) {
		const attempts = Number.isInteger(SAP_PROJECT_READY_RETRY_ATTEMPTS) && SAP_PROJECT_READY_RETRY_ATTEMPTS > 0
			? SAP_PROJECT_READY_RETRY_ATTEMPTS : 6
		for (let attempt = 1; attempt <= attempts; attempt += 1) {
			const packages = await this.getProjectWorkPackages(projectId)
			if (packages.length === 1) return packages[0]
			if (packages.length > 1) throw new Error('SAP returned more than one work package for the new project.')
			if (attempt < attempts) await delay(SAP_PROJECT_READY_RETRY_DELAY_MS)
		}
		throw new Error('The default work package is not yet visible in SAP.')
	},

	async getProjectForUpdate(projectId) {
		return loadProjectDetailsById(projectId)
	},

	async getRecentProjects() {
		const query = new URLSearchParams({ $top: '1000', $orderby: 'ChangedOn desc' })
		return fetchAllODataCollection(`${PROJECT_SET_URL}?${query.toString()}`)
	},

	async getCustomerProjectSalesOrders() {
		const query = new URLSearchParams({ $top: '5000' })
		return fetchAllODataCollection(`${CUSTOMER_PROJECT_SALES_ORDER_URL}?${query.toString()}`)
	},

	async getProjectBillingInstructions(projectId) {
		const endpoint = new URL(BILLING_INSTRUCTIONS_ENTITY, CUSTOMER_PROJECT_SALES_ORDER_URL)
		endpoint.search = new URLSearchParams({
			$filter: `CustomerProject eq '${toSafeODataString(projectId)}' and LongTextID eq '${BILLING_INSTRUCTIONS_TEXT_ID}'`,
			$format: 'json',
		}).toString()
		return fetchAllODataCollection(endpoint.toString())
	},

	async saveProjectBillingChanges(payload) {
		const key = payload.projectId.toUpperCase()
		const previous = projectBillingWrites.get(key)
		const write = (async () => {
			await previous?.catch(() => {})
			return this.writeProjectBillingChanges(payload)
		})()
		projectBillingWrites.set(key, write)
		try {
			return await write
		} finally {
			if (projectBillingWrites.get(key) === write) projectBillingWrites.delete(key)
		}
	},

	async writeProjectBillingChanges({ projectId, header, items }) {
		const project = toSafeODataString(projectId)
		const serviceRoot = new URL('.', CUSTOMER_PROJECT_SALES_ORDER_URL)
		const assignmentSet = 'A_CustProjSlsOrdItemWorkPckg'
		const projectKey = `CustomerProject='${project}'`
		const assignments = []
		let hasTransfer = false
		const patches = []
		if (Object.keys(header).length) patches.push({ method: 'PATCH', path: `A_CustProjSlsOrd(${projectKey})`, body: header })
		if (items.length) {
			const orders = await this.getProjectBillingSalesOrders(projectId)
			const current = new Map(orders.flatMap(order => order.__items.map(item => [String(item.SalesOrderItem), {
				...item,
				TransactionCurrency: String(item.TransactionCurrency || '').trim() || String(order.TransactionCurrency || '').trim(),
			}])))
			const desired = new Map(items.filter(item => item.workPackageIds).map(item => [item.salesOrderItem, item.workPackageIds]))
			const assignedByItem = new Map([...current].map(([id, item]) => [id, new Set(
				item.__workPackages.map(entry => String(entry.WorkPackage || entry.WorkPackageID || '').trim()).filter(Boolean),
			)]))
			const currentOwners = new Map([...assignedByItem].flatMap(([id, packages]) => [...packages].map(workPackage => [workPackage, id])))
			const owners = new Set()
			for (const [id, assigned] of assignedByItem) {
				for (const workPackage of desired.get(id) || assigned) {
					if (owners.has(workPackage)) throw new Error(`Work package ${workPackage} is assigned to more than one billing item.`)
					owners.add(workPackage)
				}
			}
			const instructionTexts = items.some(item => item.billingInstructions !== undefined)
				? await this.getProjectBillingInstructions(projectId)
				: []
			const pending = []
			for (const { salesOrderItem, workPackageIds, billingInstructions, fields } of items) {
				const item = current.get(salesOrderItem)
				if (!item) throw new Error(`Billing item ${salesOrderItem} was not found in SAP.`)
				const itemKey = `${projectKey},SalesOrderItem='${toSafeODataString(salesOrderItem)}'`
				if (workPackageIds) {
					const assigned = assignedByItem.get(salesOrderItem)
					for (const workPackage of assigned) {
						if (!workPackageIds.includes(workPackage)) pending.push({
							salesOrderItem, workPackage, method: 'DELETE',
							path: `${assignmentSet}(${itemKey},WorkPackage='${toSafeODataString(workPackage)}')`,
						})
					}
					for (const workPackage of workPackageIds) {
						if (!assigned.has(workPackage)) pending.push({
							salesOrderItem, workPackage, method: 'POST', path: assignmentSet,
							body: { CustomerProject: projectId, SalesOrderItem: salesOrderItem, WorkPackage: workPackage },
						})
					}
				}
				if (billingInstructions !== undefined) {
					const existing = findBillingInstructionsText(instructionTexts, salesOrderItem)
					if (existing && (existing.LongText ?? '') !== billingInstructions) {
						const textItem = toSafeODataString(existing.SalesOrderItem)
						const language = toSafeODataString(existing.Language)
						const path = `${BILLING_INSTRUCTIONS_ENTITY}(${projectKey},SalesOrderItem='${textItem}',Language='${language}',LongTextID='${BILLING_INSTRUCTIONS_TEXT_ID}')`
						patches.push({ method: 'PATCH', path, body: { LongText: billingInstructions } })
					} else if (!existing && billingInstructions) {
						patches.push({
							method: 'POST',
							path: BILLING_INSTRUCTIONS_ENTITY,
							body: {
								CustomerProject: projectId,
								SalesOrderItem: salesOrderItem,
								Language: BILLING_INSTRUCTIONS_LANGUAGE,
								LongTextID: BILLING_INSTRUCTIONS_TEXT_ID,
								LongText: billingInstructions,
							},
						})
					}
				}
				if (Object.keys(fields).length) {
					if (!item.TransactionCurrency) throw new Error(`SAP did not return a transaction currency for billing item ${salesOrderItem}.`)
					patches.push({
						method: 'PATCH',
						path: `A_CustProjSlsOrdItem(${itemKey})`,
						body: { ...fields, TransactionCurrency: item.TransactionCurrency },
					})
				}
			}
			hasTransfer = pending.some(change => change.method === 'POST' && currentOwners.has(change.workPackage))
			// Assign any available replacement before removing an item's last package.
			while (pending.length) {
				const nextAddition = pending.findIndex(change => change.method === 'POST' && !currentOwners.has(change.workPackage))
				const nextRemoval = nextAddition < 0 ? pending.findIndex(change => change.method === 'DELETE'
					&& (assignedByItem.get(change.salesOrderItem).size > 1 || desired.get(change.salesOrderItem)?.length === 0)) : -1
				const next = nextAddition >= 0 ? nextAddition : nextRemoval
				if (next < 0) {
					const blockedItems = [...new Set(pending.filter(change => change.method === 'DELETE').map(change => change.salesOrderItem))]
					throw new Error(`Billing items ${blockedItems.join(', ')} cannot exchange their last assigned work packages in this save. Assign an unassigned replacement to one of these items before saving the exchange.`)
				}
				const [change] = pending.splice(next, 1)
				const assigned = assignedByItem.get(change.salesOrderItem)
				if (change.method === 'POST') {
					assigned.add(change.workPackage)
					currentOwners.set(change.workPackage, change.salesOrderItem)
				} else {
					assigned.delete(change.workPackage)
					currentOwners.delete(change.workPackage)
				}
				assignments.push(change)
			}
		}
		const endpointFor = path => new URL(path.replace(/#/g, '%23').replace(/\?/g, '%3F'), serviceRoot)
		const applyAssignment = async (change, undo = false) => {
			const assign = (change.method === 'POST') !== undo
			if (assign) {
				await postToOData(endpointFor(assignmentSet).toString(), {
					CustomerProject: projectId,
					SalesOrderItem: change.salesOrderItem,
					WorkPackage: change.workPackage,
				})
			} else {
				const item = toSafeODataString(change.salesOrderItem)
				const workPackage = toSafeODataString(change.workPackage)
				await deleteFromOData(endpointFor(`${assignmentSet}(${projectKey},SalesOrderItem='${item}',WorkPackage='${workPackage}')`).toString())
			}
		}
		const completed = []
		try {
			// SAP validates assignment ownership against committed data. Moves
			// need a separate committed request for each assignment change.
			if (hasTransfer) {
				for (const change of assignments) {
					await applyAssignment(change)
					completed.push(change)
				}
			}
			return await this.writeProjectBillingBatch(serviceRoot, hasTransfer ? patches : [...assignments, ...patches])
		} catch (error) {
			if (!hasTransfer) throw error
			const status = error?.details?.status
			if (!error.billingRejected && !(status >= 400 && status < 500)) {
				throw new Error(`${error.message} SAP did not confirm the final assignments. Reload Billing before retrying.`)
			}
			try {
				for (const change of completed.reverse()) await applyAssignment(change, true)
			} catch {
				throw new Error(`${error.message} Some assignment changes could not be restored. Reload Billing to check the current SAP assignments.`)
			}
			throw error
		}
	},

	async writeProjectBillingBatch(serviceRoot, operations) {
		return withSapWriteSlot(async () => {
			if (!operations.length) return { ok: true }
			const batch = `batch_${crypto.randomUUID()}`
			const changeset = `changeset_${crypto.randomUUID()}`
			const body = [
				`--${batch}`, `Content-Type: multipart/mixed; boundary=${changeset}`, '',
				...operations.flatMap(({ method, path, body }, index) => [
					`--${changeset}`, 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', `Content-ID: ${index + 1}`, '',
					`${method} ${new URL(path.replace(/#/g, '%23').replace(/\?/g, '%3F'), serviceRoot).pathname} HTTP/1.1`,
					'Accept: application/json',
					...(body ? ['Content-Type: application/json', '', JSON.stringify(body)] : ['']), '',
				]),
				`--${changeset}--`, `--${batch}--`, '',
			].join('\r\n')
			const csrf = await getCsrfToken(getCsrfEndpoint(CUSTOMER_PROJECT_SALES_ORDER_URL))
			// A dispatched mutation must settle without a client abort.
			{
				const response = await fetch(new URL('$batch', serviceRoot), {
					method: 'POST',
					headers: buildHeaders({ 'Content-Type': `multipart/mixed; boundary=${batch}`, Accept: 'multipart/mixed', 'x-csrf-token': csrf.token, Cookie: csrf.cookie }),
					body,
					redirect: 'error',
				})
				if (!response.ok) throw new Error(`SAP billing update failed (${response.status}): ${await parseError(response)}`)
				const result = await response.text()
				const parts = result.split(/(?=HTTP\/1\.[01] \d{3})/)
				const failure = parts.find(part => /^HTTP\/1\.[01] [45]/.test(part))
				if (failure) {
					const json = failure.match(/\{[\s\S]*\}(?=\s*(?:--|$))/)?.[0]
					let message = failure.split(/\r?\n/)[0]
					try { const error = JSON.parse(json).error; message = error.message?.value || error.message || message } catch { /* Use the SAP status if no JSON error is available. */ }
					throw Object.assign(new Error(`SAP rejected the billing changes: ${message}`), { billingRejected: true })
				}
				if (parts.filter(part => /^HTTP\/1\.[01] 2/.test(part)).length !== operations.length) {
					throw new Error('SAP did not confirm every billing update. Reload Billing before retrying.')
				}
				return { ok: true }
			}
		}, Buffer.byteLength(JSON.stringify(operations) ?? ""))
	},

	async createCustomerProjectSalesOrderItem({ projectId, salesOrderId, item }) {
		const safeProjectId = toSafeODataString(projectId)
		const safeSalesOrderId = toSafeODataString(salesOrderId)
		if (!safeProjectId || !safeSalesOrderId) throw new Error('Project and existing sales order are required to add a billing item.')
		return postToOData(CUSTOMER_PROJECT_SALES_ORDER_ITEM_URL, {
			...item,
			CustomerProject: safeProjectId,
		})
	},

	async getProjectSalesOrderSummary(projectId) {
		const safeProjectId = toSafeODataString(projectId)
		if (!safeProjectId) return { salesOrderId: '', existingItemNumbers: [], assignedWorkPackageIds: [] }
		const query = new URLSearchParams({
			$filter: `CustomerProject eq '${safeProjectId}'`,
			$expand: 'to_CustProjSlsOrdItem',
			$format: 'json',
			$top: '5',
		})
		const orders = normalizeODataCollection(await fetchJson(`${CUSTOMER_PROJECT_SALES_ORDER_URL}?${query.toString()}`))
		const order = orders.find(entry => String(entry.CustomerProject || entry.ProjectID || entry.Project || '').trim().toUpperCase() === safeProjectId.toUpperCase())
		if (!order) return { salesOrderId: '', existingItemNumbers: [], assignedWorkPackageIds: [] }
		const salesOrderId = String(order.SalesOrder || '').trim()
		let items = normalizeODataCollection(order.to_CustProjSlsOrdItem)
		const itemsUri = order.to_CustProjSlsOrdItem?.__deferred?.uri
		if (!items.length && itemsUri) {
			items = normalizeODataCollection(await fetchJson(new URL(itemsUri, CUSTOMER_PROJECT_SALES_ORDER_URL).toString()))
		}
		const existingItemNumbers = items
			.map(entry => Number(String(entry.SalesOrderItem || '').trim()))
			.filter(num => Number.isInteger(num) && num > 0)
		const wpLists = await Promise.all(items.map(async entry => {
			let wps = normalizeODataCollection(entry.to_CustProjSlsOrdItemWorkPckg)
			const wpsUri = entry.to_CustProjSlsOrdItemWorkPckg?.__deferred?.uri
			if (!wps.length && wpsUri) {
				try {
					wps = normalizeODataCollection(await fetchJson(new URL(wpsUri, CUSTOMER_PROJECT_SALES_ORDER_URL).toString()))
				} catch {
					return []
				}
			}
			return wps.map(wp => String(wp.WorkPackage || wp.WorkPackageID || '').trim()).filter(Boolean)
		}))
		const assignedWorkPackageIds = [...new Set(wpLists.flat())]
		return { salesOrderId, existingItemNumbers, assignedWorkPackageIds }
	},

	async createBillingItemsBatch(items) {
		return withSapWriteSlot(async () => {
			if (!Array.isArray(items) || !items.length) return []
			const csrfEndpoint = getCsrfEndpoint(CUSTOMER_PROJECT_SALES_ORDER_URL)
			const csrf = await getCsrfToken(csrfEndpoint)
			const batchUrl = new URL('$batch', CUSTOMER_PROJECT_SALES_ORDER_URL).toString()
			const batchBoundary = `batch_billing_${Date.now()}_${Math.random().toString(16).slice(2)}`
			const bodyPayload = items.map((item, index) => {
				const changeBoundary = `changeset_${index + 1}_${Math.random().toString(16).slice(2)}`
				return [
					`--${batchBoundary}`,
					`Content-Type: multipart/mixed; boundary=${changeBoundary}`,
					'',
					`--${changeBoundary}`,
					'Content-Type: application/http',
					'Content-Transfer-Encoding: binary',
					`Content-ID: ${index + 1}`,
					'',
					'POST A_CustProjSlsOrdItem HTTP/1.1',
					'Content-Type: application/json',
					'Accept: application/json',
					'',
					JSON.stringify(item),
					`--${changeBoundary}--`,
					'',
				].join('\r\n')
			}).join('') + `--${batchBoundary}--\r\n`
			// A dispatched mutation must settle without a client abort.
			try {
				const response = await fetch(batchUrl, {
					method: 'POST',
					headers: buildHeaders({ 'Content-Type': `multipart/mixed; boundary=${batchBoundary}`, Accept: 'multipart/mixed', 'x-csrf-token': csrf.token, Cookie: csrf.cookie }),
					body: bodyPayload,
					redirect: 'error',
				})
				const body = await response.text()
				if (!response.ok) throw makeSapError({ method: 'POST', url: batchUrl, status: response.status, details: body.slice(0, 2000), message: `SAP billing batch request failed (${response.status}).` })
				const results = items.map(() => ({ status: 'unknown', reason: 'SAP response did not include this billing item; verify in SAP before retrying.', rawStatus: 0 }))
				const responseParts = body.split(/(?=Content-Type:\s*application\/http\b)/i).filter(part => /^Content-Type:\s*application\/http\b/i.test(part.trimStart()))
				let responseOrder = 0
				for (const part of responseParts) {
					const contentId = part.match(/Content-ID:\s*["']?(\d+)["']?/i)?.[1]
					const resultIndex = contentId ? Number(contentId) - 1 : responseOrder
					responseOrder += 1
					if (!Number.isInteger(resultIndex) || resultIndex < 0 || resultIndex >= results.length) continue
					const status = part.match(/HTTP\/1\.[01]\s+(\d{3})\s*([^\r\n]*)/i)
					const code = status ? Number(status[1]) : 0
					let reason = status?.[2]?.trim() || ''
					const jsonStart = part.indexOf('{')
					if (jsonStart >= 0) {
						let depth = 0; let quoted = false; let escaped = false; let jsonEnd = -1
						for (let cursor = jsonStart; cursor < part.length; cursor += 1) {
							const char = part[cursor]
							if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue }
							if (char === '"') quoted = true
							else if (char === '{') depth += 1
							else if (char === '}' && --depth === 0) { jsonEnd = cursor + 1; break }
						}
						if (jsonEnd > jsonStart) {
							try {
								const data = JSON.parse(part.slice(jsonStart, jsonEnd))
								const message = data?.error?.message
								reason = typeof message === 'string' ? message : message?.value || data?.message || reason
							} catch { /* Keep the HTTP reason when SAP returns non-JSON error content. */ }
						}
					}
					if (!reason && code >= 400) reason = part.match(/<message[^>]*>([\s\S]*?)<\/message>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() || ''
					results[resultIndex] = {
						status: code >= 200 && code < 300 ? 'success' : code ? 'failed' : 'unknown',
						reason: code >= 200 && code < 300 ? '' : reason || (code ? `SAP rejected the request (${code}).` : 'SAP response did not include this billing item; verify in SAP before retrying.'),
						rawStatus: code,
					}
				}
				return results
			} catch (error) {
				if (error?.name === 'AbortError') {
					const timeoutError = new Error('SAP billing batch timed out. Verify created billing items in SAP before retrying.')
					timeoutError.code = 'sap-timeout'
					throw timeoutError
				}
				throw error
			}
		}, Buffer.byteLength(JSON.stringify(items) ?? ""))
	},

	async createBillingPlanItemsBatch(items) {
		return withSapWriteSlot(async () => {
			if (!Array.isArray(items) || !items.length) return []
			const csrfEndpoint = getCsrfEndpoint(CUSTOMER_PROJECT_SALES_ORDER_URL)
			const csrf = await getCsrfToken(csrfEndpoint)
			const batchUrl = new URL('$batch', CUSTOMER_PROJECT_SALES_ORDER_URL).toString()
			const batchBoundary = `batch_due_${Date.now()}_${Math.random().toString(16).slice(2)}`
			const bodyPayload = items.map((item, index) => {
				const changeBoundary = `changeset_${index + 1}_${Math.random().toString(16).slice(2)}`
				return [
					`--${batchBoundary}`,
					`Content-Type: multipart/mixed; boundary=${changeBoundary}`,
					'',
					`--${changeBoundary}`,
					'Content-Type: application/http',
					'Content-Transfer-Encoding: binary',
					`Content-ID: ${index + 1}`,
					'',
					'POST A_CustProjSlsOrdItmBillgPlnItm HTTP/1.1',
					'Content-Type: application/json',
					'Accept: application/json',
					'',
					JSON.stringify(item),
					`--${changeBoundary}--`,
					'',
				].join('\r\n')
			}).join('') + `--${batchBoundary}--\r\n`
			// A dispatched mutation must settle without a client abort.
			try {
				const response = await fetch(batchUrl, {
					method: 'POST',
					headers: buildHeaders({ 'Content-Type': `multipart/mixed; boundary=${batchBoundary}`, Accept: 'multipart/mixed', 'x-csrf-token': csrf.token, Cookie: csrf.cookie }),
					body: bodyPayload,
					redirect: 'error',
				})
				const body = await response.text()
				if (!response.ok) throw makeSapError({ method: 'POST', url: batchUrl, status: response.status, details: body.slice(0, 2000), message: `SAP billing due dates batch request failed (${response.status}).` })
				const results = items.map(() => ({ status: 'unknown', reason: 'SAP response did not include this billing due date; verify in SAP before retrying.', billingPlanItem: '', rawStatus: 0 }))
				const responseParts = body.split(/(?=Content-Type:\s*application\/http\b)/i).filter(part => /^Content-Type:\s*application\/http\b/i.test(part.trimStart()))
				let responseOrder = 0
				for (const part of responseParts) {
					const contentId = part.match(/Content-ID:\s*["']?(\d+)["']?/i)?.[1]
					const resultIndex = contentId ? Number(contentId) - 1 : responseOrder
					responseOrder += 1
					if (!Number.isInteger(resultIndex) || resultIndex < 0 || resultIndex >= results.length) continue
					const status = part.match(/HTTP\/1\.[01]\s+(\d{3})\s*([^\r\n]*)/i)
					const code = status ? Number(status[1]) : 0
					let reason = status?.[2]?.trim() || ''
					let billingPlanItem = ''
					const jsonStart = part.indexOf('{')
					if (jsonStart >= 0) {
						let depth = 0; let quoted = false; let escaped = false; let jsonEnd = -1
						for (let cursor = jsonStart; cursor < part.length; cursor += 1) {
							const char = part[cursor]
							if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue }
							if (char === '"') quoted = true
							else if (char === '{') depth += 1
							else if (char === '}' && --depth === 0) { jsonEnd = cursor + 1; break }
						}
						if (jsonEnd > jsonStart) {
							try {
								const data = JSON.parse(part.slice(jsonStart, jsonEnd))
								if (data?.d?.BillingPlanItem) billingPlanItem = String(data.d.BillingPlanItem).trim()
								const message = data?.error?.message
								reason = typeof message === 'string' ? message : message?.value || data?.message || reason
							} catch { /* Keep the HTTP reason when SAP returns non-JSON error content. */ }
						}
					}
					if (!reason && code >= 400) reason = part.match(/<message[^>]*>([\s\S]*?)<\/message>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() || ''
					results[resultIndex] = {
						status: code >= 200 && code < 300 ? 'success' : code ? 'failed' : 'unknown',
						reason: code >= 200 && code < 300 ? '' : reason || (code ? `SAP rejected the request (${code}).` : 'SAP response did not include this billing due date; verify in SAP before retrying.'),
						billingPlanItem,
						rawStatus: code,
					}
				}
				return results
			} catch (error) {
				if (error?.name === 'AbortError') {
					const timeoutError = new Error('SAP billing due dates batch timed out. Verify created due dates in SAP before retrying.')
					timeoutError.code = 'sap-timeout'
					throw timeoutError
				}
				throw error
			}
		}, Buffer.byteLength(JSON.stringify(items) ?? ""))
	},

	async getWorkPackageServices({ workPackageId }) {
		const query = new URLSearchParams({
			$filter: `WorkPackage eq '${toSafeODataString(workPackageId)}'`,
			$format: 'json',
			$top: '1000',
		})
		return normalizeODataCollection(await fetchJson(`${WORK_PACKAGE_SERVICES_URL}?${query.toString()}`))
	},

	async getServiceUnitOptions() {
		const query = new URLSearchParams({ $filter: "EngagementProjectResourceType eq '0SRV'", $format: 'json', $top: '1000' })
		return fetchAllODataCollection(`${PROJECT_DEMAND_ROLES_URL}?${query.toString()}`)
	},

	async getTeamRoleOptions() {
		const query = new URLSearchParams({ $filter: "EngagementProjectResourceType eq '0ACT'", $format: 'json', $top: '1000' })
		return fetchAllODataCollection(`${PROJECT_DEMAND_ROLES_URL}?${query.toString()}`)
	},

	async getAdditionalResourceOptions() {
		const query = new URLSearchParams({ $filter: "EngagementProjectResourceType eq '0ADL'", $format: 'json', $top: '1000' })
		return fetchAllODataCollection(`${PROJECT_DEMAND_ROLES_URL}?${query.toString()}`)
	},

	async getExpenseTypeOptions() {
		const query = new URLSearchParams({ $filter: "EngagementProjectResourceType eq '0EXP'", $format: 'json', $top: '1000' })
		return fetchAllODataCollection(`${PROJECT_DEMAND_ROLES_URL}?${query.toString()}`)
	},

	async getProjectBillingSalesOrders(projectId) {
		const safeProjectId = toSafeODataString(projectId)
		if (!safeProjectId) return []
		// Fetch only this project's sales orders. The old path downloaded up to
		// 5,000 orders and filtered them in Node for every Billing tab visit.
		const query = new URLSearchParams({
			$filter: `CustomerProject eq '${safeProjectId}'`,
			$expand: 'to_CustProjSlsOrdItem',
			$format: 'json',
			$top: '20',
		})
		const salesOrders = await fetchAllODataCollection(`${CUSTOMER_PROJECT_SALES_ORDER_URL}?${query.toString()}`)
		return Promise.all(salesOrders.map(async salesOrder => {
			let items = normalizeODataCollection(salesOrder.to_CustProjSlsOrdItem)
			const itemsUri = salesOrder.to_CustProjSlsOrdItem?.__deferred?.uri
			if (!items.length && itemsUri) items = normalizeODataCollection(await fetchJson(new URL(itemsUri, CUSTOMER_PROJECT_SALES_ORDER_URL).toString()))
			const expandedItems = await Promise.all(items.map(async item => {
				const inlineWorkPackages = normalizeODataCollection(item.to_CustProjSlsOrdItemWorkPckg)
				const workPackagesUri = item.to_CustProjSlsOrdItemWorkPckg?.__deferred?.uri
				const inlineBillingPlanItems = normalizeODataCollection(item.to_CustProjSOIBillgPlnItm)
				const billingPlanUri = item.to_CustProjSOIBillgPlnItm?.__deferred?.uri
				const [workPackages, billingPlanItems] = await Promise.all([
					inlineWorkPackages.length || !workPackagesUri ? inlineWorkPackages : fetchJson(new URL(workPackagesUri, CUSTOMER_PROJECT_SALES_ORDER_URL).toString()).then(normalizeODataCollection),
					inlineBillingPlanItems.length || !billingPlanUri ? inlineBillingPlanItems : fetchJson(new URL(billingPlanUri, CUSTOMER_PROJECT_SALES_ORDER_URL).toString()).then(normalizeODataCollection),
				])
				return { ...item, __workPackages: workPackages, __billingPlanItems: billingPlanItems }
			}))
			return { ...salesOrder, __items: expandedItems }
		}))
	},

	async createCustomerProjectBillingPlanItem({ projectId, salesOrderId, salesOrderItem, plan }) {
		const safeProjectId = toSafeODataString(projectId)
		const safeSalesOrderId = toSafeODataString(salesOrderId)
		const safeSalesOrderItem = toSafeODataString(salesOrderItem)
		if (!safeProjectId || !safeSalesOrderId || !safeSalesOrderItem) throw new Error('Project, sales order, and sales order item are required to add a billing plan item.')
		const target = `${CUSTOMER_PROJECT_BILLING_PLAN_ITEM_URL}`
		const payload = {
			CustomerProject: safeProjectId,
			SalesOrderItem: safeSalesOrderItem,
			...plan,
		}
		return postToOData(target, payload)
	},

	async updateCustomerProjectBillingPlanItem({ projectId, salesOrderItem, billingPlanItem, plan }) {
		const safeProjectId = toSafeODataString(projectId)
		const safeSalesOrderItem = toSafeODataString(salesOrderItem)
		const safeBillingPlanItem = toSafeODataString(billingPlanItem)
		if (!safeProjectId || !safeSalesOrderItem || !safeBillingPlanItem) {
			throw new Error('Project, sales order item, and billing plan item are required to update a billing plan item.')
		}
		const endpoint = `${CUSTOMER_PROJECT_BILLING_PLAN_ITEM_URL}(CustomerProject='${safeProjectId}',SalesOrderItem='${safeSalesOrderItem}',BillingPlanItem='${safeBillingPlanItem}')`
		await patchToOData(endpoint, { d: plan }, 1, true)
		return { ok: true }
	},

	async deleteProjectBillingItem({ projectId, salesOrderItem }) {
		const safeProjectId = toSafeODataString(projectId)
		const safeSalesOrderItem = toSafeODataString(salesOrderItem)
		if (!safeProjectId || !safeSalesOrderItem) throw new Error('Project and billing item are required.')
		const target = new URL(`${CUSTOMER_PROJECT_SALES_ORDER_ITEM_URL}(CustomerProject='${safeProjectId}',SalesOrderItem='${safeSalesOrderItem}')`)
		const serviceRoot = new URL(CUSTOMER_PROJECT_SALES_ORDER_URL)
		if (target.origin !== serviceRoot.origin || !target.pathname.includes('/sap/opu/odata/CPD/SC_PROJ_ENGMT_CREATE_UPD_SRV/')) {
			throw new Error('SAP returned an invalid billing item delete URL.')
		}
		await deleteFromOData(target.toString())
		return { ok: true }
	},

	async deleteCustomerProjectBillingPlanItem({ projectId, salesOrderItem, billingPlanItem }) {
		const endpoint = `${CUSTOMER_PROJECT_BILLING_PLAN_ITEM_URL}(CustomerProject='${toSafeODataString(projectId)}',SalesOrderItem='${toSafeODataString(salesOrderItem)}',BillingPlanItem='${toSafeODataString(billingPlanItem)}')`
		try {
			await deleteFromOData(endpoint)
		} catch (error) {
			if (error?.details?.method !== 'DELETE' || error.details.status !== 404) throw error
		}
		return { ok: true }
	},

	async createWorkPackage(workPackagePayload) {
		const payload = await postToOData(WORK_PACKAGE_SET_URL, workPackagePayload)
		const data = normalizeODataEntity(payload)
		return {
			workPackageId: data?.WorkPackageID || workPackagePayload.WorkPackageID,
			raw: payload,
		}
	},

	async createWorkPackagesBatch(workPackages) {
		return withSapWriteSlot(async () => {
			if (!Array.isArray(workPackages) || !workPackages.length) return []
			const csrfEndpoint = getCsrfEndpoint(WORK_PACKAGE_SET_URL)
			const csrf = await getCsrfToken(csrfEndpoint)
			const batchUrl = new URL('$batch', WORK_PACKAGE_SET_URL).toString()
			const batchBoundary = `batch_${Date.now()}_${Math.random().toString(16).slice(2)}`
			const changesets = workPackages.map((item, index) => {
				const changeBoundary = `changeset_${index + 1}_${Math.random().toString(16).slice(2)}`
				return [
					`--${batchBoundary}`,
					`Content-Type: multipart/mixed; boundary=${changeBoundary}`,
					'',
					`--${changeBoundary}`,
					'Content-Type: application/http',
					'Content-Transfer-Encoding: binary',
					`Content-ID: ${index + 1}`,
					'',
					`POST WorkPackageSet HTTP/1.1`,
					'Content-Type: application/json',
					'Accept: application/json',
					'',
					JSON.stringify(item),
					`--${changeBoundary}--`,
					'',
				].join('\r\n')
			}).join('') + `--${batchBoundary}--\r\n`
			// A dispatched mutation must settle without a client abort.
			try {
				const response = await fetch(batchUrl, {
					method: 'POST',
					headers: buildHeaders({ 'Content-Type': `multipart/mixed; boundary=${batchBoundary}`, Accept: 'multipart/mixed', 'x-csrf-token': csrf.token, Cookie: csrf.cookie }),
					body: changesets,
					redirect: 'error',
				})
				const body = await response.text()
				if (!response.ok) throw makeSapError({ method: 'POST', url: batchUrl, status: response.status, details: body.slice(0, 2000), message: `SAP batch request failed (${response.status}).` })
				const results = workPackages.map(() => ({ status: 'unknown', reason: 'SAP response did not include this row; verify in SAP before retrying.', rawStatus: 0 }))
				const responseParts = body.split(/(?=Content-Type:\s*application\/http\b)/i).filter(part => /^Content-Type:\s*application\/http\b/i.test(part.trimStart()))
			let responseOrder = 0
			for (const part of responseParts) {
				const contentId = part.match(/Content-ID:\s*["']?(\d+)["']?/i)?.[1]
				const resultIndex = contentId ? Number(contentId) - 1 : responseOrder
				responseOrder += 1
				if (!Number.isInteger(resultIndex) || resultIndex < 0 || resultIndex >= results.length) continue
				const status = part.match(/HTTP\/1\.[01]\s+(\d{3})\s*([^\r\n]*)/i)
				const code = status ? Number(status[1]) : 0
				let reason = status?.[2]?.trim() || ''
				const jsonStart = part.indexOf('{')
				if (jsonStart >= 0) {
					let depth = 0; let quoted = false; let escaped = false; let jsonEnd = -1
					for (let cursor = jsonStart; cursor < part.length; cursor += 1) {
						const char = part[cursor]
						if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue }
						if (char === '"') quoted = true
						else if (char === '{') depth += 1
						else if (char === '}' && --depth === 0) { jsonEnd = cursor + 1; break }
					}
					if (jsonEnd > jsonStart) {
						try {
							const data = JSON.parse(part.slice(jsonStart, jsonEnd))
							const message = data?.error?.message
							reason = typeof message === 'string' ? message : message?.value || data?.message || reason
						} catch { /* Keep the HTTP reason when SAP returns non-JSON error content. */ }
					}
				}
				if (!reason && code >= 400) reason = part.match(/<message[^>]*>([\s\S]*?)<\/message>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() || ''
				results[resultIndex] = { status: code >= 200 && code < 300 ? 'success' : code ? 'failed' : 'unknown', reason: code >= 200 && code < 300 ? '' : reason || (code ? `SAP rejected the request (${code}).` : 'SAP response did not include this row; verify in SAP before retrying.'), rawStatus: code }
			}
			return results
			} catch (error) {
				if (error?.name === 'AbortError') {
					const timeoutError = new Error('SAP batch timed out. The final outcome may be unknown; verify in SAP before retrying.')
					timeoutError.code = 'sap-timeout'
					throw timeoutError
				}
				throw error
			}
		}, Buffer.byteLength(JSON.stringify(workPackages) ?? ""))
	},

	async getWorkPackageFunctions(projectId, workPackageId) {
		if (!WORK_PACKAGE_FUNCTION_SET_URL) throw new Error('SAP work package functions endpoint is not configured.')
		const url = new URL(WORK_PACKAGE_FUNCTION_SET_URL)
		url.searchParams.set('$filter', `ProjectID eq '${toSafeODataString(projectId)}' and WorkPackageID eq '${toSafeODataString(workPackageId)}'`)
		const rows = await fetchAllODataCollection(url.toString())
		return rows.filter(row => row.ProjectID === projectId && row.WorkPackageID === workPackageId && row.WorkPackageFunctionId)
	},

	async updateWorkPackageFunctions(projectId, workPackageId, changes) {
		const rows = await this.getWorkPackageFunctions(projectId, workPackageId)
		const updates = changes.map(change => {
			const matches = rows.filter(row => row.WorkPackageFunctionId === change.id)
			if (matches.length !== 1 || typeof matches[0].WorkPackageName !== 'string') {
				throw new Error(`SAP did not return a unique work package function for ${change.id}.`)
			}
			return { row: matches[0], blocked: change.blocked }
		})
		for (const { row, blocked } of updates) {
			if ((row.WorkPackageFunctionIsBlocked === 'X') === blocked) continue
			const keys = ['ProjectID', 'WorkPackageID', 'WorkPackageName', 'WorkPackageFunctionId']
			const predicate = keys.map(key => `${key}='${encodeURIComponent(toSafeODataString(row[key]))}'`).join(',')
			const endpoint = new URL(WORK_PACKAGE_FUNCTION_SET_URL)
			endpoint.pathname += `(${predicate})`
			await patchToOData(endpoint.toString(), { WorkPackageFunctionIsBlocked: blocked ? 'X' : ' ' })
		}
	},

	async updateWorkPackage({ projectId, workPackageId, workPackageName, payload }) {
		const safeProjectId = toSafeODataString(projectId)
		const safeWorkPackageId = toSafeODataString(workPackageId)
		const safeWorkPackageName = toSafeODataString(workPackageName)
		const endpoint = `${WORK_PACKAGE_SET_URL}(ProjectID='${safeProjectId}',WorkPackageID='${safeWorkPackageId}',WorkPackageName='${safeWorkPackageName}')`
		await patchToOData(endpoint, payload)
		return { ok: true }
	},

	async updateWorkPackagesBatch(updates) {
		return withSapWriteSlot(async () => {
			if (!Array.isArray(updates) || !updates.length) return []
			const csrfEndpoint = getCsrfEndpoint(WORK_PACKAGE_SET_URL)
			const csrf = await getCsrfToken(csrfEndpoint)
			const batchUrl = new URL('$batch', WORK_PACKAGE_SET_URL).toString()
			const batchBoundary = `batch_wp_upd_${Date.now()}_${Math.random().toString(16).slice(2)}`
			const changesets = updates.map((item, index) => {
				const changeBoundary = `changeset_${index + 1}_${Math.random().toString(16).slice(2)}`
				const keyProjectId = encodeURIComponent(toSafeODataString(item.projectId))
				const keyWorkPackageId = encodeURIComponent(toSafeODataString(item.workPackageId))
				const keyWorkPackageName = encodeURIComponent(toSafeODataString(item.workPackageName))
				return [
					`--${batchBoundary}`,
					`Content-Type: multipart/mixed; boundary=${changeBoundary}`,
					'',
					`--${changeBoundary}`,
					'Content-Type: application/http',
					'Content-Transfer-Encoding: binary',
					`Content-ID: ${index + 1}`,
					'',
					`PATCH WorkPackageSet(ProjectID='${keyProjectId}',WorkPackageID='${keyWorkPackageId}',WorkPackageName='${keyWorkPackageName}') HTTP/1.1`,
					'Content-Type: application/json',
					'Accept: application/json',
					'If-Match: *',
					'',
					JSON.stringify(item.payload || {}),
					`--${changeBoundary}--`,
					'',
				].join('\r\n')
			}).join('') + `--${batchBoundary}--\r\n`
			// A dispatched mutation must settle without a client abort.
			try {
				const response = await fetch(batchUrl, {
					method: 'POST',
					headers: buildHeaders({ 'Content-Type': `multipart/mixed; boundary=${batchBoundary}`, Accept: 'multipart/mixed', 'x-csrf-token': csrf.token, Cookie: csrf.cookie }),
					body: changesets,
					redirect: 'error',
				})
				const body = await response.text()
				if (!response.ok) throw makeSapError({ method: 'POST', url: batchUrl, status: response.status, details: body.slice(0, 2000), message: `SAP work package update batch failed (${response.status}).` })
				const results = updates.map(() => ({ status: 'unknown', reason: 'SAP response did not include this row; verify in SAP before retrying.', rawStatus: 0 }))
				const responseParts = body.split(/(?=Content-Type:\s*application\/http\b)/i).filter(part => /^Content-Type:\s*application\/http\b/i.test(part.trimStart()))
				let responseOrder = 0
				for (const part of responseParts) {
					const contentId = part.match(/Content-ID:\s*["']?(\d+)["']?/i)?.[1]
					const resultIndex = contentId ? Number(contentId) - 1 : responseOrder
					responseOrder += 1
					if (!Number.isInteger(resultIndex) || resultIndex < 0 || resultIndex >= results.length) continue
					const status = part.match(/HTTP\/1\.[01]\s+(\d{3})\s*([^\r\n]*)/i)
					const code = status ? Number(status[1]) : 0
					let reason = status?.[2]?.trim() || ''
					const jsonStart = part.indexOf('{')
					if (jsonStart >= 0) {
						let depth = 0; let quoted = false; let escaped = false; let jsonEnd = -1
						for (let cursor = jsonStart; cursor < part.length; cursor += 1) {
							const char = part[cursor]
							if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue }
							if (char === '"') quoted = true
							else if (char === '{') depth += 1
							else if (char === '}' && --depth === 0) { jsonEnd = cursor + 1; break }
						}
						if (jsonEnd > jsonStart) {
							try {
								const data = JSON.parse(part.slice(jsonStart, jsonEnd))
								const message = data?.error?.message
								reason = typeof message === 'string' ? message : message?.value || data?.message || reason
							} catch { /* Keep the HTTP reason when SAP returns non-JSON error content. */ }
						}
					}
					if (!reason && code >= 400) reason = part.match(/<message[^>]*>([\s\S]*?)<\/message>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() || ''
					results[resultIndex] = { status: code >= 200 && code < 300 ? 'success' : code ? 'failed' : 'unknown', reason: code >= 200 && code < 300 ? '' : reason || (code ? `SAP rejected the update (${code}).` : 'SAP response did not include this row; verify in SAP before retrying.'), rawStatus: code }
				}
				return results
			} catch (error) {
				if (error?.name === 'AbortError') {
					const timeoutError = new Error('SAP work package update batch timed out. Verify in SAP before retrying.')
					timeoutError.code = 'sap-timeout'
					throw timeoutError
				}
				throw error
			}
		}, Buffer.byteLength(JSON.stringify(updates) ?? ""))
	},

	async deleteWorkPackage({ projectId, workPackageId, workPackageName }) {
		const safeProjectId = toSafeODataString(projectId)
		const safeWorkPackageId = toSafeODataString(workPackageId)
		const safeWorkPackageName = toSafeODataString(workPackageName)
		const endpoint = `${WORK_PACKAGE_SET_URL}(ProjectID='${safeProjectId}',WorkPackageID='${safeWorkPackageId}',WorkPackageName='${safeWorkPackageName}')`
		await deleteFromOData(endpoint)
		return { ok: true }
	},

	async createCustomerProjectSalesOrder(salesOrderPayload) {
		const payload = await postToOData(CUSTOMER_PROJECT_SALES_ORDER_URL, salesOrderPayload)
		return { raw: payload }
	},

	async getWorkPackageResourceDemands({ workPackageId }) {
		const safeWorkPackageId = toSafeODataString(workPackageId)
		const query = new URLSearchParams({
			$filter: `WorkPackage eq '${safeWorkPackageId}' and (EngagementProjectResourceType eq '0ACT' or EngagementProjectResourceType eq '0ADL' or EngagementProjectResourceType eq '0EXP')`,
			$format: 'json',
			$top: '500',
		})
		return normalizeODataCollection(await fetchJson(`${WORK_PACKAGE_ROLE_TYPES_URL}?${query.toString()}`))
	},

	async getWorkPackageWorkItems() {
		if (pendingWorkPackageWorkItems) return pendingWorkPackageWorkItems
		const job = timeDependency('WorkItemSet', () => fetchAllODataCollection(`${WORK_ITEM_SET_URL}?$format=json`))
			.finally(() => { if (pendingWorkPackageWorkItems === job) pendingWorkPackageWorkItems = undefined })
		pendingWorkPackageWorkItems = job
		return pendingWorkPackageWorkItems
	},

	async createWorkPackageWorkItem(workItemPayload) {
		const payload = await postToOData(WORK_ITEM_SET_URL, workItemPayload)
		return { raw: payload }
	},

	async createWorkPackageWorkItemsBatch(workItems) {
		return withSapWriteSlot(async () => {
			if (!Array.isArray(workItems) || !workItems.length) return []
			const csrfEndpoint = getCsrfEndpoint(WORK_ITEM_SET_URL)
			const csrf = await getCsrfToken(csrfEndpoint)
			const batchUrl = new URL('$batch', WORK_ITEM_SET_URL).toString()
			const batchBoundary = `batch_wi_${Date.now()}_${Math.random().toString(16).slice(2)}`
			const changesets = workItems.map((item, index) => {
				const changeBoundary = `changeset_${index + 1}_${Math.random().toString(16).slice(2)}`
				return [
					`--${batchBoundary}`,
					`Content-Type: multipart/mixed; boundary=${changeBoundary}`,
					'',
					`--${changeBoundary}`,
					'Content-Type: application/http',
					'Content-Transfer-Encoding: binary',
					`Content-ID: ${index + 1}`,
					'',
					'POST WorkItemSet HTTP/1.1',
					'Content-Type: application/json',
					'Accept: application/json',
					'',
					JSON.stringify(item),
					`--${changeBoundary}--`,
					'',
				].join('\r\n')
			}).join('') + `--${batchBoundary}--\r\n`
			// A dispatched mutation must settle without a client abort.
			{
				const response = await fetch(batchUrl, {
					method: 'POST',
					headers: buildHeaders({ 'Content-Type': `multipart/mixed; boundary=${batchBoundary}`, Accept: 'multipart/mixed', 'x-csrf-token': csrf.token, Cookie: csrf.cookie }),
					body: changesets,
					redirect: 'error',
				})
				const body = await response.text()
				if (!response.ok) throw makeSapError({ method: 'POST', url: batchUrl, status: response.status, details: body.slice(0, 2000), message: `SAP work items batch failed (${response.status}).` })
				const results = workItems.map(() => ({ status: 'failed', reason: 'SAP did not return a result for this work item.', rawStatus: 0 }))
				const responseParts = body.split(/(?=Content-Type:\s*application\/http\b)/i).filter(part => /^Content-Type:\s*application\/http\b/i.test(part.trimStart()))
				let responseOrder = 0
				for (const part of responseParts) {
					const contentId = part.match(/Content-ID:\s*["']?(\d+)["']?/i)?.[1]
					const resultIndex = contentId ? Number(contentId) - 1 : responseOrder
					responseOrder += 1
					if (!Number.isInteger(resultIndex) || resultIndex < 0 || resultIndex >= results.length) continue
					const status = part.match(/HTTP\/1\.[01]\s+(\d{3})\s*([^\r\n]*)/i)
					const code = status ? Number(status[1]) : 0
					let reason = status?.[2]?.trim() || ''
					const jsonStart = part.indexOf('{')
					if (jsonStart >= 0) {
						let depth = 0; let quoted = false; let escaped = false; let jsonEnd = -1
						for (let cursor = jsonStart; cursor < part.length; cursor += 1) {
							const char = part[cursor]
							if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue }
							if (char === '"') quoted = true
							else if (char === '{') depth += 1
							else if (char === '}' && --depth === 0) { jsonEnd = cursor + 1; break }
						}
						if (jsonEnd > jsonStart) {
							try {
								const data = JSON.parse(part.slice(jsonStart, jsonEnd))
								const message = data?.error?.message
								reason = typeof message === 'string' ? message : message?.value || data?.message || reason
							} catch { /* ignore non-JSON body */ }
						}
					}
					results[resultIndex] = { status: code >= 200 && code < 300 ? 'success' : 'failed', reason: code >= 200 && code < 300 ? '' : reason || `SAP rejected work item (${code}).`, rawStatus: code }
				}
				return results
			}
		}, Buffer.byteLength(JSON.stringify(workItems) ?? ""))
	},

	async deleteWorkPackageWorkItem({ projectId, workPackageId, workPackageName, workItem }) {
		const key = `ProjectID='${toSafeODataString(projectId)}',WorkPackageID='${toSafeODataString(workPackageId)}',WorkPackageName='${toSafeODataString(workPackageName)}',Workitem='${toSafeODataString(workItem)}'`
		await deleteFromOData(`${WORK_ITEM_SET_URL}(${key})`)
		return { ok: true }
	},

	async getWorkPackageStaffingData({ workPackageId }) {
		const query = new URLSearchParams({
			$filter: `WorkPackageID eq '${toSafeODataString(workPackageId)}'`,
			$format: 'json',
			$top: '1000',
		})
		return normalizeODataCollection(await fetchJson(`${STAFFING_DATA_SET_URL}?${query.toString()}`))
	},

	async createDemand(demandPayload) {
		const payload = await postToOData(DEMAND_SET_URL, demandPayload)
		return { raw: payload }
	},

	async createDemandsBatch(demands) {
		return withSapWriteSlot(async () => {
			if (!Array.isArray(demands) || !demands.length) return []
			const csrf = await getCsrfToken(getCsrfEndpoint(DEMAND_SET_URL))
			const batchUrl = new URL('$batch', DEMAND_SET_URL).toString()
			const batchBoundary = `batch_demands_${Date.now()}_${Math.random().toString(16).slice(2)}`
			const body = demands.map((item, index) => {
				const changeBoundary = `changeset_demand_${index + 1}_${Math.random().toString(16).slice(2)}`
				return [
					`--${batchBoundary}`,
					`Content-Type: multipart/mixed; boundary=${changeBoundary}`,
					'',
					`--${changeBoundary}`,
					'Content-Type: application/http',
					'Content-Transfer-Encoding: binary',
					`Content-ID: ${index + 1}`,
					'',
					'POST DemandSet HTTP/1.1',
					'Content-Type: application/json',
					'Accept: application/json',
					'',
					JSON.stringify(item),
					`--${changeBoundary}--`,
					'',
				].join('\r\n')
			}).join('') + `--${batchBoundary}--\r\n`
			// A dispatched mutation must settle without a client abort.
			try {
				const response = await fetch(batchUrl, {
					method: 'POST',
					headers: buildHeaders({ 'Content-Type': `multipart/mixed; boundary=${batchBoundary}`, Accept: 'multipart/mixed', 'x-csrf-token': csrf.token, Cookie: csrf.cookie }),
					body,
					redirect: 'error',
				})
				const responseBody = await response.text()
				if (!response.ok) throw makeSapError({ method: 'POST', url: batchUrl, status: response.status, details: responseBody.slice(0, 2000), message: `SAP demand batch request failed (${response.status}).` })
				const results = demands.map(() => ({ status: 'unknown', reason: 'SAP response did not include this demand row; verify in SAP before retrying.', rawStatus: 0 }))
				const parts = responseBody.split(/(?=Content-Type:\s*application\/http\b)/i).filter(part => /^Content-Type:\s*application\/http\b/i.test(part.trimStart()))
				let responseOrder = 0
				for (const part of parts) {
					const contentId = part.match(/Content-ID:\s*["']?(\d+)["']?/i)?.[1]
					const index = contentId ? Number(contentId) - 1 : responseOrder
					responseOrder += 1
					if (!Number.isInteger(index) || index < 0 || index >= results.length) continue
					const httpStatus = part.match(/HTTP\/1\.[01]\s+(\d{3})\s*([^\r\n]*)/i)
					const code = httpStatus ? Number(httpStatus[1]) : 0
					let reason = httpStatus?.[2]?.trim() || ''
					const jsonStart = part.indexOf('{')
					if (jsonStart >= 0) {
						let depth = 0; let quoted = false; let escaped = false; let jsonEnd = -1
						for (let cursor = jsonStart; cursor < part.length; cursor += 1) {
							const char = part[cursor]
							if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false; continue }
							if (char === '"') quoted = true
							else if (char === '{') depth += 1
							else if (char === '}' && --depth === 0) { jsonEnd = cursor + 1; break }
						}
						if (jsonEnd > jsonStart) {
							try {
								const parsed = JSON.parse(part.slice(jsonStart, jsonEnd))
								const message = parsed?.error?.message
								reason = typeof message === 'string' ? message : message?.value || parsed?.message || reason
							} catch { /* Retain the HTTP status text if SAP did not return a JSON error body. */ }
						}
					}
					if (!reason && code >= 400) reason = part.match(/<message[^>]*>([\s\S]*?)<\/message>/i)?.[1]?.replace(/<[^>]+>/g, '').trim() || ''
					results[index] = {
						status: code >= 200 && code < 300 ? 'success' : code ? 'failed' : 'unknown',
						reason: code >= 200 && code < 300 ? '' : reason || (code ? `SAP rejected the demand (${code}).` : 'SAP response did not include this demand row; verify in SAP before retrying.'),
						rawStatus: code,
					}
				}
				return results
			} catch (error) {
				if (error?.name === 'AbortError') {
					const timeoutError = new Error('SAP demand batch timed out. The final outcome may be unknown; verify in SAP before retrying.')
					timeoutError.code = 'sap-timeout'
					throw timeoutError
				}
				throw error
			}
		}, Buffer.byteLength(JSON.stringify(demands) ?? ""))
	},

	async updateDemand({ original, payload }) {
		const keyFields = ['ProjectID', 'WorkPackageID', 'WorkPackageName', 'ResType', 'ResourceId', 'Workitem', 'DelvryServOrg']
		const key = keyFields.map(field => `${field}='${toSafeODataString(original[field])}'`).join(',')
		const endpoint = `${DEMAND_SET_URL}(${key})`
		// Amount-only updates still need the full demand identity in the SAP request.
		await patchToOData(endpoint, { ...original, ...payload })
		return { ok: true }
	},

	async deleteDemand({ key }) {
		const keyFields = ['ProjectID', 'WorkPackageID', 'WorkPackageName', 'ResType', 'ResourceId', 'Workitem', 'DelvryServOrg']
		const odataKey = keyFields.map(field => `${field}='${toSafeODataString(key[field])}'`).join(',')
		await deleteFromOData(`${DEMAND_SET_URL}(${odataKey})`)
		return { ok: true }
	},
}
