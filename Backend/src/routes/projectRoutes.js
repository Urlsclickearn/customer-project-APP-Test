import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { handleProjectAttachments } from '../controllers/projectAttachmentController.js'
import {
	createProject,
	createProjectWorkPackage,
	createProjectWorkPackagesBatch,
	deleteProjectWorkPackage,
	updateProjectWorkPackage,
	handleWorkPackageFunctions,
	updateProjectWorkPackagesBatch,
	createWorkPackageDemand,
	createWorkPackageDemandsBatch,
	getWorkPackageDemandCostRate,
	recalculateWorkPackageDemandRevenue,
	saveWorkPackageDemandRevenue,
	getCurrencyExchangeRatesRequest,
	getProjectServicePricesRequest,
	updateProjectServicePriceRequest,
	createWorkPackageWorkItemRequest,
	deleteWorkPackageWorkItemRequest,
	updateWorkPackageDemand,
	deleteWorkPackageDemands,
	createProjectBillingPlan,
	createProjectBillingItemsBatch,
	createProjectBillingPlanItemsBatch,
	updateProjectBillingPlan,
	deleteProjectBillingItemRequest,
	deleteBillingPlanItemRequest,
	getProjectBillingDetails,
	saveProjectBillingRequest,
	getProjectWorkforce,
	getProjectWorkspaceDetails,
	getRecentProjectList,
	getWorkPackageDetails,
	invalidatePendingDetails,
	readBudgetGroup,
	updateProjectStatus,
	updateProjectInformation,
	updateProjectResponsibilityAssignment,
	removeProjectResponsibilityAssignment,
	getProjectMasterData,
	getProjectDemandOptions,
	getProjectCustomers,
	getProjectPaymentTerms,
	retryProjectResponsibilities,
	getApprovals,
	getApprovalDetails,
	updateApproval,
} from '../controllers/projectController.js'

const gzipAsync = promisify(gzip)

function acceptsGzip(request) {
	return String(request?.headers?.['accept-encoding'] || '').split(',').some(value => {
		const [encoding, ...parameters] = value.trim().toLowerCase().split(';')
		const quality = parameters.map(parameter => parameter.trim()).find(parameter => parameter.startsWith('q='))
		return encoding === 'gzip' && (!quality || Number(quality.slice(2)) > 0)
	})
}

// Only an identical snapshot object can reuse encoded bytes. Never retain its object graph.
let wireIndex = new WeakMap()
const wireEntries = new Set()
let wireBytes = 0
const wireLimit = 6 * 1024 * 1024
import { claimBackground } from '../services/projectService.js'
import { catalogWriter, invalidateWorkItems, isPartialRead } from '../services/projectService.js'
const reusable = new Set(['workspace', 'master-data', 'recent', 'demand-options', 'workforce'].map(name => '/api/projects/' + name))

function clearReads(projectId, projectOnly = false) {
	invalidatePendingDetails(projectId, projectOnly)
	if (projectId !== undefined) return // wire cache is keyed by payload identity
	wireIndex = new WeakMap()
	wireEntries.clear()
	wireBytes = 0
}

function wireBody(payload) {
	let entry = wireIndex.get(payload)
	if (wireEntries.delete(entry)) {
		wireEntries.add(entry)
		return entry
	}
	const bytes = Buffer.from(JSON.stringify(payload))
	entry = { bytes }
	if (bytes.length <= wireLimit) {
		wireIndex.set(payload, entry)
		wireEntries.add(entry)
		wireBytes += bytes.length
		trimWire()
	}
	return entry
}

function trimWire() {
	while (wireEntries.size > 48 || wireBytes > wireLimit) {
		const oldest = wireEntries.values().next().value
		wireBytes -= oldest.bytes.length + (oldest.gzip?.length || 0)
		wireEntries.delete(oldest)
		oldest.bytes = oldest.gzip = undefined
	}
}

