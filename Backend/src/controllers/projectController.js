import { sapProjectIntegration } from '../integrations/sapProjectIntegration.js'
import {
	invalidateOverview,
	readWorkItemCatalog,
	createWorkPackage,
	createWorkPackagesBatch,
	deleteWorkPackage,
	createWorkPackageWorkItem,
	deleteWorkPackageWorkItem,
	updateWorkPackage,
	updateWorkPackagesBatch,
	createDemand,
	createDemandsBatch,
	getDemandCostRate,
	confirmedRateMiss,
	saveDemandCostRate,
	getDemandRevenueRates,
	saveDemandRevenueRate,
	getCurrencyExchangeRates,
	getProjectServicePrices,
	updateProjectServicePrice,
	deleteDemands,
	updateDemand,
	createBillingPlan,
	createBillingItemsBatch,
	createBillingPlanItemsBatch,
	updateBillingPlanItem,
	deleteBillingPlanItem,
	deleteProjectBillingItem,
	saveProjectBilling,
	getProjectBilling,
	createProjectAndResponsibilities,
	getCustomersForProject,
	getCustomerPaymentTerms,
	getPaymentTermOptions,
	getMasterData,
	getDemandOptions,
	getWorkforceDirectory,
	getProjectWorkspace,
	getWorkspaceContext,
	catalogGeneration,
	getRecentProjects,
	getWorkPackageDemandDetails,
	updateProjectStage,
	updateProjectDetails,
	updateProjectResponsibility,
	removeProjectResponsibility,
	retryResponsibilities,
	isPartialRead,
} from '../services/projectService.js'
import {
	validateCustomerLookup,
	validateProjectCreateRequest,
	validateRetryResponsibilitiesRequest,
	validateWorkPackageCreateRequest,
	validateDemandCreateRequest,
} from '../validators/projectValidator.js'
import { actOnApproval, getApprovalInbox, getApprovalProject, invalidateInboxReads } from '../services/approvalService.js'

function logDetailedError(context, error) {
	console.error(`[${context}]`, error?.message || error)
	if (error?.cause?.code) {
		console.error(`[${context}] cause:`, error.cause.code, error.cause.message)
	}
	if (error?.details) {
		try {
			console.error(`[${context}] details:`, JSON.stringify(error.details, null, 2))
		} catch {
			console.error(`[${context}] details:`, error.details)
		}
	}
	if (error?.stack) {
		console.error(`[${context}] stack:`, error.stack)
	}
}

const configuredMaxJsonBodyBytes = Number(process.env.MAX_JSON_BODY_BYTES || 10 * 1024 * 1024)
const MAX_JSON_BODY_BYTES = Number.isFinite(configuredMaxJsonBodyBytes) && configuredMaxJsonBodyBytes >= 1024
	? Math.floor(configuredMaxJsonBodyBytes)
	: 10 * 1024 * 1024

function readJsonBody(request) {
	return new Promise((resolve, reject) => {
		const chunks = []
		let bytesRead = 0
		let rejected = false
		const rejectTooLarge = () => {
			if (rejected) return
			rejected = true
			request.bodyErrorStatus = 413
			const error = new Error('JSON request body exceeds the configured limit.')
			error.code = 'payload-too-large'
			error.status = 413
			reject(error)
			request.resume()
		}
		request.on('error', error => { if (!rejected) reject(error) })
		const contentLength = Number(request.headers?.['content-length'])
		if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
			rejectTooLarge()
			return
		}
		request.on('data', chunk => {
			bytesRead += chunk.length
			if (bytesRead > MAX_JSON_BODY_BYTES) return rejectTooLarge()
			chunks.push(chunk)
		})
		request.on('end', () => {
			if (rejected) return
			try {
				const value = JSON.parse(Buffer.concat(chunks, bytesRead).toString('utf8') || '{}')
				request.writeProject = value?.projectId || value?.original?.projectId || value?.project?.id
				resolve(value)
			} catch {
				reject(new Error('invalid-json'))
			}
		})
	})
}

const approvalActor = request => ({
	id: request.headers['x-user-id'] || process.env.CURRENT_USER_BUSINESS_PARTNER || '',
	email: request.headers['x-user-email'] || process.env.CURRENT_USER_EMAIL || '',
	name: request.headers['x-user-name'] || process.env.CURRENT_USER_NAME || '',
})

export async function getApprovals(request, response, send) {
	try { return send(response, 200, await getApprovalInbox(approvalActor(request))) }
	catch (error) { logDetailedError('Approval inbox failed', error); return send(response, 502, { message: error?.message || 'Unable to load approvals.' }) }
}

export async function getApprovalDetails(request, response, send, projectId) {
	try { return send(response, 200, await getApprovalProject(projectId, approvalActor(request))) }
	catch (error) { return send(response, error?.code === 'not-an-approver' ? 403 : 502, { message: error?.message || 'Unable to load approval details.' }) }
}

export async function updateApproval(request, response, send, projectId) {
	try {
		const payload = await readJsonBody(request)
		if (!['approve', 'reject'].includes(payload?.action)) return send(response, 400, { message: 'Action must be approve or reject.' })
		return send(response, 200, await actOnApproval(projectId, payload.action, payload.comment, approvalActor(request)))
	} catch (error) {
		const status = error?.code === 'not-an-approver' ? 403 : error?.code === 'approval-out-of-sequence' ? 409 : 502
		return send(response, status, { message: error?.message || 'Unable to update approval.' })
	}
}

function sendValidationError(response, send, validation) {
	return send(response, 400, {
		message: 'Validation failed.',
		errors: validation.errors,
	})
}

export async function getProjectDemandOptions(requestUrl, response, send) {
	const type = requestUrl.searchParams.get('type')
	if (!['team', 'additional', 'expense', 'service'].includes(type)) {
		return send(response, 400, { message: 'Choose a valid demand option type.' })
	}
	try {
		const options = await getDemandOptions(type)
		response.setHeader('Cache-Control', 'no-store')
		return send(response, 200, options)
	} catch (error) {
		logDetailedError('Demand options load failed', error)
		return send(response, 500, { message: 'Unable to refresh demand options from SAP.' })
	}
}

export async function getProjectMasterData(requestUrl, response, send) {
	try {
		const refreshParam = String(requestUrl?.searchParams?.get('refresh') || '').trim().toLowerCase()
		const forceRefresh = refreshParam === 'true' || refreshParam === '1'
		const fresh = requestUrl?.searchParams?.get('fresh') === 'true'
		if (forceRefresh || fresh) response.setHeader('Cache-Control', 'no-store')
		const data = await getMasterData({ forceRefresh, fresh })
		return send(response, 200, data)
	} catch (error) {
		logDetailedError('Project master data load failed', error)
		return send(response, 500, {
			message: 'Unable to load project master data.',
		})
	}
}

export async function getProjectCustomers(requestUrl, response, send) {
	try {
		const params = {
			customerGroup: requestUrl.searchParams.get('customerGroup') || '',
			costCenter: requestUrl.searchParams.get('costCenter') || '',
			profitCenter: requestUrl.searchParams.get('profitCenter') || '',
			projectNature: requestUrl.searchParams.get('projectNature') || '',
		}

		const validation = validateCustomerLookup(params)
		if (!validation.valid) {
			return sendValidationError(response, send, validation)
		}

		const data = await getCustomersForProject(params)
		return send(response, 200, data)
	} catch (error) {
		logDetailedError('Customer lookup failed', error)
		return send(response, 502, {
			message: 'Unable to load customers from SAP-dependent mapping.',
		})
	}
}

export async function getProjectPaymentTerms(requestUrl, response, send) {
	const customerCode = String(requestUrl.searchParams.get('customerCode') || '').trim()
	const companyCode = String(requestUrl.searchParams.get('companyCode') || '').trim()
	const optionsOnly = requestUrl.searchParams.get('options') === 'true'
	if (!optionsOnly && (!companyCode || !customerCode)) {
		return send(response, 400, { message: 'Customer Code and Contracting Company Code are required.' })
	}

	try {
		const data = optionsOnly ? await getPaymentTermOptions() : await getCustomerPaymentTerms({ customerCode, companyCode })
		return send(response, 200, data)
	} catch (error) {
		logDetailedError('Payment Terms lookup failed', error)
		return send(response, 502, { message: 'Unable to load Payment Terms from SAP.' })
	}
}

export async function getProjectWorkforce(requestUrl, response, send) {
	try {
		const data = await getWorkforceDirectory({ includeSbu: requestUrl.searchParams.get('includeSbu') === 'true' })
		return send(response, 200, data)
	} catch (error) {
		logDetailedError('Workforce lookup failed', error)
		return send(response, 502, {
			message: 'Unable to load workforce directory from SAP.',
		})
	}
}