const encodingJobs = new WeakMap()
const sharedReadPaths = new Set(['/api/projects/workspace', '/api/projects/billing', '/api/work-packages/details'])
const encodingWaiters = []
let encodingCount = 0

export function responseMetrics() {
	return { encodingCount, waitingForEncoding: encodingWaiters.length }
}

async function encodeRead(payload, gzipAccepted, reuse) {
	// Keep small responses, errors and writes out of the heavy workspace queue.
	if (!gzipAccepted || !(payload?.workPackages?.length || payload?.projects?.length || payload?.rows?.length || payload?.contracts?.length)) {
		return encodeBody(payload, gzipAccepted, reuse)
	}
	// Wait before allocating a JSON buffer and starting zlib for a different result.
	if (encodingCount >= 6) await new Promise(resolve => encodingWaiters.push(resolve))
	else encodingCount++
	try {
		return await encodeBody(payload, gzipAccepted, reuse)
	} finally {
		const next = encodingWaiters.shift()
		if (next) next()
		else encodingCount--
	}
}

async function encodeBody(payload, gzipAccepted, reuse) {
	const entry = reuse && wireBody(payload)
	const body = entry ? entry.bytes : Buffer.from(JSON.stringify(payload) ?? '')
	if (gzipAccepted && body.length >= 1024) {
		try {
			if (entry?.gzip) return { bytes: entry.gzip, compressed: true }
			const bytes = await gzipAsync(body)
			if (wireEntries.has(entry)) {
				entry.gzip = bytes
				wireBytes += bytes.length
				trimWire()
			}
			return { bytes, compressed: true }
		}
		catch { /* Send the original bytes if compression fails. */ }
	}
	return { bytes: body, compressed: false }
}

function sharedEncoding(payload, gzipAccepted, reuse) {
	let jobs = encodingJobs.get(payload)
	if (!jobs) {
		jobs = new Map()
		encodingJobs.set(payload, jobs)
	}
	if (!jobs.has(gzipAccepted)) {
		const job = encodeRead(payload, gzipAccepted, reuse).finally(() => jobs.delete(gzipAccepted))
		jobs.set(gzipAccepted, job)
	}
	return jobs.get(gzipAccepted)
}

async function send(response, status, payload) {
	const request = response._apiRequest
	if (request && !request.rateLookup && !request.budgetRead && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
		const pathId = /^\/api\/(?:projects|work-packages|approvals)\/([^/?]+)/.exec(request.url)?.[1]
		const candidate = request.writeProject || payload?.projectId || (['attachments', 'batch', 'work-items'].includes(pathId) ? '' : pathId)
		const id = typeof candidate === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(candidate) ? candidate.toUpperCase() : undefined
		if (id) response.setHeader('x-written-project', id)
		clearReads(id)
	}
	if (response.destroyed || response.writableEnded) return
	const bodyTooLarge = request?.bodyErrorStatus === 413
	const actualStatus = bodyTooLarge ? 413 : status
	const headers = {
		'Content-Type': 'application/json',
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Headers': 'Content-Type, X-User-Id, X-User-Email, X-User-Name',
		'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
		'Vary': 'Accept-Encoding',
	}
	if (isPartialRead(payload)) headers['Cache-Control'] = 'no-store'
	const reuse = request?.method === 'GET' && reusable.has(request.url.split('?')[0])
	const share = actualStatus === 200 && payload && typeof payload === 'object' &&
		(reuse || request?.budgetRead || (request?.method === 'GET' && sharedReadPaths.has(request.url.split('?')[0])))
	const value = bodyTooLarge ? { message: 'JSON request body exceeds the configured limit.' } : payload
	const { bytes, compressed } = actualStatus === 204 ? { bytes: Buffer.alloc(0), compressed: false }
		: await (share ? sharedEncoding(value, acceptsGzip(request), reuse) : encodeRead(value, acceptsGzip(request)))
	if (response.destroyed || response.writableEnded) return
	if (status === 200 && ['/api/projects/recent', '/api/projects/workspace'].includes(request?.url.split('?')[0]) && !headers['Cache-Control']) {
		headers.ETag = 'W/"' + createHash('sha256').update(bytes).digest('hex') + '"'
	}
	if (compressed) headers['Content-Encoding'] = 'gzip'
	response.writeHead(actualStatus, { ...headers, 'Content-Length': bytes.length })
	response.end(bytes)
}