const pendingDetails = new Map()
function shareDetails(key, load) {
	if (!pendingDetails.has(key)) {
		const pending = load().finally(() => {
			if (pendingDetails.get(key) === pending) pendingDetails.delete(key)
		})
		pendingDetails.set(key, pending)
	}
	return pendingDetails.get(key)
}

export function invalidatePendingDetails(projectId, projectOnly = false) {
	if (projectId === undefined) pendingDetails.clear()
	else if (projectId) for (const key of pendingDetails.keys()) {
		const args = JSON.parse(key)
		const id = Array.isArray(args) ? (args[0] === 'budget' && typeof args[1] === 'string' ? args[1] : args[0]) : args.projectId
		if (String(id).toUpperCase() === projectId.toUpperCase()) pendingDetails.delete(key)
	}
	invalidateInboxReads()
	invalidateOverview(projectId, projectOnly)
}

// One shared catalog per group. Preserve the single-package response and row order.
export async function readBudgetGroup(request, response, send) {
	let body
	try { body = await readJsonBody(request) }
	catch { return send(response, 400, { message: 'Invalid budget read payload.' }) }
	const { projectId, packages } = body || {}
	if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 80 ||
		!Array.isArray(packages) || !packages.length || packages.length > 10 ||
		!packages.every(p => typeof p?.id === 'string' && p.id.trim() && p.id.length <= 100 &&
			typeof p.name === 'string' && p.name.trim() && p.name.length <= 512 &&
			typeof p.type === 'string' && p.type.length <= 40)) {
		return send(response, 400, { message: 'Expected 1–10 work packages.' })
	}
	const key = JSON.stringify(['budget', projectId, catalogGeneration, packages.map(p => [p.id, p.name, p.type])])
	try {
		const rows = await shareDetails(key, async () => {
			const [catalog, grouped] = await Promise.all([
				readWorkItemCatalog(),
				sapProjectIntegration.getBudgetRows(packages),
			])
			const result = new Array(packages.length)
			let next = 0
			async function worker() {
				while (next < packages.length) {
					const index = next++
					const p = packages[index]
					const details = { projectId, workPackageId: p.id, workPackageName: p.name, workPackageType: p.type }
					result[index] = await getWorkPackageDemandDetails(details, catalog, grouped).catch(() => null)
				}
			}
			await Promise.all(Array.from({ length: Math.min(3, packages.length) }, worker))
			return result
		})
		// Partial status is held in a WeakSet and would be lost during JSON encoding.
		const complete = rows.length === packages.length && rows.every(row =>
			row && !isPartialRead(row) && row.expensesAvailable === true &&
			Array.isArray(row.team) && row.team.every(item => item && typeof item.type === 'string') &&
			Array.isArray(row.workItems) && Array.isArray(row.availableWorkItems) &&
			(row.serviceDetails === null || typeof row.serviceDetails?.service === 'string'))
		if (complete) response.setHeader('X-CPM-Budget-Complete', String(rows.length))
		else response.setHeader('Cache-Control', 'no-store')
		return send(response, 200, { rows })
	} catch {
		return send(response, 503, { message: 'Budget catalog unavailable.' })
	}
}

export async function getProjectWorkspaceDetails(requestUrl, response, send) {
	try {
		const projectId = requestUrl.searchParams.get('projectId') || ''
		if (!projectId.trim()) return send(response, 400, { message: 'Project ID is required.' })
		const id = projectId.trim()
		const fresh = requestUrl.searchParams.get('refresh') === 'true'
		const context = requestUrl.searchParams.get('context')
		const core = context === 'core'
		const read = key => shareDetails(JSON.stringify([key, fresh, core ? 'core' : context === '1']), () =>
			core || context === '1' ? getWorkspaceContext(key, !fresh, core) : getProjectWorkspace(key, !fresh))
		const upperId = id.toUpperCase()
		const workspace = await read(upperId).catch(error => {
			if (id === upperId || (error?.code !== 'project-not-found' && ![400, 404].includes(error?.status))) throw error
			return read(id)
		})
		return send(response, 200, workspace)
	} catch (error) {
		logDetailedError('Project workspace fetch failed', error)
		return send(response, error?.code === 'project-not-found' ? 404 : 502, { message: error?.message || 'Unable to fetch project details from SAP.' })
	}
}