let pendingBodyBytes = 0
const bodyBudget = 32 * 1024 * 1024

// The single frontend proxy stamps all reads with the last successful mutation.
let lastWrite = 0, catalogStamp = 0
const seen = new Map()
export async function routeRequest(request, response) {
	const url = new URL(request.url, 'http://localhost')
	const changed = Number(request.headers['x-work-items-ts'])
	if (changed > catalogStamp && changed <= Date.now() + 5000) {
		catalogStamp = changed
		invalidateWorkItems()
	}
	const id = (url.searchParams.get('projectId') || request.headers['x-read-project'] || '').trim().toUpperCase()
	// The proxy sends both generations. A project's first read on this
	// instance must not evict an already-current list for the same generation.
	const globalStamp = Number(request.headers['x-project-write-time'])
	if (request.headers['x-min-fresh-ts'] && globalStamp > lastWrite && globalStamp <= Date.now() + 5000) {
		lastWrite = globalStamp
		clearReads(null)
	}
	const stamp = Number(request.headers['x-min-fresh-ts'] ?? request.headers['x-project-write-time'])
	if (!request.headers['x-min-fresh-ts'] && stamp > lastWrite && stamp <= Date.now() + 5000) {
		clearReads()
		lastWrite = stamp
	}
	if (stamp > 0 && stamp <= Date.now() + 5000) {
		if (id && id.length <= 80) {
			if (stamp > (seen.get(id) || 0)) {
				clearReads(id, globalStamp >= stamp && globalStamp <= lastWrite)
				if (seen.size >= 2048) seen.delete(seen.keys().next().value)
				seen.set(id, stamp)
			}
		} else if (stamp > lastWrite) {
			lastWrite = stamp
			clearReads(null)
		}
	}
	response._apiRequest = request
	if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method) ||
		request.url.split('?')[0] === '/api/projects/attachments') return dispatch(request, response)
	const length = Number(request.headers['content-length'])
	// Keep the individual body validator responsible for oversized requests.
	const reserved = Number.isSafeInteger(length) && length >= 0 ? Math.min(length, bodyBudget) :
		request.headers['transfer-encoding'] ? bodyBudget : 0
	if (pendingBodyBytes + reserved > bodyBudget) {
		request.resume()
		return send(response, 503, { message: 'Server busy. Request was not submitted.' })
	}
	pendingBodyBytes += reserved
	try {
		if (request.method === 'POST' && ['/api/demands/cost-rate', '/api/demands/revenue-rates', '/api/work-packages/budget-read'].includes(url.pathname)) {
			return await dispatch(request, response)
		}
		return await catalogWriter.run(response, dispatch, request, response)
	}
	finally { pendingBodyBytes -= reserved }
}