export async function getRecentProjectList(requestUrl, response, send) {
	try {
		return send(response, 200, await getRecentProjects({ summary: requestUrl.searchParams.get('summary') === 'true' }))
	} catch (error) {
		logDetailedError('Recent projects fetch failed', error)
		return send(response, 502, { message: 'Unable to load recent projects from SAP.' })
	}
}

export async function getWorkPackageDetails(requestUrl, response, send) {
	try {
		const projectId = requestUrl.searchParams.get('projectId') || ''
		const workPackageId = requestUrl.searchParams.get('workPackageId') || ''
		const workPackageName = requestUrl.searchParams.get('workPackageName') || ''
		const workPackageType = requestUrl.searchParams.get('workPackageType') || ''
		if (!projectId.trim() || !workPackageId.trim() || !workPackageName.trim()) {
			return send(response, 400, { message: 'Project ID, Work Package ID, and Work Package Name are required.' })
		}
		const details = { projectId, workPackageId, workPackageName, workPackageType }
		const verify = requestUrl.searchParams.get('refresh') === 'true'
		const read = async () => {
			const grouped = await sapProjectIntegration.getBudgetRows([{ id: workPackageId, type: workPackageType }])
			return getWorkPackageDemandDetails(details, undefined, grouped)
		}
		return send(response, 200, await (verify ? read() : shareDetails(JSON.stringify({ ...details, catalogGeneration }), read)))
	} catch (error) {
		logDetailedError('Work package demand fetch failed', error)
		return send(response, 502, { message: error?.message || 'Unable to load work package data from SAP.' })
	}
}

export async function updateProjectStatus(request, response, send, projectId) {
	try {
		const payload = await readJsonBody(request)
		if (payload?.projectStage !== 'P002') return send(response, 400, { message: 'Only the Contract Preparation stage (P002) can be selected.' })
		return send(response, 200, await updateProjectStage(projectId, payload.projectStage))
	} catch (error) {
		logDetailedError('Project stage update failed', error)
		return send(response, 502, { message: error?.message || 'Unable to update project stage in SAP.' })
	}
}

export async function updateProjectInformation(request, response, send, projectId) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 200, await updateProjectDetails(projectId, payload?.project))
	} catch (error) {
		logDetailedError('Project details update failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to update project details in SAP.' })
	}
}

export async function removeProjectResponsibilityAssignment(response, send, projectId, roleId) {
	try {
		return send(response, 200, await removeProjectResponsibility(projectId, roleId))
	} catch (error) {
		logDetailedError('Project responsibility removal failed', error)
		return send(response, error?.code === 'responsibility-removal-not-allowed' ? 409 : 502, { message: error?.message || 'Unable to remove the project responsibility in SAP.' })
	}
}

export async function updateProjectResponsibilityAssignment(request, response, send, projectId, projectRoleId) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 200, await updateProjectResponsibility(projectId, projectRoleId, payload?.businessPartnerId))
	} catch (error) {
		logDetailedError('Project responsibility update failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to update the project responsibility in SAP.' })
	}
}

export async function createProject(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		const validation = validateProjectCreateRequest(payload)
		if (!validation.valid) {
			return sendValidationError(response, send, validation)
		}

		const result = await createProjectAndResponsibilities(payload, request.requestId)
		return send(response, result.status === 'success' ? 201 : 207, result)
	} catch (error) {
		logDetailedError('Project creation failed', error)
		if (error?.status === 503) return send(response, 503, { message: error.message })
		if (error?.code === 'invalid-json') {
			return send(response, 400, { message: 'Invalid JSON payload.' })
		}
		if (error?.code === 'service-org-missing') {
			return send(response, 400, {
				message:
					'No Service Organization mapping found for the selected Cost Center. Project creation is blocked.',
			})
		}
		return send(response, 502, {
			message:
				error?.message ||
				'Project creation failed in SAP. Responsibilities were not created.',
		})
	}
}

export async function retryProjectResponsibilities(request, response, send, projectId) {
	try {
		const payload = await readJsonBody(request)
		const requestPayload = {
			projectId,
			responsibilities: payload?.responsibilities || [],
		}
		const validation = validateRetryResponsibilitiesRequest(requestPayload)
		if (!validation.valid) {
			return sendValidationError(response, send, validation)
		}

		const result = await retryResponsibilities(requestPayload)
		return send(response, 200, result)
	} catch (error) {
		logDetailedError('Responsibility retry failed', error)
		return send(response, 502, {
			message: error?.message || 'Unable to retry responsibility creation in SAP.',
		})
	}
}

export async function createProjectWorkPackage(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		const validation = validateWorkPackageCreateRequest(payload)
		if (!validation.valid) return sendValidationError(response, send, validation)

		const result = await createWorkPackage(payload)
		return send(response, 201, result)
	} catch (error) {
		logDetailedError('Work package creation failed', error)
		if (error?.code === 'invalid-json') return send(response, 400, { message: 'Invalid JSON payload.' })
		return send(response, 502, { message: error?.message || 'Unable to create work package in SAP.' })
	}
}

export async function createProjectWorkPackagesBatch(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		const rows = payload?.workPackages
		if (!String(payload?.projectId || '').trim() || !Array.isArray(rows) || rows.length === 0) return send(response, 400, { message: 'Project ID and work packages are required.' })
		if (rows.length > 2000) return send(response, 400, { message: 'Upload up to 2,000 work packages per upload.' })
		for (const [index, row] of rows.entries()) {
			const validation = validateWorkPackageCreateRequest({ ...row, projectId: payload.projectId })
			if (!validation.valid) return send(response, 400, { message: `Row ${index + 1}: ${Object.values(validation.errors)[0]}` })
		}
		return send(response, 200, { results: await createWorkPackagesBatch(payload) })
	} catch (error) {
		logDetailedError('Work package batch creation failed', error)
		return send(response, 502, { message: error?.message || 'Unable to submit the work package batch to SAP.', outcome: error?.code === 'sap-timeout' ? 'unknown' : 'failed' })
	}
}

export async function handleWorkPackageFunctions(request, response, send, projectId, workPackageId) {
	if (!projectId.trim() || !workPackageId.trim() || projectId === workPackageId) {
		return send(response, 400, { message: 'A specific work package is required.' })
	}
	try {
		if (request.method === 'PATCH') {
			const changes = (await readJsonBody(request))?.changes
			if (!Array.isArray(changes) || !changes.length || changes.some(change =>
				typeof change?.id !== 'string' || !change.id.trim() || typeof change.blocked !== 'boolean'
			) || new Set(changes.map(change => change.id)).size !== changes.length) {
				return send(response, 400, { message: 'Provide one blocked status per work package function.' })
			}
			await sapProjectIntegration.updateWorkPackageFunctions(projectId, workPackageId, changes)
			return send(response, 200, { ok: true })
		}
		const rows = await sapProjectIntegration.getWorkPackageFunctions(projectId, workPackageId)
		return send(response, 200, rows.map(row => ({
			id: row.WorkPackageFunctionId,
			name: row.WorkPackageFunctionName || row.WorkPackageFunctionId,
			blocked: row.WorkPackageFunctionIsBlocked === 'X',
		})))
	} catch (error) {
		logDetailedError('Work package functions request failed', error)
		return send(response, error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to access work package functions in SAP.' })
	}
}

export async function updateProjectWorkPackage(request, response, send, projectId, workPackageId) {
	try {
		const payload = await readJsonBody(request)
		const workPackageName = String(payload?.workPackageName || '').trim()
		if (!projectId.trim() || !workPackageId.trim() || !workPackageName) {
			return send(response, 400, { message: 'Project ID, Work Package ID, and Work Package Name are required.' })
		}
		const editableFields = ['name', 'description', 'startDate', 'endDate', 'unitId', 'unitQuantity']
		const updatePayload = Object.fromEntries(editableFields
			.filter(field => Object.hasOwn(payload || {}, field))
			.map(field => [field, payload[field]]))
		if (!Object.keys(updatePayload).length) return send(response, 400, { message: 'Provide at least one SAP-editable work package field.' })
		return send(response, 200, await updateWorkPackage(projectId, workPackageId, { ...updatePayload, workPackageName }))
	} catch (error) {
		logDetailedError('Work package update failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to update the work package in SAP.' })
	}
}