async function dispatch(request, response) {
	if (request.method === 'OPTIONS') return send(response, 204, {})

	const requestUrl = new URL(request.url, 'http://localhost')
	const pathname = requestUrl.pathname

	if ((pathname === '/api/projects/attachments' && ['GET', 'POST', 'DELETE', 'PATCH'].includes(request.method))
		|| (pathname === '/api/projects/attachments/download' && request.method === 'GET')) {
		return handleProjectAttachments(request, response, requestUrl, send)
	}

	if (request.method === 'GET' && pathname === '/health') {
		return send(response, 200, { status: 'ok' })
	}

	if (request.method === 'GET' && pathname === '/api/projects/demand-options') {
		return getProjectDemandOptions(requestUrl, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/projects/master-data') {
		return getProjectMasterData(requestUrl, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/projects/customers') {
		return getProjectCustomers(requestUrl, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/projects/payment-terms') {
		return getProjectPaymentTerms(requestUrl, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/projects/workforce') {
		return getProjectWorkforce(requestUrl, response, send)
	}

	if (request.method === 'GET' && request.headers['x-cpm-background'] === '1' &&
		(pathname === '/api/projects/workspace' || pathname === '/api/projects/recent')) {
		const release = claimBackground()
		if (!release) return send(response, 204)
		try {
			return await (pathname.endsWith('/recent') ? getRecentProjectList(requestUrl, response, send)
				: getProjectWorkspaceDetails(requestUrl, response, send))
		} finally { release() }
	}
	if (request.method === 'GET' && pathname === '/api/projects/workspace') {
		return getProjectWorkspaceDetails(requestUrl, response, send)
	}

	if (request.method === 'PATCH' && pathname === '/api/projects/billing') {
		return saveProjectBillingRequest(request, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/projects/billing') {
		return getProjectBillingDetails(requestUrl, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/projects/service-prices') {
		return getProjectServicePricesRequest(requestUrl, response, send)
	}
	if (request.method === 'PATCH' && pathname === '/api/projects/service-prices') {
		return updateProjectServicePriceRequest(request, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/currencies/exchange-rates') {
		return getCurrencyExchangeRatesRequest(requestUrl, response, send)
	}
	const servicePriceMatch = pathname.match(/^\/api\/projects\/service-prices\/([^/]+)$/)
	if (request.method === 'PATCH' && servicePriceMatch) {
		return updateProjectServicePriceRequest(request, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/projects/recent') {
		return getRecentProjectList(requestUrl, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/approvals') return getApprovals(request, response, send)
	const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/)
	if (request.method === 'GET' && approvalMatch) return getApprovalDetails(request, response, send, decodeURIComponent(approvalMatch[1]))
	if (request.method === 'POST' && approvalMatch) return updateApproval(request, response, send, decodeURIComponent(approvalMatch[1]))

	if (request.method === 'POST' && pathname === '/api/work-packages/budget-read') {
		request.budgetRead = true
		return readBudgetGroup(request, response, send)
	}

	if (request.method === 'GET' && pathname === '/api/work-packages/details') {
		return getWorkPackageDetails(requestUrl, response, send)
	}

	if (request.method === 'POST' && pathname === '/api/projects') {
		return createProject(request, response, send)
	}

	if (request.method === 'POST' && pathname === '/api/work-packages') {
		return createProjectWorkPackage(request, response, send)
	}
	if (request.method === 'POST' && pathname === '/api/work-packages/batch') {
		return createProjectWorkPackagesBatch(request, response, send)
	}
	if (request.method === 'PATCH' && pathname === '/api/work-packages/batch') {
		return updateProjectWorkPackagesBatch(request, response, send)
	}

	const functionsMatch = pathname.match(/^\/api\/work-packages\/([^/]+)\/([^/]+)\/functions$/)
	if (functionsMatch && (request.method === 'GET' || request.method === 'PATCH')) {
		return handleWorkPackageFunctions(request, response, send, decodeURIComponent(functionsMatch[1]), decodeURIComponent(functionsMatch[2]))
	}

	const workPackageMatch = pathname.match(/^\/api\/work-packages\/([^/]+)\/([^/]+)$/)
	if (request.method === 'PATCH' && workPackageMatch) {
		return updateProjectWorkPackage(request, response, send, decodeURIComponent(workPackageMatch[1]), decodeURIComponent(workPackageMatch[2]))
	}
	if (request.method === 'DELETE' && workPackageMatch) {
		return deleteProjectWorkPackage(request, response, send, decodeURIComponent(workPackageMatch[1]), decodeURIComponent(workPackageMatch[2]))
	}

	if (request.method === 'POST' && pathname === '/api/demands') {
		return createWorkPackageDemand(request, response, send)
	}
	if (request.method === 'POST' && pathname === '/api/demands/batch') {
		return createWorkPackageDemandsBatch(request, response, send)
	}

	if ((request.method === 'POST' || request.method === 'PATCH') && pathname === '/api/demands/cost-rate') {
		request.rateLookup = request.method === 'POST'
		return getWorkPackageDemandCostRate(request, response, send, request.method === 'PATCH')
	}

	if (request.method === 'PATCH' && pathname === '/api/demands/revenue-rates') {
		return saveWorkPackageDemandRevenue(request, response, send)
	}

	if (request.method === 'POST' && pathname === '/api/demands/revenue-rates') {
		request.rateLookup = true
		return recalculateWorkPackageDemandRevenue(request, response, send)
	}

	if (request.method === 'POST' && pathname === '/api/work-packages/work-items') {
		return createWorkPackageWorkItemRequest(request, response, send)
	}

	if (request.method === 'DELETE' && pathname === '/api/work-packages/work-items') {
		return deleteWorkPackageWorkItemRequest(request, response, send)
	}

	if (request.method === 'PATCH' && pathname === '/api/demands') {
		return updateWorkPackageDemand(request, response, send)
	}

	if (request.method === 'DELETE' && pathname === '/api/demands') {
		return deleteWorkPackageDemands(request, response, send)
	}

	if (request.method === 'POST' && pathname === '/api/billing-plans') {
		return createProjectBillingPlan(request, response, send)
	}
	if (request.method === 'POST' && pathname === '/api/billing-plans/batch') {
		return createProjectBillingItemsBatch(request, response, send)
	}
	if (request.method === 'POST' && pathname === '/api/billing-plans/due-dates/batch') {
		return createProjectBillingPlanItemsBatch(request, response, send)
	}
	if (request.method === 'PATCH' && pathname === '/api/billing-plans') {
		return updateProjectBillingPlan(request, response, send)
	}
	if (request.method === 'DELETE' && pathname === '/api/billing-plans') {
		return deleteBillingPlanItemRequest(request, response, send)
	}

	const billingItemDeleteMatch = pathname.match(/^\/api\/projects\/([^/]+)\/billing-items\/([^/]+)$/)
	if (request.method === 'DELETE' && billingItemDeleteMatch) {
		return deleteProjectBillingItemRequest(request, response, send, ...billingItemDeleteMatch.slice(1).map(decodeURIComponent))
	}

	const projectStageMatch = pathname.match(/^\/api\/projects\/([^/]+)\/stage$/)
	if (request.method === 'PATCH' && projectStageMatch) {
		return updateProjectStatus(request, response, send, decodeURIComponent(projectStageMatch[1]))
	}

	const projectResponsibilityMatch = pathname.match(/^\/api\/projects\/([^/]+)\/responsibilities\/([^/]+)$/)
	if (request.method === 'DELETE' && projectResponsibilityMatch) {
		return removeProjectResponsibilityAssignment(response, send, decodeURIComponent(projectResponsibilityMatch[1]), decodeURIComponent(projectResponsibilityMatch[2]))
	}
	if (request.method === 'PATCH' && projectResponsibilityMatch) {
		return updateProjectResponsibilityAssignment(request, response, send, decodeURIComponent(projectResponsibilityMatch[1]), decodeURIComponent(projectResponsibilityMatch[2]))
	}

	const projectInformationMatch = pathname.match(/^\/api\/projects\/([^/]+)$/)
	if (request.method === 'PATCH' && projectInformationMatch) {
		return updateProjectInformation(request, response, send, decodeURIComponent(projectInformationMatch[1]))
	}

	const retryMatch = pathname.match(/^\/api\/projects\/([^/]+)\/responsibilities\/retry$/)
	if (request.method === 'POST' && retryMatch) {
		return retryProjectResponsibilities(request, response, send, decodeURIComponent(retryMatch[1]))
	}

	return send(response, 404, { message: 'Route not found.' })
}