export async function updateProjectWorkPackagesBatch(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		const projectId = String(payload?.projectId || '').trim()
		const updates = payload?.updates
		if (!projectId || !Array.isArray(updates) || updates.length === 0) {
			return send(response, 400, { message: 'Project ID and work package updates are required.' })
		}
		if (updates.length > 2000) return send(response, 400, { message: 'Update up to 2,000 work packages per upload.' })
		const editableFields = ['name', 'description', 'startDate', 'endDate', 'unitId', 'unitQuantity']
		const sanitized = updates.map((item, index) => {
			const workPackageId = String(item?.workPackageId || '').trim()
			const workPackageName = String(item?.workPackageName || '').trim()
			if (!workPackageId || !workPackageName) {
				throw Object.assign(new Error(`Row ${index + 1}: Work Package ID and original Work Package Name are required.`), { code: 'validation' })
			}
			const fields = Object.fromEntries(editableFields
				.filter(field => Object.hasOwn(item || {}, field))
				.map(field => [field, item[field]]))
			if (!Object.keys(fields).length) {
				throw Object.assign(new Error(`Row ${index + 1}: Provide at least one SAP-editable work package field.`), { code: 'validation' })
			}
			return { workPackageId, workPackageName, ...fields }
		})
		return send(response, 200, { results: await updateWorkPackagesBatch({ projectId, updates: sanitized }) })
	} catch (error) {
		logDetailedError('Work package batch update failed', error)
		const status = error?.code === 'invalid-json' || error?.message === 'invalid-json' || error?.code === 'validation' ? 400 : 502
		return send(response, status, { message: error?.message || 'Unable to submit the work package update batch to SAP.', outcome: error?.code === 'sap-timeout' ? 'unknown' : 'failed' })
	}
}

export async function deleteProjectWorkPackage(request, response, send, projectId, workPackageId) {
	try {
		const payload = await readJsonBody(request)
		const workPackageName = String(payload?.workPackageName || '').trim()
		if (!projectId.trim() || !workPackageId.trim() || !workPackageName) {
			return send(response, 400, { message: 'Project ID, Work Package ID, and Work Package Name are required.' })
		}
		return send(response, 200, await deleteWorkPackage(projectId, workPackageId, workPackageName))
	} catch (error) {
		logDetailedError('Work package deletion failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to delete the work package in SAP.' })
	}
}

export async function createWorkPackageDemand(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		const validation = validateDemandCreateRequest(payload)
		if (!validation.valid) return sendValidationError(response, send, validation)
		return send(response, 201, await createDemand(payload))
	} catch (error) {
		if (error?.details?.status === 400 && /UnitOfMeasure/i.test(error.details.sapResponse || '')) {
			console.warn(JSON.stringify({ event: 'demand_unit_rejected', requestId: request.requestId, sapStatus: 400 }))
		}
		logDetailedError('Demand creation failed', error)
		return send(response, 502, { message: error?.message || 'Unable to create demand in SAP.' })
	}
}

export async function createWorkPackageDemandsBatch(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		const demands = payload?.demands
		if (!String(payload?.projectId || '').trim() || !Array.isArray(demands) || !demands.length) {
			return send(response, 400, { message: 'Project and demand rows are required.' })
		}
		if (demands.length > 2000) return send(response, 400, { message: 'Upload up to 2,000 demand rows at a time.' })
		return send(response, 200, { results: await createDemandsBatch(payload) })
	} catch (error) {
		logDetailedError('Demand batch creation failed', error)
		const invalidRequest = error?.code === 'invalid-json' || /^Row \d+:/.test(error?.message || '') || /project and at least one demand row are required/i.test(error?.message || '')
		return send(response, invalidRequest ? 400 : 502, { message: error?.message || 'Unable to submit the demand batch to SAP.', outcome: error?.code === 'sap-timeout' ? 'unknown' : 'failed' })
	}
}

function normalizeDemandCostRate(rate) {
	const totalRate = rate?.CostRateTotalAmount != null
		? Number(rate.CostRateTotalAmount)
		: rate?.CostRateFixedAmount != null
			? Number(rate.CostRateFixedAmount) + (Number(rate.CostRateVarblAmount) || 0)
			: rate?.CostRateVarblAmount == null ? null : Number(rate.CostRateVarblAmount)
	const scaleFactor = Number(rate?.CostRateScaleFactor)
	const costPerHour = totalRate == null || !Number.isFinite(totalRate)
		? null
		: totalRate / (Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1)
	return { costPerHour, currency: rate?.Currency || '' }
}

export async function getWorkPackageDemandCostRate(request, response, send, save = false) {
	try {
		const payload = await readJsonBody(request)
		if (![payload?.workPackageId, payload?.activityType, payload?.deliveryServiceOrg].every(value => String(value ?? '').trim())) {
			return send(response, 400, { message: 'Work package, role, and delivery organization are required.' })
		}
		const rate = await (save ? saveDemandCostRate(payload) : getDemandCostRate(payload))
		if (!save && payload.includeStandardCost && confirmedRateMiss(rate)) response.setHeader('X-CPM-Rate-Miss', 'cost')
		// A failed optional read falls back to the project rate. Never cache that fallback.
		if (!save && payload.includeStandardCost && !Object.hasOwn(rate ?? {}, 'standardRate')) {
			response.setHeader('Cache-Control', 'no-store')
		}
		return send(response, 200, {
			...normalizeDemandCostRate(rate),
			...(payload.includeStandardCost && !save && { standardCost: normalizeDemandCostRate(rate?.standardRate) }),
		})
	} catch (error) {
		logDetailedError('Demand cost rate lookup failed', error)
		return send(response, 502, { message: error?.message || 'Unable to read the demand cost rate from SAP.' })
	}
}

export async function recalculateWorkPackageDemandRevenue(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		if (!payload?.projectId || !Array.isArray(payload?.rows)) return send(response, 400, { message: 'Project ID and demand rows are required.' })
		const rates = await getDemandRevenueRates(payload)
		if (payload.onlyTable507 === true && confirmedRateMiss(rates)) response.setHeader('X-CPM-Rate-Miss', 'revenue')
		return send(response, 200, { rates })
	} catch (error) {
		logDetailedError('Demand revenue recalculation failed', error)
		return send(response, 502, { message: error?.message || 'Unable to read demand revenue rates from SAP.' })
	}
}

export async function saveWorkPackageDemandRevenue(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 200, await saveDemandRevenueRate(payload || {}))
	} catch (error) {
		logDetailedError('Demand revenue rate save failed', error)
		return send(response, 502, { message: error?.message || 'Unable to save the demand revenue rate in SAP.' })
	}
}

export async function getCurrencyExchangeRatesRequest(requestUrl, response, send) {
	try {
		const targetCurrency = requestUrl.searchParams.get('targetCurrency') || ''
		const sourceCurrencies = (requestUrl.searchParams.get('sourceCurrencies') || '').split(',').filter(Boolean)
		if (!targetCurrency) return send(response, 400, { message: 'Project currency is required.' })
		return send(response, 200, { rates: await getCurrencyExchangeRates({ targetCurrency, sourceCurrencies }) })
	} catch (error) {
		logDetailedError('SAP currency exchange-rate lookup failed', error)
		return send(response, 502, { message: error?.message || 'Unable to read currency exchange rates from SAP.' })
	}
}

export async function getProjectServicePricesRequest(requestUrl, response, send) {
	try {
		const projectId = requestUrl.searchParams.get('projectId') || ''
		const salesOrganization = requestUrl.searchParams.get('salesOrganization') || ''
		if (!salesOrganization) return send(response, 400, { message: 'Sales organization is required to read service prices.' })
		return send(response, 200, { prices: await getProjectServicePrices({ projectId, salesOrganization }) })
	} catch (error) {
		logDetailedError('Project service price list read failed', error)
		return send(response, 502, { message: error?.message || 'Unable to read the project service price list from SAP.' })
	}
}

export async function updateProjectServicePriceRequest(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		if (payload?.rate === undefined || payload?.rate === null || payload?.rate === '') return send(response, 400, { message: 'A project-specific price is required.' })
		if (!payload?.projectId || !payload?.material) return send(response, 400, { message: 'Project ID and service material are required.' })
		return send(response, 200, await updateProjectServicePrice(payload))
	} catch (error) {
		logDetailedError('Project service price update failed', error)
		return send(response, 502, { message: error?.message || 'Unable to update the project-specific service price in SAP.' })
	}
}

export async function createWorkPackageWorkItemRequest(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 201, await createWorkPackageWorkItem(payload || {}))
	} catch (error) {
		logDetailedError('Work item creation failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to assign work item in SAP.' })
	}
}

export async function deleteWorkPackageWorkItemRequest(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 200, await deleteWorkPackageWorkItem(payload || {}))
	} catch (error) {
		logDetailedError('Work item removal failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to unassign work item in SAP.' })
	}
}

export async function updateWorkPackageDemand(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		if (!payload || !['team', 'additional', 'expense'].includes(payload.type) || !payload.original || typeof payload.fields !== 'object' || !payload.fields) {
			return send(response, 400, { message: 'Demand type, original SAP keys, and updated fields are required.' })
		}
		return send(response, 200, await updateDemand(payload))
	} catch (error) {
		logDetailedError('Demand update failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to update demand in SAP.' })
	}
}

export async function deleteWorkPackageDemands(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		if (!payload || !['team', 'additional', 'expense'].includes(payload.type) || !Array.isArray(payload.keys)) {
			return send(response, 400, { message: 'Demand type and SAP demand keys are required.' })
		}
		return send(response, 200, await deleteDemands(payload))
	} catch (error) {
		logDetailedError('Demand deletion failed', error)
		return send(response, error?.code === 'invalid-json' || error?.message === 'invalid-json' ? 400 : 502, {
			message: error?.message || 'Unable to delete demand rows in SAP.',
			deletedKeys: error?.deletedKeys || [],
		})
	}
}

export async function createProjectBillingPlan(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 201, await createBillingPlan(payload))
	} catch (error) {
		logDetailedError('Billing plan creation failed', error)
		return send(response, error?.code === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to create the billing plan in SAP.' })
	}
}

export async function createProjectBillingItemsBatch(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		if (!payload?.projectId || !Array.isArray(payload?.items) || !payload.items.length) {
			return send(response, 400, { message: 'Project ID and at least one billing item are required.' })
		}
		return send(response, 200, await createBillingItemsBatch(payload))
	} catch (error) {
		logDetailedError('Billing items batch creation failed', error)
		if (error?.code === 'invalid-json') return send(response, 400, { message: 'Invalid JSON payload.' })
		if (error?.code === 'sap-timeout') return send(response, 504, { message: error.message })
		return send(response, 502, { message: error?.message || 'Unable to create billing items in SAP.' })
	}
}

export async function createProjectBillingPlanItemsBatch(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		if (!payload?.projectId || !Array.isArray(payload?.items) || !payload.items.length) {
			return send(response, 400, { message: 'Project ID and at least one billing due date are required.' })
		}
		return send(response, 200, await createBillingPlanItemsBatch(payload))
	} catch (error) {
		logDetailedError('Billing due dates batch creation failed', error)
		if (error?.code === 'invalid-json') return send(response, 400, { message: 'Invalid JSON payload.' })
		if (error?.code === 'sap-timeout') return send(response, 504, { message: error.message })
		return send(response, 502, { message: error?.message || 'Unable to create billing due dates in SAP.' })
	}
}

export async function updateProjectBillingPlan(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 200, await updateBillingPlanItem(payload || {}))
	} catch (error) {
		logDetailedError('Billing plan item update failed', error)
		return send(response, error?.code === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to update the billing plan item in SAP.' })
	}
}

export async function deleteBillingPlanItemRequest(request, response, send) {
	try {
		const payload = await readJsonBody(request)
		return send(response, 200, await deleteBillingPlanItem(payload || {}))
	} catch (error) {
		logDetailedError('Billing due date deletion failed', error)
		return send(response, error?.code === 'invalid-json' ? 400 : 502, { message: error?.message || 'Unable to delete the billing due date in SAP.' })
	}
}

export async function deleteProjectBillingItemRequest(request, response, send, projectId, salesOrderItem) {
	try {
		return send(response, 200, await deleteProjectBillingItem(projectId, salesOrderItem))
	} catch (error) {
		logDetailedError('Billing item deletion failed', error)
		return send(response, 502, { message: error?.message || 'Unable to delete the billing item in SAP.' })
	}
}

export async function saveProjectBillingRequest(request, response, send) {
	try {
		return send(response, 200, await saveProjectBilling(await readJsonBody(request) || {}))
	} catch (error) {
		logDetailedError('Billing update failed', error)
		return send(response, 502, { message: error?.message || 'Unable to save billing changes in SAP.' })
	}
}

export async function getProjectBillingDetails(requestUrl, response, send) {
	try {
		return send(response, 200, await getProjectBilling(requestUrl.searchParams.get('projectId') || ''))
	} catch (error) {
		logDetailedError('Billing details fetch failed', error)
		return send(response, 502, { message: error?.message || 'Unable to fetch billing details from SAP.' })
	}
}
