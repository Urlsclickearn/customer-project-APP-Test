import { AsyncLocalStorage } from 'node:async_hooks'
import { detachWorkItemRead, timeDependency, cachedProjectRead, clearProjectReads, findBillingInstructionsText, masterDataCacheLifetime, sapProjectIntegration } from '../integrations/sapProjectIntegration.js'

const DEFAULT_COMPANY_CODES = [
	{ code: 'IN101', name: 'IN101' },
	{ code: 'ICS-IN', name: 'ICS-IN' },
]

const DEFAULT_CUSTOMER_GROUPS = [
	{ code: 'ENT', name: 'Enterprise' },
	{ code: 'SMB', name: 'SMB' },
]

const DEFAULT_PROJECT_CATEGORIES = [
	{ code: 'ADMS', name: 'Application Development, Maintenance & Support' },
	{ code: 'AMS', name: 'AMS – Application Management Services' },
	{ code: 'CS', name: 'Cloud Services' },
	{ code: 'DTP', name: 'Digital Transformation Projects' },
	{ code: 'IMS', name: 'Infrastructure Management Services (IMS)' },
	{ code: 'PD', name: 'Product Development' },
	{ code: 'QA', name: 'Testing / QA Services' },
]

const DEFAULT_PROJECT_STAGES = [
	{ code: 'P001', name: 'In Planning' },
	{ code: 'P002', name: 'In Execution' },
]

const DEFAULT_ORG_IDS = [{ code: 'IN101', name: 'IN101' }]

const ROLES = [
	{ code: '0SAP_RL_007', name: 'BU Head' },
	{ code: '0SAP_RL_006', name: 'SBU Head' },
	{ code: '0SAP_RL_005', name: 'Delivery Manager' },
	{ code: 'YP_RL_0001', name: 'Project Manager' },
	{ code: 'ZSAP_RL_003', name: 'Project Accountant' },
	{ code: 'ZSAP_RL_002', name: 'Sales Head' },
	{ code: 'ZSAP_RL_001', name: 'PMO' },
]

const CACHE_TTL_MS = Number(process.env.MASTER_DATA_CACHE_TTL_MS || 10 * 60 * 1000)
const inMemoryCache = new Map()
const workPackageIdCache = new Map()
const workPackageBatchQueues = new Map()

async function withWorkPackageBatchQueue(projectId, operation) {
	const previous = workPackageBatchQueues.get(projectId) || Promise.resolve()
	let release
	const current = new Promise(resolve => { release = resolve })
	const queued = previous.then(() => current)
	workPackageBatchQueues.set(projectId, queued)
	await previous
	try {
		return await operation()
	} finally {
		release()
		if (workPackageBatchQueues.get(projectId) === queued) workPackageBatchQueues.delete(projectId)
	}
}

function readJsonEnv(name, fallback) {
	const raw = process.env[name]
	if (!raw) return fallback
	try {
		return JSON.parse(raw)
	} catch {
		return fallback
	}
}

function getCached(key) {
	const entry = inMemoryCache.get(key)
	cacheAccess(entry && entry.expiresAt > Date.now())
	if (!entry) return null
	if (Date.now() > entry.expiresAt) {
		inMemoryCache.delete(key)
		return null
	}
	inMemoryCache.delete(key)
	inMemoryCache.set(key, entry)
	return entry.value
}

function fitsCache(value) {
	return Buffer.byteLength(JSON.stringify(value)) <= 4 * 1024 * 1024
}

function setCached(key, value, ttl = CACHE_TTL_MS) {
	const bytes = Buffer.byteLength(JSON.stringify(value))
	inMemoryCache.delete(key)
	if (bytes > 4 * 1024 * 1024) return value
	let used = 0
	for (const entry of inMemoryCache.values()) used += entry.bytes
	while (used + bytes > 12 * 1024 * 1024 && inMemoryCache.size) {
		const oldest = inMemoryCache.keys().next().value
		used -= inMemoryCache.get(oldest).bytes
		inMemoryCache.delete(oldest)
	}
	inMemoryCache.set(key, { value, bytes, expiresAt: Date.now() + ttl })
	return value
}

function toProjectDate(dateText) {
	if (!dateText) return ''
	if (/^\/Date\(\d+\)\/$/.test(dateText)) return dateText
	const parsedMs = Date.parse(`${dateText}T00:00:00Z`)
	if (Number.isNaN(parsedMs)) return dateText
	return `/Date(${parsedMs})/`
}

function toInternalProjectDate(value) {
	const sapDate = String(value).match(/^\/Date\((\d+)\)\/$/)
	if (sapDate) return new Date(Number(sapDate[1])).toISOString().slice(0, 19)
	return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value
}

function normalizeTeamEffortForSap(resourceId, effort) {
	const value = String(effort ?? '').trim()
	if (String(resourceId || '').trim().toUpperCase() !== 'T002') return value
	const numericEffort = Number(value)
	if (value === '' || !Number.isFinite(numericEffort) || !Number.isInteger(numericEffort) || numericEffort <= 0) {
		throw new Error('Effort for role T002 must be a positive whole number of hours.')
	}
	return String(numericEffort)
}

// Share only simultaneous validation reads. Each caller still validates its own fields.
const pendingValidationReads = new Map()
function validationRead(method) {
	if (!pendingValidationReads.has(method)) {
		const pending = sapProjectIntegration[method]().finally(() => pendingValidationReads.delete(method))
		pendingValidationReads.set(method, pending)
	}
	return pendingValidationReads.get(method)
}

async function resolveSapProjectNatureCode(value) {
	const requested = String(value || '').trim()
	if (!requested) return requested
	const options = await validationRead('getProjectNatures').catch(() => [])
	const normalized = requested.toLowerCase()
	const exact = options.find(option =>
		String(option.code || '').trim().toLowerCase() === normalized ||
		String(option.name || '').trim().toLowerCase() === normalized,
	)
	if (exact) return exact.code

	if (['g&a', 'ga', 'gna', 'g-a'].includes(normalized)) {
		const generalAdmin = options.find(option =>
			String(option.code || '').trim().toUpperCase() === 'G-A' ||
			/general\s*(?:&|and)?\s*administrative/i.test(String(option.name || '')),
		)
		if (generalAdmin) return generalAdmin.code
		if (!options.length) return 'G-A'
	}
	return requested
}

function formatSapDate(dateValue) {
	const value = String(dateValue || '').trim()
	const match = value.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/)
	if (!match) return value
	const date = new Date(Number(match[1]))
	if (Number.isNaN(date.getTime())) return value
	return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
}

function getBillingPlanItemKey(uri) {
	let value = String(uri || '')
	try { value = decodeURIComponent(value) } catch {}
	const match = value.match(/(?:\(|,)BillingPlanItem=(?:'((?:''|[^'])*)'|([^,)\s]+))/i)
	return (match?.[1] || match?.[2] || '').replace(/''/g, "'")
}

function normalizeBillingPlanItemUsage(value) {
	const raw = String(value || '').trim()
	const normalized = raw.toLowerCase().replace(/[()]/g, '').replace(/\s+/g, ' ')
	if (!raw || ['t&m', 'time and expenses', 'time and expenses t&m', 'fixed price', 'periodic service', 'usage based', 'ps01', 'ps02', 'ps06', 'ps07'].includes(normalized)) return ''
	if (['payment on account', '1'].includes(normalized)) return '1'
	if (['down payment request', '4'].includes(normalized)) return '4'
	if (['usage based billing', 'usage-based billing', '3'].includes(normalized)) return '3'
	throw new Error(`Unsupported billing plan item usage '${raw}'. Use blank, 1 (payment on account), 3 (usage-based billing), or 4 (down payment request).`)
}

function buildRolePayload(projectId, role, roleMaster) {
	const roleInfo = roleMaster.find(item => item.code === role.projectRoleId)
	return {
		ProjectID: projectId,
		ProjectRoleID: role.projectRoleId,
		ProjectRoleName: roleInfo?.name || role.projectRoleId,
		BusinessPartnerID: role.businessPartnerId,
		BusinessPartnerName: role.businessPartnerName || role.businessPartnerId,
	}
}

async function resolveCostCenterAndProfitCenter(costCenterCode, profitCenterCode) {
	const costCenters = await validationRead('getCostCenters')
	const normalizedCostCenterCode = String(costCenterCode || '').trim()
	const normalizedProfitCenterCode = String(profitCenterCode || '').trim()
	const selectedCostCenter = costCenters.find(item => String(item.code || '').trim() === normalizedCostCenterCode)
	if (!selectedCostCenter) {
		throw new Error('Selected Cost Center is invalid.')
	}

	const derivedProfitCenter = selectedCostCenter.profitCenter
	if (!derivedProfitCenter || String(derivedProfitCenter).trim() !== normalizedProfitCenterCode) {
		throw new Error('SBU Name (Profit Center) does not match selected Cost Center mapping.')
	}

	// Resolve against the complete, already-mapped Profit Center master data.
	// The single-record OData lookup can return an empty collection on SAP even
	// when the Profit Center is present in the paginated master-data response.
	const profitCenters = await validationRead('getProfitCenters')
	const profitCenter = profitCenters.find(
		item => String(item.code || '').trim().toLowerCase() === String(derivedProfitCenter).trim().toLowerCase(),
	)
	if (!profitCenter) {
		throw new Error('Unable to load Profit Center details for selected Cost Center.')
	}

	return {
		costCenter: selectedCostCenter,
		profitCenter,
	}
}

function getServiceOrgMapping(costCenterCode) {
	const mapping = readJsonEnv('SERVICE_ORG_MAPPING', {})
	const mapped = mapping?.[costCenterCode]
	const strictMode = process.env.REQUIRE_SERVICE_ORG_MAPPING === 'true'
	if (strictMode && !mapped?.serviceOrganization) {
		const error = new Error(
			`Missing Service Organization mapping for selected Cost Center (${costCenterCode}).`,
		)
		error.code = 'service-org-missing'
		throw error
	}
	return {
		serviceOrganization: mapped?.serviceOrganization || '',
		salesOrganization: mapped?.salesOrganization || '',
	}
}

function getConfiguredDefaults() {
	const defaults = readJsonEnv('PROJECT_DEFAULTS', {})
	return {
		projectCategory: defaults.projectCategory || 'C',
		projectStage: defaults.projectStage || 'P001',
		projectManagerExtId: defaults.projectManagerExtId || '',
		serviceOrganization: defaults.serviceOrganization || '',
		confidential: defaults.confidential || 'N',
		useProjectBilling: defaults.useProjectBilling || 'X',
		restrictTimePosting: defaults.restrictTimePosting || 'Y',
		billabilityByNature: {
			COR: defaults.billabilityByNature?.COR || 'Billable',
			SE: defaults.billabilityByNature?.SE || 'Non-Billable',
			'G&A': defaults.billabilityByNature?.['G&A'] || 'Non-Billable',
		},
	}
}

function normalizeUniqueByCode(items) {
	const seen = new Set()
	return items.filter(item => {
		if (!item?.code || seen.has(item.code)) return false
		seen.add(item.code)
		return true
	})
}

function resolveProjectManagerExtId(project, defaults) {
	return (
		project.ProjManagerExtId ||
		project.projManagerExtId ||
		project.ProjectManagerExtId ||
		project.projectManagerExtId ||
		defaults.projectManagerExtId ||
		''
	)
}

export async function getDemandOptions(type) {
	const resourceTypes = { team: '0ACT', additional: '0ADL', expense: '0EXP', service: '0SRV' }
	const resourceType = resourceTypes[type]
	if (!resourceType) throw new Error('Unsupported demand option type.')
	const cacheKey = ['expense', 'service'].includes(type) ? 'options:' + type : null
	const hit = cacheKey && getCached(cacheKey)
	if (hit) return hit
	const pending = pendingDemandOptions.get(type)
	if (pending) return pending
	const read = type === 'team' ? sapProjectIntegration.getTeamRoleOptions
		: type === 'additional' ? sapProjectIntegration.getAdditionalResourceOptions
			: type === 'expense' ? sapProjectIntegration.getExpenseTypeOptions
				: sapProjectIntegration.getServiceUnitOptions
	const request = read.call(sapProjectIntegration)
		.then(records => normalizeUniqueByCode(records
			.filter(item => String(item.EngagementProjectResourceType || '').trim() === resourceType)
			.map(item => ({ code: String(item.EngagementProjectResource || '').trim(), name: String(item.EngagementProjResourceText || '').trim() }))))
		.then(rows => cacheKey && rows.length ? setCached(cacheKey, rows, 600000) : rows)
		.finally(() => { if (pendingDemandOptions.get(type) === request) pendingDemandOptions.delete(type) })
	pendingDemandOptions.set(type, request)
	return request
}

const incomplete = new WeakSet()
export const isPartialRead = value => incomplete.has(value)
let pendingMasterData
const pendingFreshMasterData = new Map()
const pendingDemandOptions = new Map()

export async function getMasterData({ fresh = false, forceRefresh = false, warm = false } = {}) {
	if (fresh && !forceRefresh) {
		let pending = pendingFreshMasterData.get('master-data')
		if (!pending) {
			pending = loadMasterData().finally(() => {
				if (pendingFreshMasterData.get('master-data') === pending) pendingFreshMasterData.delete('master-data')
			})
			pendingFreshMasterData.set('master-data', pending)
		}
		return pending
	}
	if (forceRefresh) {
		inMemoryCache.delete('master-data')
		inMemoryCache.delete('demand-organizations')
		pendingOrganizations = undefined
		workforceCache.delete('standard')
	}
	const cached = forceRefresh || warm ? null : getCached('master-data')
	if (cached) return cached

	pendingMasterData ??= loadMasterData()
		.then(payload => incomplete.has(payload) ? payload : setCached('master-data', payload, masterDataCacheLifetime(CACHE_TTL_MS)))
		.finally(() => { pendingMasterData = undefined })
	return pendingMasterData
}

const WORKFORCE_CACHE_TTL_MS = Number(process.env.WORKFORCE_CACHE_TTL_MS || 60_000)
const workforceCache = new Map()
const pendingWorkforce = new Map()

import { queueMetrics } from '../integrations/sapProjectIntegration.js'
let backgroundBusy = false
export function claimBackground() {
	if (backgroundBusy || queueMetrics().queuedReads > 0) return false
	backgroundBusy = true
	return () => { backgroundBusy = false }
}

export function startWarmup() {
	const next = new Map()
	const tick = async () => {
		for (const name of ['WorkforceSBU', 'MasterData']) {
			const master = name === 'MasterData'
			const entry = () => master ? inMemoryCache.get('master-data') : workforceCache.get('with-sbu')
			const ttl = master ? CACHE_TTL_MS : WORKFORCE_CACHE_TTL_MS
			const start = Date.now()
			if (!(ttl > 0) || start < (next.get(name) || 0) ||
				(entry()?.expiresAt || 0) > start + ttl / 5) continue
			const release = claimBackground()
			if (!release) break
			const read = warm => master ? getMasterData({ warm }) : getCachedWorkforce({ includeSbu:true }, warm)
			try {
				const value = await read(true)
				const end = Date.now()
				const stored = entry()
				const hit = stored?.value === value && stored?.expiresAt > end && await read(false) === value
				console.log(JSON.stringify({ event:'reference_warm', name, ms:end-start, hit, lookupMs:Date.now()-end }))
				// Respect a shorter UCON retry deadline without repeatedly refreshing during cooldown.
				next.set(name, hit ? Math.min(stored.expiresAt, end + Math.floor(ttl * 0.75)) : end + 60000)
			} catch {
				next.set(name, Date.now() + 60000)
				console.warn(JSON.stringify({ event:'reference_warm_failed', name }))
			} finally { release() }
		}
		setTimeout(tick, 10000).unref()
	}
	setTimeout(tick, Number(process.env.CF_INSTANCE_INDEX || 0) * 3000).unref()
}

async function getCachedWorkforce(options = {}, warm = false) {
	const key = options.includeSbu ? 'with-sbu' : 'standard'
	const cached = workforceCache.get(key)
	cacheAccess(cached && cached.expiresAt > Date.now())
	if (!warm && cached && cached.expiresAt > Date.now()) return cached.value
	if (!pendingWorkforce.has(key)) {
		const pending = sapProjectIntegration.getWorkforceDirectory(options)
			.then(value => { if (fitsCache(value)) workforceCache.set(key, { value, expiresAt: Date.now() + WORKFORCE_CACHE_TTL_MS }); return value })
			.finally(() => pendingWorkforce.delete(key))
		pendingWorkforce.set(key, pending)
	}
	return pendingWorkforce.get(key)
}

function buildOrganizationOptions(serviceOrgCostCentersResult, serviceOrgTextsResult, deliveryOrganizationDivisionsResult) {
	const serviceOrgCostCenters =
		serviceOrgCostCentersResult.status === 'fulfilled'
			? serviceOrgCostCentersResult.value
			: readJsonEnv('FALLBACK_SERVICE_ORGANIZATION_COST_CENTERS', [])
	const serviceOrgTexts = serviceOrgTextsResult.status === 'fulfilled' ? serviceOrgTextsResult.value : []
	const serviceOrgNamesByCode = new Map(
		serviceOrgTexts
			.filter(item => !item.language || item.language.toUpperCase() === 'EN')
			.map(item => [String(item.code).trim(), item.name]),
	)
	const deliveryOrganizationDivisionsRaw = deliveryOrganizationDivisionsResult.status === 'fulfilled'
		? deliveryOrganizationDivisionsResult.value
		: []
	const orgIdsFromServiceOrganizationMappings = normalizeUniqueByCode([
		...serviceOrgTexts
			.filter(item => !item.language || item.language.toUpperCase() === 'EN')
			.map(item => ({ code: item.code, name: item.name })),
		...serviceOrgCostCenters.map(mapping => ({
			code: mapping.orgId,
			name: serviceOrgNamesByCode.get(String(mapping.orgId).trim()) || mapping.name || mapping.orgId,
		})),
		...deliveryOrganizationDivisionsRaw.map(item => ({
			code: item.code,
			name: serviceOrgNamesByCode.get(String(item.code).trim()) || item.code,
		})),
	])
	const orgIds = orgIdsFromServiceOrganizationMappings.length
		? orgIdsFromServiceOrganizationMappings
		: readJsonEnv('ORG_IDS', DEFAULT_ORG_IDS)
	return { serviceOrgCostCenters, serviceOrgNamesByCode, deliveryOrganizationDivisionsRaw, orgIds }
}

// Detail rows only need organization labels. An unrelated partner denial must
// not trigger the entire master-data request again for every work package.
let pendingOrganizations
async function getDemandOrganizations() {
	const cached = getCached('master-data')?.orgIds ?? getCached('demand-organizations')
	if (cached) return cached
	if (pendingMasterData) return (await pendingMasterData).orgIds
	if (!pendingOrganizations) {
		const pending = Promise.allSettled([
			sapProjectIntegration.getServiceOrganizationCostCenters(),
			sapProjectIntegration.getServiceOrganizationTexts(),
			sapProjectIntegration.getDeliveryOrganizationDivisions(),
		]).then(results => {
			const { orgIds } = buildOrganizationOptions(...results)
			if (pendingOrganizations === pending && results.every(r => r.status === 'fulfilled')) {
				setCached('demand-organizations', orgIds)
			}
			return orgIds
		}).finally(() => { if (pendingOrganizations === pending) pendingOrganizations = undefined })
		pendingOrganizations = pending
	}
	return pendingOrganizations
}

async function loadMasterData() {
	const sources = await Promise.allSettled([
		sapProjectIntegration.getCompanyCodes(),
		sapProjectIntegration.getCostCenters(),
		sapProjectIntegration.getProfitCenters(),
		sapProjectIntegration.getServiceOrganizationCostCenters(),
		sapProjectIntegration.getServiceOrganizationTexts(),
		sapProjectIntegration.getCustomerData(),
		sapProjectIntegration.getCurrencies(),
		sapProjectIntegration.getBusinessPartners(),
		getCachedWorkforce(),
		sapProjectIntegration.getProjectNatures(),
		sapProjectIntegration.getServiceUnitOptions(),
		sapProjectIntegration.getTeamRoleOptions(),
		sapProjectIntegration.getAdditionalResourceOptions(),
		sapProjectIntegration.getExpenseTypeOptions(),
		sapProjectIntegration.getDeliveryOrganizationDivisions(),
		sapProjectIntegration.getProfitCenterCompanyAssignments(),
		sapProjectIntegration.getBusinessUnits(),
	])

	const [companyCodesResult, costCentersResult, profitCentersResult, serviceOrgCostCentersResult, serviceOrgTextsResult, customersResult, currenciesResult, businessPartnersResult, workforceResult, projectNaturesResult, serviceUnitsResult, teamRolesResult, additionalResourceTypesResult, expenseTypesResult, deliveryOrganizationDivisionsResult, profitCenterCompanyAssignmentsResult, businessUnitsResult] = sources
	const rawCostCenters =
		costCentersResult.status === 'fulfilled'
			? costCentersResult.value
			: readJsonEnv('FALLBACK_COST_CENTERS', [])
	const { serviceOrgCostCenters, serviceOrgNamesByCode, deliveryOrganizationDivisionsRaw, orgIds } =
		buildOrganizationOptions(serviceOrgCostCentersResult, serviceOrgTextsResult, deliveryOrganizationDivisionsResult)
	const customers =
		customersResult.status === 'fulfilled'
			? customersResult.value
			: readJsonEnv('FALLBACK_CUSTOMERS', [])
	const orgIdByCostCenter = new Map(
		serviceOrgCostCenters.map(mapping => [String(mapping.costCenter).trim(), String(mapping.orgId).trim()]),
	)
	const costCenters = rawCostCenters.map(costCenter => ({
		...costCenter,
		orgId: orgIdByCostCenter.get(String(costCenter.code || '').trim()) || '',
	}))
	const currencies =
		currenciesResult.status === 'fulfilled'
			? currenciesResult.value
			: readJsonEnv('FALLBACK_CURRENCIES', [{ code: 'INR', name: 'Indian Rupee' }])
	const profitCenters =
		profitCentersResult.status === 'fulfilled'
			? normalizeUniqueByCode(profitCentersResult.value)
			: readJsonEnv('FALLBACK_PROFIT_CENTERS', [])
	const workforce = workforceResult.status === 'fulfilled' ? workforceResult.value : []
	const serviceUnits = serviceUnitsResult.status === 'fulfilled'
		? normalizeUniqueByCode(serviceUnitsResult.value
			.filter(item => String(item.EngagementProjectResourceType || '').trim() === '0SRV')
			.map(item => ({ code: String(item.EngagementProjectResource || '').trim(), name: String(item.EngagementProjResourceText || item.EngagementProjectResource || '').trim() })))
		: []
	const teamRoles = teamRolesResult.status === 'fulfilled'
		? normalizeUniqueByCode(teamRolesResult.value
			.filter(item => String(item.EngagementProjectResourceType || '').trim() === '0ACT')
			.map(item => ({ code: String(item.EngagementProjectResource || '').trim(), name: String(item.EngagementProjResourceText || item.EngagementProjectResource || '').trim() })))
		: []
	const additionalResourceTypes = additionalResourceTypesResult.status === 'fulfilled'
		? normalizeUniqueByCode(additionalResourceTypesResult.value
			.filter(item => String(item.EngagementProjectResourceType || '').trim() === '0ADL')
			.map(item => ({ code: String(item.EngagementProjectResource || '').trim(), name: String(item.EngagementProjResourceText || item.EngagementProjectResource || '').trim() })))
		: []
	const expenseTypes = expenseTypesResult.status === 'fulfilled'
		? normalizeUniqueByCode(expenseTypesResult.value
			.filter(item => String(item.EngagementProjectResourceType || '').trim() === '0EXP')
			.map(item => ({ code: String(item.EngagementProjectResource || '').trim(), name: String(item.EngagementProjResourceText || item.EngagementProjectResource || '').trim() })))
		: []
	const verifiedBusinessPartnerCandidates = [
		...(businessPartnersResult.status === 'fulfilled' ? businessPartnersResult.value : []),
		...readJsonEnv('FALLBACK_BUSINESS_PARTNERS', []),
	]
	const businessPartnerCandidates = [
		...verifiedBusinessPartnerCandidates,
		...workforce.map(person => ({ id: person.person, name: person.personFullName })),
	]
	const businessPartners = [...new Map(
		businessPartnerCandidates
			.filter(partner => partner?.id)
			.map(partner => [String(partner.id).trim(), partner]),
	).values()]
	const workforceByPerson = new Map()
	const workforceByExternalId = new Map()
	for (const person of workforce) {
		const personId = String(person.person || '').trim().toLowerCase()
		if (personId) workforceByPerson.set(personId, person)
		const externalId = String(person.personExternalId || '').trim().toLowerCase()
		if (externalId) workforceByExternalId.set(externalId, person)
	}
	const personIdFromProfitCenterUser = value => String(value || '').trim().toLowerCase().replace(/^cb/i, '').replace(/^0+/, '')
	const companyCodesByProfitCenter = profitCenterCompanyAssignmentsResult.status === 'fulfilled'
		? profitCenterCompanyAssignmentsResult.value
		: new Map()
	const profitCentersWithHeads = profitCenters.map(profitCenter => {
		const sbuHeadPersonId = personIdFromProfitCenterUser(profitCenter.sbuHeadUserId)
		const sbuHeadPerson = workforceByPerson.get(sbuHeadPersonId)
		const buHeadIdentifier = String(profitCenter.buHeadEmployeeId || '').trim().toLowerCase()
		const buHeadPerson = workforceByExternalId.get(buHeadIdentifier) ||
			workforceByPerson.get(personIdFromProfitCenterUser(buHeadIdentifier))
		return {
			...profitCenter,
			assignedCompanyCodes: [...(companyCodesByProfitCenter.get(profitCenter.code.trim()) || [])],
			buHead: buHeadPerson?.personFullName || profitCenter.buHead || '',
			buHeadPersonId: buHeadPerson?.person || '',
			buHeadExternalId: buHeadPerson?.personExternalId || '',
			sbuHead: sbuHeadPerson?.personFullName || profitCenter.sbuHead || '',
			sbuHeadPersonId: sbuHeadPerson?.person || '',
			sbuHeadExternalId: sbuHeadPerson?.personExternalId || '',
		}
	})
	const businessUnits = businessUnitsResult.status === 'fulfilled' ? businessUnitsResult.value : []
	const profitCenterGroupsByCode = new Map()
	for (const unit of businessUnits) {
		const group = profitCenterGroupsByCode.get(unit.name) || {
			code: unit.name,
			name: unit.name,
			hierarchyIds: [],
			buHead: '',
			buHeadPersonId: '',
			buHeadEmployeeId: '',
			buHeadExternalId: '',
		}
		if (unit.hierarchyId && !group.hierarchyIds.includes(unit.hierarchyId)) {
			group.hierarchyIds.push(unit.hierarchyId)
		}
		const employeeId = unit.buHeadEmployeeId.toLowerCase()
		const head = workforceByExternalId.get(employeeId) ||
			workforceByPerson.get(personIdFromProfitCenterUser(employeeId))
		if (!group.buHeadPersonId && (head || !group.buHead)) {
			group.buHead = head?.personFullName || unit.buHead
			group.buHeadPersonId = head?.person || ''
			group.buHeadEmployeeId = unit.buHeadEmployeeId
			group.buHeadExternalId = head?.personExternalId || ''
		}
		profitCenterGroupsByCode.set(group.code, group)
	}
	const profitCenterGroups = [...profitCenterGroupsByCode.values()]

	const companyCodesFromSap = companyCodesResult.status === 'fulfilled'
		? normalizeUniqueByCode(companyCodesResult.value)
		: []
	const companyCodesFromCostCenters = normalizeUniqueByCode(
		DEFAULT_COMPANY_CODES.concat(costCenters
			.filter(costCenter => costCenter.companyCode)
			.map(costCenter => ({ code: costCenter.companyCode, name: costCenter.companyCode }))),
	)
	const customerGroupsFromCustomerData = normalizeUniqueByCode(
		customers
			.filter(customer => customer.customerGroup)
			.map(customer => ({ code: customer.customerGroup, name: customer.customerGroupName || customer.customerGroup })),
	)

	const payload = {
		companyCodes: companyCodesFromSap.length ? companyCodesFromSap : companyCodesFromCostCenters,
		projectNatures: projectNaturesResult.status === 'fulfilled' && projectNaturesResult.value.length
			? normalizeUniqueByCode(projectNaturesResult.value)
			: [
			{ code: 'COR', name: 'Cost of Revenue' },
			{ code: 'SE', name: 'Selling Expense' },
			{ code: 'G-A', name: 'General & Administrative' },
			],
		billability: [
			{ code: 'Billable', name: 'Billable' },
			{ code: 'Non-Billable', name: 'Non-Billable' },
		],
		customerGroups: customerGroupsFromCustomerData.length
			? customerGroupsFromCustomerData
			: readJsonEnv('CUSTOMER_GROUPS', DEFAULT_CUSTOMER_GROUPS),
		projectCategories: readJsonEnv('PROJECT_CATEGORIES', DEFAULT_PROJECT_CATEGORIES),
		currencies,
		projectStages: readJsonEnv('PROJECT_STAGES', DEFAULT_PROJECT_STAGES),
		costCenters,
		profitCenters: profitCentersWithHeads,
		profitCenterGroups,
		customers,
		deliveryOrganizationDivisions: deliveryOrganizationDivisionsRaw.map(item => ({
			...item,
			name: serviceOrgNamesByCode.get(item.code) || item.code,
		})),
		orgIds,
		roles: ROLES,
		businessPartners,
		serviceUnits,
		teamRoles,
		additionalResourceTypes,
		expenseTypes,
		inExecutionStageCode: process.env.IN_EXECUTION_STAGE_CODE || 'P002',
		defaults: getConfiguredDefaults(),
	}

	if (sources.some(source => source.status === 'rejected')) incomplete.add(payload)
	return payload
}

export async function getCustomersForProject({ customerGroup, costCenter, profitCenter, projectNature }) {
	const customers = await sapProjectIntegration.getCustomerData()
	const filtered = customerGroup
		? customers.filter(customer => customer.customerGroup === customerGroup)
		: [...customers.reduce((byCode, customer) => {
			const current = byCode.get(customer.code)
			if (!current || (!current.customerGroup && customer.customerGroup)) {
				byCode.set(customer.code, customer)
			}
			return byCode
		}, new Map()).values()]
	const profitCenterData = profitCenter
		? await sapProjectIntegration.getProfitCenterByCode(profitCenter)
		: null
	return {
		customers: filtered,
		profitCenter: profitCenterData,
	}
}

export function getPaymentTermOptions() {
	return sapProjectIntegration.getPaymentTermOptions()
}

export async function getCustomerPaymentTerms({ customerCode, companyCode }) {
	return sapProjectIntegration.getCustomerPaymentTerms({ customerCode, companyCode })
}

export async function getWorkforceDirectory(options) {
	const workforce = await timedWorkforce(!!options?.includeSbu)
	return { workforce }
}

function selectableWorkItems(records) {
	const workItems = new Map()
	for (const item of records) {
		const code = String(item.Workitem || item.WorkItem || '').trim()
		if (code && code.toUpperCase() !== 'USR1' && !workItems.has(code)) {
			workItems.set(code, item.Workitemname || item.WorkItemName || '')
		}
	}
	return workItems
}

export async function createWorkPackage(payload) {
	const projectId = String(payload.projectId || '').trim()
	return withWorkPackageBatchQueue(projectId, () => createSingleWorkPackage(projectId, payload))
}

async function createSingleWorkPackage(projectId, payload) {
	const [records, workPackageId] = await Promise.all([
		payload.assignAllWorkItems === true ? sapProjectIntegration.getWorkPackageWorkItems() : [],
		workPackageIdCache.get(projectId) || sapProjectIntegration.generateWorkPackageId(projectId),
	])
	const workItems = selectableWorkItems(records)

	const prefix = `${projectId}.1.`
	const sequence = Number(String(workPackageId).slice(prefix.length))
	if (Number.isInteger(sequence) && sequence > 0) {
		if (workPackageIdCache.size >= 1024 && !workPackageIdCache.has(projectId)) workPackageIdCache.delete(workPackageIdCache.keys().next().value)
		workPackageIdCache.set(projectId, `${prefix}${sequence + 1}`)
	}

	const workPackagePayload = {
		ProjectID: projectId,
		WorkPackageID: workPackageId,
		WorkPackageName: payload.workPackageName,
		Description: payload.description,
		WPStartDate: toProjectDate(payload.startDate),
		WPEndDate: toProjectDate(payload.endDate),
	}

	if (payload.type === 'service') {
		workPackagePayload.WorkPackageType = 'U'
		workPackagePayload.UnitId = payload.unitId
		if (payload.unitQuantity !== undefined && payload.unitQuantity !== null && String(payload.unitQuantity).trim() !== '') {
			workPackagePayload.UnitQuantity = String(payload.unitQuantity)
		}
	}

	const result = await sapProjectIntegration.createWorkPackage(workPackagePayload)
	const failedWorkItems = await assignWorkItems(projectId, result.workPackageId, workPackagePayload.WorkPackageName, workItems)
	return {
		status: 'success',
		message: 'Work package created successfully.',
		workPackageId: result.workPackageId,
		failedWorkItems,
	}
}

async function assignWorkItems(projectId, workPackageId, workPackageName, workItems) {
	const failedWorkItems = []
	for (const [code, name] of workItems) {
		try {
			await sapProjectIntegration.createWorkPackageWorkItem({
				ProjectID: projectId,
				WorkPackageID: workPackageId,
				WorkPackageName: workPackageName,
				Workitem: code,
				Workitemname: name,
			})
			workItemsChanged()
		} catch (error) {
			console.warn(`[SAP] Could not assign work item ${code} to ${workPackageId}: ${error?.message || error}`)
			failedWorkItems.push(code)
		}
	}
	return failedWorkItems
}

async function assignDefaultWorkPackageItems(projectId) {
	try {
		const { WorkPackageID, WorkPackageName } = await sapProjectIntegration.waitForDefaultWorkPackage(projectId)
		if (!WorkPackageID || !WorkPackageName) throw new Error('SAP returned an incomplete default work package.')
		const records = await sapProjectIntegration.getWorkPackageWorkItems()
		const workItems = selectableWorkItems(records)
		if (workItems.size !== 3) {
			return `Expected three selectable SAP work items for ${WorkPackageID}, but found ${workItems.size}.`
		}
		for (const item of records) {
			if (item.ProjectID === projectId && item.WorkPackageID === WorkPackageID) {
				workItems.delete(String(item.Workitem || item.WorkItem || '').trim())
			}
		}
		const failed = await assignWorkItems(projectId, WorkPackageID, WorkPackageName, workItems)
		if (failed.length) return `Could not assign these work items to ${WorkPackageID}: ${failed.join(', ')}.`
	} catch (error) {
		console.warn(`[SAP] Default work item assignment failed for ${projectId}: ${error?.message || error}`)
		return 'Could not complete work item assignment for the default work package in SAP.'
	}
}

export async function createWorkPackagesBatch(payload) {
	const projectId = String(payload?.projectId || '').trim()
	const rows = Array.isArray(payload?.workPackages) ? payload.workPackages : []
	if (!projectId || !rows.length) throw new Error('Project ID and at least one work package are required.')
	return withWorkPackageBatchQueue(projectId, async () => {
	// Always read live next WorkPackageID from SAP to prevent stale cache collisions or skipped IDs.
	let workItemsLoadError = ''
	const [initialNextId, availableWorkItemRecords] = await Promise.all([
		sapProjectIntegration.generateWorkPackageId(projectId),
		payload?.assignAllWorkItems === false
			? Promise.resolve([])
			: sapProjectIntegration.getWorkPackageWorkItems().catch(error => {
				workItemsLoadError = error?.message || 'Could not load SAP work items.'
				console.warn(`[SAP] Could not load work items for bulk work package creation on ${projectId}: ${workItemsLoadError}`)
				return []
			}),
	])
	const workItemsToAssign = selectableWorkItems(availableWorkItemRecords)
	let nextId = initialNextId
	const prefix = `${projectId}.1.`
	const prepared = rows.map(row => {
		const sequence = Number(String(nextId).slice(prefix.length))
		if (!Number.isInteger(sequence) || sequence <= 0) throw new Error('Unable to generate a Work Package ID for this project.')
		const workPackageId = nextId
		nextId = `${prefix}${sequence + 1}`
		const sapPayload = {
			ProjectID: projectId,
			WorkPackageID: workPackageId,
			WorkPackageName: String(row.workPackageName || '').trim(),
			Description: String(row.description || ''),
			WPStartDate: toProjectDate(row.startDate),
			WPEndDate: toProjectDate(row.endDate),
		}
		if (row.type === 'service') {
			sapPayload.WorkPackageType = 'U'
			sapPayload.UnitId = String(row.unitId || '').trim()
			sapPayload.UnitQuantity = String(row.unitQuantity || '').trim()
		}
		return sapPayload
	})
	// Clear any stale cached ID for this project so subsequent operations always stay synced with SAP.
	workPackageIdCache.delete(projectId)
	const results = new Array(prepared.length)
	// SAP serializes project-definition writes internally. Keep one batch active
	// per project to avoid concurrent requests failing with project-definition errors.
	const batchSize = 15
	const concurrency = 1
	const batches = Array.from({ length: Math.ceil(prepared.length / batchSize) }, (_, index) => ({
		start: index * batchSize,
		items: prepared.slice(index * batchSize, (index + 1) * batchSize),
	}))
	let nextBatch = 0
	let stopReason = ''
	await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
		while (nextBatch < batches.length) {
			const batch = batches[nextBatch++]
			if (stopReason) {
				batch.items.forEach((item, index) => { results[batch.start + index] = { status: 'notAttempted', reason: stopReason } })
				continue
			}
			try {
				const outcomes = await sapProjectIntegration.createWorkPackagesBatch(batch.items)
				batch.items.forEach((item, index) => {
					results[batch.start + index] = outcomes[index] || { status: 'unknown', reason: 'SAP did not return a result for this row; verify in SAP before retrying.' }
				})
				if (outcomes.some(outcome => outcome?.status === 'unknown')) {
					stopReason = 'The previous SAP batch returned an unconfirmed result. Remaining rows were not sent.'
				} else if (outcomes.some(outcome => outcome?.status === 'failed' && /unable to read details of project definition/i.test(outcome.reason || ''))) {
					stopReason = 'SAP could not read the project definition. Remaining rows were not sent.'
				}
			} catch (error) {
				const reason = error?.message || 'SAP did not return a result for this batch; verify in SAP before retrying.'
				batch.items.forEach((item, index) => { results[batch.start + index] = { status: 'unknown', reason, outcomeUncertain: true } })
				stopReason = 'The previous SAP batch could not be verified. Remaining rows were not sent.'
			}
		}
	}))
	const missingResponse = results.map((result, index) => result?.status === 'unknown' ? index : -1).filter(index => index >= 0)
	if (missingResponse.length) {
		try {
			const existingIds = new Set(await sapProjectIntegration.getExistingWorkPackageIds({ projectId, workPackageIds: missingResponse.map(index => prepared[index].WorkPackageID) }))
			for (const index of missingResponse) {
				if (existingIds.has(prepared[index].WorkPackageID)) results[index] = { status: 'success', reason: '', rawStatus: 200 }
				else if (!results[index].outcomeUncertain) results[index] = { status: 'failed', reason: 'SAP confirmed this work package was not created. Correct the row and upload the failed results again.', rawStatus: 404 }
			}
		} catch (error) {
			for (const index of missingResponse) results[index] = { ...results[index], reason: `${results[index].reason} Verification lookup failed: ${error?.message || 'SAP lookup unavailable.'}` }
		}
	}

	// Auto-assign default selectable SAP Work Items to all newly created work packages via $batch (matching Manual Create).
	const failedWorkItemsByRow = new Map()
	if (workItemsToAssign.size > 0) {
		const workItemPayloads = []
		const workItemRowMeta = []
		results.forEach((result, index) => {
			if (result?.status !== 'success') return
			const wp = prepared[index]
			for (const [code, name] of workItemsToAssign) {
				workItemPayloads.push({
					ProjectID: projectId,
					WorkPackageID: wp.WorkPackageID,
					WorkPackageName: wp.WorkPackageName,
					Workitem: code,
					Workitemname: name,
				})
				workItemRowMeta.push({ rowIndex: index, code })
			}
		})
		const wiBatchSize = 60
		for (let offset = 0; offset < workItemPayloads.length; offset += wiBatchSize) {
			const chunkPayloads = workItemPayloads.slice(offset, offset + wiBatchSize)
			const chunkMeta = workItemRowMeta.slice(offset, offset + wiBatchSize)
			try {
				const wiOutcomes = await sapProjectIntegration.createWorkPackageWorkItemsBatch(chunkPayloads)
				if (wiOutcomes.some(row => row?.status === 'success')) workItemsChanged()
				chunkMeta.forEach((meta, idx) => {
					if (wiOutcomes[idx]?.status !== 'success') {
						const list = failedWorkItemsByRow.get(meta.rowIndex) || []
						list.push(meta.code)
						failedWorkItemsByRow.set(meta.rowIndex, list)
					}
				})
			} catch (error) {
				console.warn(`[SAP] Bulk work item assignment batch failed on ${projectId}: ${error?.message || error}`)
				chunkMeta.forEach(meta => {
					const list = failedWorkItemsByRow.get(meta.rowIndex) || []
					list.push(meta.code)
					failedWorkItemsByRow.set(meta.rowIndex, list)
				})
			}
		}
	}

	return results.map((result, index) => {
		const failedWorkItems = failedWorkItemsByRow.get(index) || (result?.status === 'success' && workItemsLoadError ? [`ALL (${workItemsLoadError})`] : [])
		return {
			...result,
			workPackageId: prepared[index].WorkPackageID,
			...(failedWorkItems.length ? { failedWorkItems } : {}),
		}
	})
	})
}

export async function createWorkPackageWorkItem(payload) {
	const projectId = String(payload.projectId || '').trim()
	const workPackageId = String(payload.workPackageId || '').trim()
	const workPackageName = String(payload.workPackageName || '').trim()
	const workItem = String(payload.workItem || '').trim()
	if (!projectId || !workPackageId || !workPackageName || !workItem) throw new Error('Project, work package, and work item are required.')
	const assignedItems = await sapProjectIntegration.getWorkPackageWorkItems()
	const alreadyAssigned = assignedItems.some(item =>
		String(item.ProjectID || '').trim() === projectId &&
		String(item.WorkPackageID || '').trim() === workPackageId &&
		String(item.Workitem || item.WorkItem || '').trim() === workItem,
	)
	if (alreadyAssigned) return { status: 'success', message: 'Work item is already assigned.' }
	await sapProjectIntegration.createWorkPackageWorkItem({
		ProjectID: projectId,
		WorkPackageID: workPackageId,
		WorkPackageName: workPackageName,
		Workitem: workItem,
		Workitemname: String(payload.workItemName || '').trim(),
	})
	workItemsChanged()
	return { status: 'success', message: 'Work item assigned successfully.' }
}

export async function deleteWorkPackageWorkItem(payload) {
	const projectId = String(payload.projectId || '').trim()
	const workPackageId = String(payload.workPackageId || '').trim()
	const workPackageName = String(payload.workPackageName || '').trim()
	const workItem = String(payload.workItem || '').trim()
	if (!projectId || !workPackageId || !workPackageName || !workItem) throw new Error('Project, work package, work package name, and work item are required.')
	const assignedItems = await sapProjectIntegration.getWorkPackageWorkItems()
	const existing = assignedItems.find(item =>
		String(item.ProjectID || '').trim() === projectId &&
		String(item.WorkPackageID || '').trim() === workPackageId &&
		String(item.Workitem || item.WorkItem || '').trim() === workItem,
	)
	if (!existing) return { status: 'success', message: 'Work item is already unassigned.' }
	await sapProjectIntegration.deleteWorkPackageWorkItem({
		projectId,
		workPackageId,
		workPackageName: String(existing.WorkPackageName || workPackageName).trim(),
		workItem,
	})
	workItemsChanged()
	return { status: 'success', message: 'Work item unassigned successfully.' }
}

export async function updateWorkPackage(projectId, workPackageId, payload) {
	const sapPayload = {}
	if (Object.hasOwn(payload, 'name')) sapPayload.WorkPackageName = String(payload.name ?? '').trim()
	if (Object.hasOwn(payload, 'description')) sapPayload.Description = String(payload.description ?? '')
	if (Object.hasOwn(payload, 'startDate')) sapPayload.WPStartDate = toProjectDate(payload.startDate)
	if (Object.hasOwn(payload, 'endDate')) sapPayload.WPEndDate = toProjectDate(payload.endDate)
	if (Object.hasOwn(payload, 'unitId')) sapPayload.UnitId = String(payload.unitId ?? '').trim()
	if (Object.hasOwn(payload, 'unitQuantity')) sapPayload.UnitQuantity = String(payload.unitQuantity ?? '')
	return sapProjectIntegration.updateWorkPackage({
		projectId,
		workPackageId,
		workPackageName: payload.workPackageName,
		payload: sapPayload,
	})
}

export async function updateWorkPackagesBatch(payload) {
	const projectId = String(payload?.projectId || '').trim()
	const updates = Array.isArray(payload?.updates) ? payload.updates : []
	if (!projectId || !updates.length) throw new Error('Project ID and at least one work package update are required.')
	return withWorkPackageBatchQueue(projectId, async () => {
		const prepared = updates.map(item => {
			const sapPayload = {}
			if (Object.hasOwn(item, 'name')) sapPayload.WorkPackageName = String(item.name ?? '').trim()
			if (Object.hasOwn(item, 'description')) sapPayload.Description = String(item.description ?? '')
			if (Object.hasOwn(item, 'startDate')) sapPayload.WPStartDate = toProjectDate(item.startDate)
			if (Object.hasOwn(item, 'endDate')) sapPayload.WPEndDate = toProjectDate(item.endDate)
			if (Object.hasOwn(item, 'unitId')) sapPayload.UnitId = String(item.unitId ?? '').trim()
			if (Object.hasOwn(item, 'unitQuantity')) sapPayload.UnitQuantity = String(item.unitQuantity ?? '')
			return {
				projectId,
				workPackageId: String(item.workPackageId || '').trim(),
				workPackageName: String(item.workPackageName || '').trim(),
				payload: sapPayload,
			}
		})
		const results = new Array(prepared.length)
		const batchSize = 20
		let stopReason = ''
		for (let offset = 0; offset < prepared.length; offset += batchSize) {
			const chunk = prepared.slice(offset, offset + batchSize)
			if (stopReason) {
				chunk.forEach((_, idx) => { results[offset + idx] = { status: 'notAttempted', reason: stopReason } })
				continue
			}
			try {
				const outcomes = await sapProjectIntegration.updateWorkPackagesBatch(chunk)
				chunk.forEach((_, idx) => {
					results[offset + idx] = outcomes[idx] || { status: 'unknown', reason: 'SAP did not return a result for this update; verify in SAP before retrying.' }
				})
				if (outcomes.some(outcome => outcome?.status === 'failed' && /unable to read details of project definition/i.test(outcome.reason || ''))) {
					stopReason = 'SAP could not read the project definition. Remaining updates were not sent.'
				}
			} catch (error) {
				const reason = error?.message || 'SAP did not return a result for this update batch; verify in SAP before retrying.'
				chunk.forEach((_, idx) => { results[offset + idx] = { status: 'unknown', reason } })
				stopReason = 'The previous SAP update batch could not be verified. Remaining updates were not sent.'
			}
		}
		return results.map((result, index) => ({ ...result, workPackageId: prepared[index].workPackageId }))
	})
}

export async function deleteWorkPackage(projectId, workPackageId, workPackageName) {
	const safeProjectId = String(projectId || '').trim()
	const safeWorkPackageId = String(workPackageId || '').trim()
	const safeWorkPackageName = String(workPackageName || '').trim()
	if (!safeProjectId || !safeWorkPackageId || !safeWorkPackageName) {
		throw new Error('Project ID, work package ID, and work package name are required.')
	}
	await sapProjectIntegration.deleteWorkPackage({
		projectId: safeProjectId,
		workPackageId: safeWorkPackageId,
		workPackageName: safeWorkPackageName,
	})
	return { status: 'success', message: 'Work package deleted successfully.' }
}

function toDemandSapPayload(payload) {
	const base = {
		ProjectID: payload.projectId,
		WorkPackageID: payload.workPackageId,
		WorkPackageName: payload.workPackageName,
		ResType: payload.type === 'team' ? '0ACT' : payload.type === 'additional' ? '0ADL' : '0EXP',
		ResourceId: payload.resourceId,
	}
	if (String(payload.requestedWorker || '').trim()) base.WorkforcePersonUserID = String(payload.requestedWorker).trim()

	if (payload.type === 'team') {
		const category = String(payload.billingControlCategory || '').trim().toLowerCase()
		const billingControlCategory = category.includes('non') ? 'NON_BILL' : ' '
		Object.assign(base, { Effort: normalizeTeamEffortForSap(payload.resourceId, payload.effort), Skills: payload.skills || '', DelvryServOrg: payload.deliveryServiceOrg, ExpenseRevenue: payload.expenseRevenue, BillingControlCategory: billingControlCategory })
		if (String(payload.workitem || '').trim()) base.Workitem = payload.workitem.trim()
	} else if (payload.type === 'additional') {
		const category = String(payload.billingControlCategory || '').trim().toLowerCase()
		const billingControlCategory = category.includes('non') ? 'NON_BILL' : ' '
		Object.assign(base, { Effort: String(payload.effort), DelvryServOrg: payload.deliveryServiceOrg, ExpenseRevenue: String(payload.expenseRevenue || '0'), BillingControlCategory: billingControlCategory })
		if (String(payload.unitOfMeasure || '').trim()) base.UnitOfMeasure = String(payload.unitOfMeasure).trim()
		if (String(payload.workitem || '').trim()) base.Workitem = payload.workitem.trim()
	} else {
		const category = String(payload.billingControlCategory || '').trim().toLowerCase()
		const billingControlCategory = category.includes('non') ? 'NON_BILL' : ' '
		Object.assign(base, { BillingControlCategory: billingControlCategory, ExpenseCost: String(payload.expenseCost || '0'), ExpenseRevenue: String(payload.expenseRevenue || '0') })
		if (String(payload.effort || '').trim()) base.Effort = String(payload.effort).trim()
	}
	return base
}


export async function createDemand(payload) {
	await sapProjectIntegration.createDemand(toDemandSapPayload(payload))
	return { status: 'success', message: 'Demand created successfully in SAP.' }
}

export async function createDemandsBatch(payload) {
	const projectId = String(payload?.projectId || '').trim()
	const rows = Array.isArray(payload?.demands) ? payload.demands : []
	if (!projectId || !rows.length) throw new Error('Project and at least one demand row are required.')
	const prepared = rows.map((row, index) => {
		const demand = {
			...row,
			projectId,
			workPackageId: String(row?.workPackageId || '').trim(),
			workPackageName: String(row?.workPackageName || '').trim(),
			workPackageType: String(row?.workPackageType || '').trim(),
		}
		const isServiceWp = ['service', 'u'].includes(demand.workPackageType.toLowerCase())
		if (isServiceWp) {
			demand.billingControlCategory = 'Non-Billable'
			demand.expenseRevenue = '0'
		}
		if (!demand.workPackageId || !demand.workPackageName) throw new Error(`Row ${index + 1}: a valid Work Package ID is required.`)
		const type = String(demand.type || '').trim()
		if (!['team', 'additional', 'expense'].includes(type)) throw new Error(`Row ${index + 1}: choose Role, Additional Resource, or Expense.`)
		if (!String(demand.resourceId || '').trim()) throw new Error(`Row ${index + 1}: resource/service/expense type is required.`)
		if (type === 'team' && (!Number.isFinite(Number(demand.effort)) || Number(demand.effort) <= 0)) throw new Error(`Row ${index + 1}: planned effort must be greater than zero.`)
		if (type === 'additional' && (!Number.isFinite(Number(demand.effort)) || Number(demand.effort) <= 0)) throw new Error(`Row ${index + 1}: quantity must be greater than zero.`)
		if (type === 'expense' && (!String(demand.expenseCost || '').trim() || !Number.isFinite(Number(demand.expenseCost)) || Number(demand.expenseCost) <= 0)) throw new Error(`Row ${index + 1}: expense cost must be greater than zero.`)
		if (!isServiceWp && type === 'expense' && String(demand.expenseRevenue || '').trim() && (!Number.isFinite(Number(demand.expenseRevenue)) || Number(demand.expenseRevenue) < 0)) throw new Error(`Row ${index + 1}: optional expense revenue must be zero or greater.`)
		if ((type === 'team' || type === 'additional') && !String(demand.deliveryServiceOrg || '').trim()) throw new Error(`Row ${index + 1}: delivery organization is required for this demand type.`)
		return toDemandSapPayload(demand)
	})
	const results = new Array(prepared.length)
	const batchSize = 50
	for (let offset = 0; offset < prepared.length; offset += batchSize) {
		const batch = prepared.slice(offset, offset + batchSize)
		try {
			const outcomes = await sapProjectIntegration.createDemandsBatch(batch)
			batch.forEach((item, index) => { results[offset + index] = outcomes[index] || { status: 'unknown', reason: 'SAP did not return a result for this demand row; verify in SAP before retrying.' } })
			if (outcomes.some(outcome => outcome?.status === 'unknown')) {
				for (let index = offset + batch.length; index < prepared.length; index += 1) results[index] = { status: 'notAttempted', reason: 'This row was not sent because the previous SAP batch could not be verified.' }
				break
			}
		} catch (error) {
			batch.forEach((_item, index) => { results[offset + index] = { status: 'unknown', reason: error?.message || 'SAP did not return a result for this batch; verify in SAP before retrying.' } })
			for (let index = offset + batch.length; index < prepared.length; index += 1) results[index] = { status: 'notAttempted', reason: 'This row was not sent because the previous SAP batch could not be verified.' }
			break
		}
	}
	return results
}

async function withDemandProjectCompany(payload) {
	const projectId = String(payload.projectId || '').trim()
	if (!String(payload.companyCode || '').trim() && projectId) {
		const { project } = await getProjectWorkspace(projectId)
		return { ...payload, companyCode: project.contractingCompanyCode }
	}
	return payload
}

async function withDemandCostContext(payload) {
	const lookup = await withDemandProjectCompany(payload)
	if ((!lookup.workPackageStartDate || !lookup.workPackageEndDate) && lookup.projectId) {
		const workspace = await sapProjectIntegration.getProjectWorkspace(lookup.projectId)
		const workPackage = workspace?.workPackages.find(item => item.WorkPackageID === lookup.workPackageId)
		lookup.workPackageStartDate = formatSapDate(workPackage?.WPStartDate)
		lookup.workPackageEndDate = formatSapDate(workPackage?.WPEndDate)
	}
	return lookup
}

// Scope reference data and pending lookups to the same write generation.
// Detached work can finish, but cannot populate the next generation.
import { isConfirmedRateRead } from '../integrations/sapProjectIntegration.js'
const confirmedCostMisses = new WeakSet()
export const confirmedRateMiss = value => confirmedCostMisses.has(value) || isConfirmedRateRead(value)
function newRateReads() {
	return { organizations: new Map(), pending: new Map() }
}
let rateReads = newRateReads()

function shareRateRead(state, kind, input, load) {
	const key = kind + ':' + JSON.stringify(input)
	if (key.length > 8192) return load()
	const current = state.pending.get(key)
	if (current) return current
	if (state.pending.size >= 512) return load()
	const result = Promise.resolve().then(load).finally(() => state.pending.delete(key))
	state.pending.set(key, result)
	return result
}

function readCostOrganization(state, org) {
	const read = () => sapProjectIntegration.getDemandCostOrganization(org)
	if (typeof org !== 'string' || !org.trim() || org.length > 128) return read()
	const cached = state.organizations.get(org)
	if (cached?.until > Date.now()) return cached.value
	state.organizations.delete(org)
	return shareRateRead(state, 'organization', org, async () => {
		const value = await read()
		if (state === rateReads && isConfirmedRateRead(value)) {
			if (state.organizations.size >= 256) state.organizations.delete(state.organizations.keys().next().value)
			state.organizations.set(org, { value, until: Date.now() + 300000 })
		}
		return value
	})
}

export async function getDemandCostRate(payload) {
	const state = rateReads
	if (!payload.includeStandardCost) return loadDemandCostRate(payload, state)
	return shareRateRead(state, 'cost', payload, () => loadDemandCostRate({ ...payload }, state))
}

async function loadDemandCostRate(payload, state) {
	const lookup = await withDemandCostContext(payload)
	// A project lookup needs its receiving company before choosing a rate rule.
	if (lookup.projectId && !String(lookup.companyCode || '').trim()) return null
	if (!payload.includeStandardCost) return sapProjectIntegration.getDemandCostRate(lookup)
	const organization = await readCostOrganization(state, lookup.deliveryServiceOrg)
	// Share identical SAP filters within this lookup only. Preserve rule order and optional standard rate.
	const reads = new Map()
	reads.proof = { complete: isConfirmedRateRead(organization), exhausted: 0 }
	const [primary, standard] = await Promise.allSettled([
		sapProjectIntegration.getDemandCostRate(lookup, organization, false, false, reads),
		sapProjectIntegration.getDemandCostRate(lookup, organization, false, true, reads),
	])
	if (primary.status === 'rejected') throw primary.reason
	const rate = primary.value
	if (standard.status === 'rejected') {
		console.warn('Standard demand cost rate lookup failed', standard.reason?.message)
		return rate
	}
	const result = { ...rate, standardRate: standard.value }
	if (rate === null && standard.value === null && reads.proof.complete && reads.proof.exhausted === 2 &&
		state === rateReads) confirmedCostMisses.add(result)
	return result
}

export async function saveDemandCostRate(payload) {
	return sapProjectIntegration.saveDemandCostRate(await withDemandCostContext(payload))
}

export async function getDemandRevenueRates(payload) {
	if (payload.onlyTable507 !== true) return loadDemandRevenueRates(payload)
	return shareRateRead(rateReads, 'revenue', payload, () => loadDemandRevenueRates(payload))
}

async function loadDemandRevenueRates(payload) {
	const { projectId, rows = [], workPackageStartDate, workPackageEndDate } = payload
	const salesOrganization = String(payload.salesOrganization ?? '').trim()
	const needsDates = !(workPackageStartDate && workPackageEndDate) && rows.some(row => row.workPackage && !(row.workPackageStartDate && row.workPackageEndDate))
	const onlyTable507 = payload.onlyTable507 === true
	if (!projectId || ((salesOrganization || onlyTable507) && !needsDates)) {
		return sapProjectIntegration.getDemandRevenueRates(payload, onlyTable507)
	}
	const workspace = await sapProjectIntegration.getProjectWorkspace(projectId)
	const workPackages = new Map((workspace?.workPackages || []).map(item => [item.WorkPackageID, item]))
	return sapProjectIntegration.getDemandRevenueRates({
		...payload,
		salesOrganization: salesOrganization || valueOf(workspace?.project || {},
			'SalesOrganization', 'YY1_ContractingCompan_Cpr', 'YY1_ContractingCompanyCode_Cpr', 'ContractingCompanyCode', 'CompanyCode'),
		rows: needsDates ? rows.map(row => {
			const workPackage = workPackages.get(row.workPackage)
			return { ...row, workPackageStartDate: row.workPackageStartDate || workPackage?.WPStartDate, workPackageEndDate: row.workPackageEndDate || workPackage?.WPEndDate }
		}) : rows,
	}, onlyTable507)
}

export async function saveDemandRevenueRate(payload) {
	return sapProjectIntegration.saveDemandRevenueRate(payload)
}

export async function getCurrencyExchangeRates(payload) {
	return sapProjectIntegration.getCurrencyExchangeRates(payload)
}

export async function getProjectServicePrices(payload) {
	return sapProjectIntegration.getProjectServicePrices(payload)
}

export async function updateProjectServicePrice(payload) {
	return sapProjectIntegration.updateProjectServicePrice(payload)
}

export async function updateDemand(payload) {
	const original = payload?.original || {}
	const type = payload?.type
	const resourceType = type === 'team' ? '0ACT' : type === 'additional' ? '0ADL' : type === 'expense' ? '0EXP' : ''
	if (!resourceType) throw new Error('Select a valid demand type.')
	const savedKey = original.sapDeleteKeys?.length === 1 ? original.sapDeleteKeys[0] : undefined
	const originalKeys = {
		ProjectID: String(savedKey?.projectId || original.projectId || payload.projectId || '').trim(),
		WorkPackageID: String(savedKey?.workPackageId || original.workPackageId || payload.workPackageId || '').trim(),
		WorkPackageName: String(savedKey?.workPackageName || original.workPackageName || payload.workPackageName || '').trim(),
		ResType: resourceType,
		ResourceId: String(savedKey?.resourceId || original.resourceId || original.roleName || '').trim(),
		Workitem: String(savedKey?.workitem ?? original.workitem ?? '').trim(),
		DelvryServOrg: String(savedKey?.deliveryServiceOrg ?? original.deliveryServiceOrg ?? '').trim(),
	}
	if (!originalKeys.ProjectID || !originalKeys.WorkPackageID || !originalKeys.WorkPackageName || !originalKeys.ResourceId) throw new Error('The original SAP demand keys are incomplete; reload this work package before updating it.')
	const sapPayload = {}
	const fields = payload.fields || {}
	for (const [field, sapField] of Object.entries({ resourceId: 'ResourceId', workitem: 'Workitem', deliveryServiceOrg: 'DelvryServOrg', effort: 'Effort', skills: 'Skills', expenseRevenue: 'ExpenseRevenue', expenseCost: 'ExpenseCost' })) {
		if (!Object.hasOwn(fields, field)) continue
		sapPayload[sapField] = field === 'effort' && type === 'team'
			? normalizeTeamEffortForSap(fields.resourceId ?? originalKeys.ResourceId, fields.effort)
			: String(fields[field] ?? '')
	}
	// SAP validates T002 effort on any team patch, including when a row is
	// changed to T002. Re-send the unchanged value in SAP's whole-number format.
	const targetResourceId = String(fields.resourceId ?? originalKeys.ResourceId).trim().toUpperCase()
	if (type === 'team' && targetResourceId === 'T002' && !Object.hasOwn(fields, 'effort')) {
		sapPayload.Effort = normalizeTeamEffortForSap(targetResourceId, original.effort)
	}
	if (Object.hasOwn(fields, 'billingControlCategory')) {
		const category = String(fields.billingControlCategory || '').trim().toLowerCase()
		sapPayload.BillingControlCategory = category.includes('non') ? 'NON_BILL' : ' '
	}
	if (!Object.keys(sapPayload).length) throw new Error('No SAP-editable demand fields were provided.')
	try {
		await sapProjectIntegration.updateDemand({ original: originalKeys, payload: sapPayload })
	} catch (error) {
		if (error?.details?.status === 400 && /multiple similar items/i.test(error.details.sapResponse || error.message)) {
			error.message = `SAP found multiple matches for demand ${originalKeys.ResourceId} in work package ${originalKeys.WorkPackageID} (delivery organization ${originalKeys.DelvryServOrg || 'blank'}, work item ${originalKeys.Workitem || 'blank'}). SAP could not identify a single row to update.`
		}
		throw error
	}
	return { status: 'success', message: 'Demand updated successfully in SAP.' }
}

export async function deleteDemands({ type, keys }) {
	const resourceType = type === 'team' ? '0ACT' : type === 'additional' ? '0ADL' : type === 'expense' ? '0EXP' : ''
	if (!resourceType) throw new Error('Select a valid demand type.')
	if (!Array.isArray(keys) || keys.length === 0) throw new Error('Select at least one demand row to delete.')
	const normalizedKeys = keys.map(key => ({
		ProjectID: String(key?.projectId || '').trim(),
		WorkPackageID: String(key?.workPackageId || '').trim(),
		WorkPackageName: String(key?.workPackageName || '').trim(),
		ResType: resourceType,
		ResourceId: String(key?.resourceId || '').trim(),
		Workitem: String(key?.workitem || '').trim(),
		DelvryServOrg: String(key?.deliveryServiceOrg || '').trim(),
	}))
	if (normalizedKeys.some(key => !key.ProjectID || !key.WorkPackageID || !key.WorkPackageName || !key.ResourceId)) {
		throw new Error('One or more SAP demand keys are incomplete. Reload the work package and try again.')
	}
	const deletedKeys = []
	const failures = []
	for (const key of normalizedKeys) {
		try {
			await sapProjectIntegration.deleteDemand({ key })
			deletedKeys.push(key)
		} catch (error) {
			failures.push(error)
		}
	}
	if (failures.length) {
		const error = new Error(failures[0]?.message || 'Unable to delete one or more demand rows in SAP.')
		error.deletedKeys = deletedKeys
		throw error
	}
	return { status: 'success', deletedKeys }
}

const BILLING_TYPE_CONFIG = {
	fixed: { salesOrderItemCategory: 'PS01', material: 'P001', hasPlan: true, hasPlanAmount: true },
	timeAndMaterials: { salesOrderItemCategory: 'PS02', material: 'P002', hasPlan: true, hasPlanAmount: false },
	periodic: { salesOrderItemCategory: 'PS06', material: 'P003', hasPlan: true, hasPlanAmount: true },
	usageBased: { salesOrderItemCategory: 'PS07', material: 'P002', hasPlan: true, hasPlanAmount: false },
}

function toSapDateTime(value) {
	const text = String(value || '').trim()
	return text && !text.includes('T') ? `${text}T00:00:00` : text
}

function billingCustomerReferenceFields(customerReference, customerReferenceDate) {
	const header = {}
	if (customerReference !== undefined) {
		if (typeof customerReference !== 'string' || customerReference.length > 35) throw new Error('Customer Reference must be at most 35 characters.')
		header.PurchaseOrderByCustomer = customerReference
	}
	if (customerReferenceDate !== undefined) {
		if (customerReferenceDate !== '' && (!/^\d{4}-\d{2}-\d{2}$/.test(customerReferenceDate) || !Number.isFinite(Date.parse(customerReferenceDate)))) {
			throw new Error('Enter a valid Customer Reference Date.')
		}
		header.CustomerPurchaseOrderDate = customerReferenceDate ? toSapDateTime(customerReferenceDate) : null
	}
	return header
}

export async function createBillingPlan(payload) {
	const config = BILLING_TYPE_CONFIG[payload.billingType]
	if (!config) throw new Error('Select a valid billing type.')
	const workPackageIds = [...new Set([...(Array.isArray(payload.workPackageIds) ? payload.workPackageIds : []), payload.workPackageId]
		.map(value => String(value || '').trim())
		.filter(Boolean))]
	if (!payload.projectId || !workPackageIds.length) throw new Error('A project and at least one work package are required.')

	const item = {
		SalesOrderItemCategory: config.salesOrderItemCategory,
		Material: config.material,
		ExpectedNetAmount: String(payload.expectedNetAmount),
		TransactionCurrency: payload.transactionCurrency || 'INR',
		SalesOrderItem: String(payload.salesOrderItem || '1'),
		UnderlyingPurchaseOrderItem: payload.underlyingPurchaseOrderItem || '',
		SalesOrderItemText: payload.salesOrderItemText || '',
		to_CustProjSlsOrdItemWorkPckg: workPackageIds.map(workPackageId => ({ WorkPackage: workPackageId })),
	}

	const explicitPlanItems = payload.billingPlanItems
	if (explicitPlanItems !== undefined && (!payload.createSalesOrderItem || !Array.isArray(explicitPlanItems)
		|| explicitPlanItems.some(entry => !/^\d{4}-\d{2}-\d{2}$/.test(entry?.billingPlanBillingDate || '')))) {
		throw new Error('Provide a billing due date for every plan item on the new billing item.')
	}
	const buildPlan = (fields) => {
		const billingDate = String(fields.billingPlanBillingDate || new Date().toISOString().slice(0, 10)).slice(0, 10)
		const plan = {
			BillingPlanBillingDate: toProjectDate(billingDate),
			BillingPlanItemDescription: fields.billingPlanItemDescription || '',
			BillingPlanItemUsage: normalizeBillingPlanItemUsage(fields.billingPlanItemUsage),
		}
		if (config.hasPlanAmount || (payload.billingType === 'timeAndMaterials' && plan.BillingPlanItemUsage)) {
			plan.BillingPlanAmount = String(fields.billingPlanAmount ?? '0')
			plan.TransactionCurrency = payload.transactionCurrency || 'INR'
		}
		if (payload.billingType === 'periodic') {
			const serviceStartDate = toProjectDate(fields.billingPlanServiceStartDate || `${billingDate.slice(0, 7)}-01`)
			const serviceEndDate = toProjectDate(fields.billingPlanServiceEndDate || billingDate)
			plan.BillingPlanServiceStartDate = serviceStartDate
			plan.BillingPlanServiceEndDate = serviceEndDate
			if (!config.hasPlanAmount) {
				plan.TransactionCurrency = payload.transactionCurrency || 'INR'
			}
		}
		return plan
	}
	if (config.hasPlan) {
		const plans = (explicitPlanItems ?? [payload]).map(buildPlan)
		if (plans.length) item.to_CustProjSOIBillgPlnItm = plans
	}

	if (payload.salesOrderId && payload.createSalesOrderItem) {
		await sapProjectIntegration.createCustomerProjectSalesOrderItem({
			projectId: payload.projectId,
			salesOrderId: payload.salesOrderId,
			item,
		})
		return { status: 'success', message: 'Billing item added to the existing sales order.' }
	}
	if (payload.salesOrderId && config.hasPlan) {
		await sapProjectIntegration.createCustomerProjectBillingPlanItem({
			projectId: payload.projectId,
			salesOrderId: payload.salesOrderId,
			salesOrderItem: payload.salesOrderItem,
			plan: item.to_CustProjSOIBillgPlnItm[0],
		})
		return { status: 'success', message: 'Billing plan item added to the existing sales order item.' }
	}

	const paymentMethod = String(payload.paymentMethod ?? '').trim()
	await sapProjectIntegration.createCustomerProjectSalesOrder({
		CustomerProject: payload.projectId,
		CustomerPurchaseOrderDate: toSapDateTime(payload.customerPurchaseOrderDate),
		...billingCustomerReferenceFields(payload.customerReference, payload.customerReferenceDate),
		...(paymentMethod ? { PaymentMethod: paymentMethod } : {}),
		to_CustProjSlsOrdItem: [item],
	})
	return { status: 'success', message: 'Billing plan created successfully.' }
}

const BILLING_BATCH_CHUNK_SIZE = 20

export async function createBillingItemsBatch(payload) {
	const projectId = String(payload?.projectId || '').trim()
	if (!projectId) throw new Error('Project ID is required.')
	const rawItems = Array.isArray(payload?.items) ? payload.items : []
	if (!rawItems.length) throw new Error('At least one billing item is required.')

	const summary = await sapProjectIntegration.getProjectSalesOrderSummary(projectId)
	let salesOrderId = summary.salesOrderId || ''
	const usedItemNumbers = new Set(summary.existingItemNumbers)
	let nextFreeNumber = Math.max(0, ...summary.existingItemNumbers) + 1

	const transactionCurrency = String(payload?.transactionCurrency || 'INR').trim() || 'INR'
	const customerPurchaseOrderDate = String(payload?.customerPurchaseOrderDate || new Date().toISOString().slice(0, 10)).trim()
	const headerChanges = billingCustomerReferenceFields(payload?.customerReference, payload?.customerReferenceDate)

	const results = rawItems.map(() => ({ status: 'failed', reason: 'Not processed.', salesOrderItem: '', rawStatus: 0 }))
	const prepared = []

	const seenWorkPackagesInBatch = new Set()
	const assignedWorkPackagesInSap = new Set((summary.assignedWorkPackageIds || []).map(wpId => String(wpId || '').trim().toUpperCase()).filter(Boolean))

	for (let index = 0; index < rawItems.length; index += 1) {
		const entry = rawItems[index] || {}
		const config = BILLING_TYPE_CONFIG[entry.billingType]
		if (!config) {
			results[index] = { status: 'failed', reason: 'Select a valid contract type.', salesOrderItem: '', rawStatus: 400 }
			continue
		}
		const workPackageIds = [...new Set([...(Array.isArray(entry.workPackageIds) ? entry.workPackageIds : []), entry.workPackageId]
			.map(value => String(value || '').trim())
			.filter(Boolean))]
		if (!workPackageIds.length) {
			results[index] = { status: 'failed', reason: 'At least one work package is required.', salesOrderItem: '', rawStatus: 400 }
			continue
		}
		const foreignWp = workPackageIds.find(wpId => !wpId.toUpperCase().startsWith(`${projectId.toUpperCase()}.`))
		if (foreignWp) {
			results[index] = { status: 'failed', reason: `Work Package ${foreignWp} does not belong to project ${projectId}.`, salesOrderItem: '', rawStatus: 400 }
			continue
		}
		const alreadyAssignedWp = workPackageIds.find(wpId => assignedWorkPackagesInSap.has(wpId.toUpperCase()))
		if (alreadyAssignedWp) {
			results[index] = { status: 'failed', reason: `Work Package ${alreadyAssignedWp} is already assigned to an existing billing item in SAP.`, salesOrderItem: '', rawStatus: 400 }
			continue
		}
		const duplicateWp = workPackageIds.find(wpId => seenWorkPackagesInBatch.has(wpId.toUpperCase()))
		if (duplicateWp) {
			results[index] = { status: 'failed', reason: `Work Package ${duplicateWp} is duplicated across multiple billing items in this upload.`, salesOrderItem: '', rawStatus: 400 }
			continue
		}
		workPackageIds.forEach(wpId => seenWorkPackagesInBatch.add(wpId.toUpperCase()))
		const rawAmount = String(entry.expectedNetAmount ?? '0').replace(/,/g, '').trim()
		const parsedAmount = Number(rawAmount)
		if (!/^\d{1,13}(?:\.\d{1,2})?$/.test(rawAmount) || !Number.isFinite(parsedAmount) || parsedAmount < 0) {
			results[index] = { status: 'failed', reason: 'Planned Revenue / Amount to Be Billed must be 0 or greater (max 2 decimal places).', salesOrderItem: '', rawStatus: 400 }
			continue
		}
		const requestedNum = Number(String(entry.salesOrderItem || '').trim())
		let assignedNum = Number.isInteger(requestedNum) && requestedNum > 0 && !usedItemNumbers.has(requestedNum)
			? requestedNum
			: nextFreeNumber
		while (usedItemNumbers.has(assignedNum)) assignedNum += 1
		usedItemNumbers.add(assignedNum)
		nextFreeNumber = Math.max(nextFreeNumber, assignedNum + 1)

		const sapItem = {
			SalesOrderItem: String(assignedNum),
			SalesOrderItemCategory: config.salesOrderItemCategory,
			Material: config.material,
			ExpectedNetAmount: rawAmount,
			TransactionCurrency: String(entry.transactionCurrency || transactionCurrency).trim() || 'INR',
			UnderlyingPurchaseOrderItem: String(entry.underlyingPurchaseOrderItem || '').trim(),
			SalesOrderItemText: String(entry.salesOrderItemText || '').trim(),
			to_CustProjSlsOrdItemWorkPckg: workPackageIds.map(workPackageId => ({ WorkPackage: workPackageId })),
		}
		prepared.push({ index, sapItem })
	}

	let cursor = 0
	let salesOrderCreated = false

	// If no Sales Order exists yet, create the Sales Order + first valid Billing Item via POST A_CustProjSlsOrd.
	while (!salesOrderId && cursor < prepared.length) {
		const current = prepared[cursor]
		cursor += 1
		try {
			await sapProjectIntegration.createCustomerProjectSalesOrder({
				CustomerProject: projectId,
				CustomerPurchaseOrderDate: toSapDateTime(customerPurchaseOrderDate),
				...headerChanges,
				to_CustProjSlsOrdItem: [current.sapItem],
			})
			results[current.index] = { status: 'success', reason: '', salesOrderItem: current.sapItem.SalesOrderItem, rawStatus: 201 }
			salesOrderCreated = true
			const refreshed = await sapProjectIntegration.getProjectSalesOrderSummary(projectId).catch(() => ({ salesOrderId: '' }))
			salesOrderId = refreshed.salesOrderId || ''
			if (!salesOrderId) {
				for (const pendingEntry of prepared.slice(cursor)) {
					results[pendingEntry.index] = {
						status: 'notAttempted',
						reason: 'The new sales order could not be read back from SAP yet. Verify in SAP and retry remaining items.',
						salesOrderItem: pendingEntry.sapItem.SalesOrderItem,
						rawStatus: 0,
					}
				}
				break
			}
		} catch (error) {
			const statusCode = error?.details?.status || 0
			const isUncertain = error?.code === 'sap-timeout' || !statusCode || statusCode >= 500
			results[current.index] = {
				status: isUncertain ? 'unknown' : 'failed',
				reason: error?.message || 'SAP rejected the initial billing item.',
				salesOrderItem: current.sapItem.SalesOrderItem,
				rawStatus: statusCode || 502,
			}
			if (isUncertain) {
				for (const pendingEntry of prepared.slice(cursor)) {
					results[pendingEntry.index] = {
						status: 'notAttempted',
						reason: 'Not attempted because the initial sales order creation could not be confirmed. Verify in SAP before retrying.',
						salesOrderItem: pendingEntry.sapItem.SalesOrderItem,
						rawStatus: 0,
					}
				}
				break
			}
		}
	}

	// Remaining items go directly to POST A_CustProjSlsOrdItem (single call if 1 item, $batch with separate changesets if 2+).
	const remaining = prepared.slice(cursor)
	if (salesOrderId && remaining.length === 1) {
		const single = remaining[0]
		try {
			await sapProjectIntegration.createCustomerProjectSalesOrderItem({
				projectId,
				salesOrderId,
				item: single.sapItem,
			})
			results[single.index] = { status: 'success', reason: '', salesOrderItem: single.sapItem.SalesOrderItem, rawStatus: 201 }
		} catch (error) {
			results[single.index] = {
				status: 'failed',
				reason: error?.message || 'SAP rejected the billing item.',
				salesOrderItem: single.sapItem.SalesOrderItem,
				rawStatus: error?.details?.status || 502,
			}
		}
	} else if (salesOrderId && remaining.length > 1) {
		for (let offset = 0; offset < remaining.length; offset += BILLING_BATCH_CHUNK_SIZE) {
			const chunk = remaining.slice(offset, offset + BILLING_BATCH_CHUNK_SIZE)
			const batchPayloads = chunk.map(entry => ({
				CustomerProject: projectId,
				...entry.sapItem,
			}))
			let hasUnknownOutcome = false
			try {
				const chunkResults = await sapProjectIntegration.createBillingItemsBatch(batchPayloads)
				chunk.forEach((entry, idx) => {
					const outcome = chunkResults[idx] || { status: 'unknown', reason: 'SAP did not confirm this item.', rawStatus: 0 }
					if (outcome.status === 'unknown') hasUnknownOutcome = true
					results[entry.index] = {
						status: outcome.status,
						reason: outcome.reason || '',
						salesOrderItem: entry.sapItem.SalesOrderItem,
						rawStatus: outcome.rawStatus || 0,
					}
				})
			} catch (chunkError) {
				hasUnknownOutcome = true
				const message = chunkError?.message || 'SAP batch timed out or could not be confirmed. Verify in SAP before retrying.'
				chunk.forEach(entry => {
					results[entry.index] = {
						status: 'unknown',
						reason: message,
						salesOrderItem: entry.sapItem.SalesOrderItem,
						rawStatus: chunkError?.details?.status || 0,
					}
				})
			}
			if (hasUnknownOutcome) {
				for (const pendingEntry of remaining.slice(offset + BILLING_BATCH_CHUNK_SIZE)) {
					results[pendingEntry.index] = {
						status: 'notAttempted',
						reason: 'Not attempted because the previous SAP batch timed out or could not be verified. Verify in SAP before retrying.',
						salesOrderItem: pendingEntry.sapItem.SalesOrderItem,
						rawStatus: 0,
					}
				}
				break
			}
		}
	}

	return { results, salesOrderCreated }
}

const BILLING_DUE_DATES_BATCH_CHUNK_SIZE = 20

export async function createBillingPlanItemsBatch(payload) {
	const projectId = String(payload?.projectId || '').trim()
	if (!projectId) throw new Error('Project ID is required.')
	const rawItems = Array.isArray(payload?.items) ? payload.items : []
	if (!rawItems.length) throw new Error('At least one billing due date is required.')

	const summary = await sapProjectIntegration.getProjectSalesOrderSummary(projectId)
	if (!summary.salesOrderId) {
		throw new Error('No SAP sales order was found for this project. Create billing items first.')
	}
	const existingItemNumbers = new Set((summary.existingItemNumbers || []).map(num => String(num)))

	const defaultCurrency = String(payload?.transactionCurrency || 'INR').trim() || 'INR'
	const results = rawItems.map(() => ({ status: 'failed', reason: 'Not processed.', salesOrderItem: '', billingPlanItem: '', rawStatus: 0 }))
	const prepared = []
	const seenItemDates = new Set()

	for (let index = 0; index < rawItems.length; index += 1) {
		const entry = rawItems[index] || {}
		const salesOrderItem = String(entry.salesOrderItem || '').trim()
		const config = BILLING_TYPE_CONFIG[entry.billingType]
		if (!salesOrderItem) {
			results[index] = { status: 'failed', reason: 'Billing item number is required.', salesOrderItem: '', billingPlanItem: '', rawStatus: 400 }
			continue
		}
		if (existingItemNumbers.size > 0 && !existingItemNumbers.has(String(Number(salesOrderItem) || salesOrderItem))) {
			results[index] = { status: 'failed', reason: `Billing item #${salesOrderItem} does not exist in SAP for project ${projectId}.`, salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		if (!config) {
			results[index] = { status: 'failed', reason: 'Select a valid billing contract type.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		const billingDate = String(entry.billingPlanBillingDate || '').trim().slice(0, 10)
		if (!/^\d{4}-\d{2}-\d{2}$/.test(billingDate)) {
			results[index] = { status: 'failed', reason: 'Valid Billing Due Date (YYYY-MM-DD) is required.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		const itemDateKey = `${String(Number(salesOrderItem) || salesOrderItem)}|${billingDate}`
		if (seenItemDates.has(itemDateKey)) {
			results[index] = { status: 'failed', reason: `Duplicate billing due date (${billingDate}) for Billing Item #${salesOrderItem}.`, salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		seenItemDates.add(itemDateKey)
		let normalizedUsage = ''
		try {
			normalizedUsage = normalizeBillingPlanItemUsage(entry.billingPlanItemUsage)
		} catch (usageError) {
			results[index] = { status: 'failed', reason: usageError?.message || 'Invalid Item Usage.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}

		// Enforce strict per-contract-type Item Usage rules
		if (entry.billingType === 'usageBased' && (normalizedUsage !== '' || String(entry.billingPlanItemUsage || '').trim() !== '')) {
			results[index] = { status: 'failed', reason: 'Item Usage must be blank for Usage Based billing.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		if (entry.billingType === 'timeAndMaterials' && !['', '1', '4'].includes(normalizedUsage)) {
			results[index] = { status: 'failed', reason: 'Item Usage for Time and Expenses must be blank, Payment on Account, or Down Payment Request.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		if (entry.billingType === 'periodic' && !['', '3'].includes(normalizedUsage)) {
			results[index] = { status: 'failed', reason: 'Item Usage for Periodic Service must be blank (Periodic Service) or Usage-Based Billing.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		if (entry.billingType === 'fixed' && !['', '4'].includes(normalizedUsage)) {
			results[index] = { status: 'failed', reason: 'Item Usage for Fixed Price must be blank (Fixed Price) or Down Payment Request.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}

		const rawDescription = String(entry.billingPlanItemDescription || '').trim()
		if ((entry.billingType === 'usageBased' || entry.billingType === 'timeAndMaterials') && rawDescription) {
			results[index] = { status: 'failed', reason: 'Note is allowed only for Fixed Price and Periodic Service.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}
		if (rawDescription.length > 40) {
			results[index] = { status: 'failed', reason: `Note exceeds SAP 40-character limit (${rawDescription.length} characters).`, salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}

		const plan = {
			CustomerProject: projectId,
			SalesOrderItem: salesOrderItem,
			BillingPlanBillingDate: toSapDateTime(billingDate),
			BillingPlanItemDescription: entry.billingType === 'usageBased' || entry.billingType === 'timeAndMaterials'
				? ''
				: rawDescription,
			BillingPlanItemUsage: entry.billingType === 'usageBased' ? '' : normalizedUsage,
		}

		const currency = String(entry.transactionCurrency || defaultCurrency).trim() || 'INR'
		const needsAmount = config.hasPlanAmount || (entry.billingType === 'timeAndMaterials' && Boolean(normalizedUsage))
		const rawAmount = String(entry.billingPlanAmount ?? '').replace(/,/g, '').trim()
		if (needsAmount) {
			if (!/^\d{1,13}(?:\.\d{1,2})?$/.test(rawAmount) || Number(rawAmount) <= 0) {
				results[index] = { status: 'failed', reason: 'Amount must be a positive number greater than 0 (max 2 decimal places).', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
				continue
			}
			plan.BillingPlanAmount = rawAmount
			plan.TransactionCurrency = currency
		} else if (rawAmount !== '') {
			results[index] = { status: 'failed', reason: 'Amount must be blank for Usage Based or standard Time and Expenses.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}

		const rawServiceStart = String(entry.billingPlanServiceStartDate || '').trim()
		const rawServiceEnd = String(entry.billingPlanServiceEndDate || '').trim()
		if (entry.billingType === 'periodic') {
			const serviceStart = rawServiceStart.slice(0, 10)
			const serviceEnd = rawServiceEnd.slice(0, 10)
			if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceStart) || !/^\d{4}-\d{2}-\d{2}$/.test(serviceEnd)) {
				results[index] = { status: 'failed', reason: 'Service Start and Service End dates are required for Periodic Service.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
				continue
			}
			if (serviceEnd < serviceStart) {
				results[index] = { status: 'failed', reason: 'Service End date cannot be before Service Start date.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
				continue
			}
			plan.BillingPlanServiceStartDate = toSapDateTime(serviceStart)
			plan.BillingPlanServiceEndDate = toSapDateTime(serviceEnd)
		} else if (rawServiceStart || rawServiceEnd) {
			results[index] = { status: 'failed', reason: 'Service Start and Service End dates apply only to Periodic Service.', salesOrderItem, billingPlanItem: '', rawStatus: 400 }
			continue
		}

		prepared.push({ index, salesOrderItem, plan })
	}

	for (let offset = 0; offset < prepared.length; offset += BILLING_DUE_DATES_BATCH_CHUNK_SIZE) {
		const chunk = prepared.slice(offset, offset + BILLING_DUE_DATES_BATCH_CHUNK_SIZE)
		let hasUnknownOutcome = false
		try {
			const chunkResults = await sapProjectIntegration.createBillingPlanItemsBatch(chunk.map(entry => entry.plan))
			chunk.forEach((entry, idx) => {
				const outcome = chunkResults[idx] || { status: 'unknown', reason: 'SAP did not confirm this billing due date.', billingPlanItem: '', rawStatus: 0 }
				if (outcome.status === 'unknown') hasUnknownOutcome = true
				results[entry.index] = {
					status: outcome.status,
					reason: outcome.reason || '',
					salesOrderItem: entry.salesOrderItem,
					billingPlanItem: outcome.billingPlanItem || '',
					rawStatus: outcome.rawStatus || 0,
				}
			})
		} catch (chunkError) {
			hasUnknownOutcome = true
			const message = chunkError?.message || 'SAP batch timed out or could not be confirmed. Verify in SAP before retrying.'
			chunk.forEach(entry => {
				results[entry.index] = {
					status: 'unknown',
					reason: message,
					salesOrderItem: entry.salesOrderItem,
					billingPlanItem: '',
					rawStatus: chunkError?.details?.status || 0,
				}
			})
		}
		if (hasUnknownOutcome) {
			for (const pendingEntry of prepared.slice(offset + BILLING_DUE_DATES_BATCH_CHUNK_SIZE)) {
				results[pendingEntry.index] = {
					status: 'notAttempted',
					reason: 'Not attempted because the previous SAP batch timed out or could not be verified. Verify in SAP before retrying.',
					salesOrderItem: pendingEntry.salesOrderItem,
					billingPlanItem: '',
					rawStatus: 0,
				}
			}
			break
		}
	}

	return { results }
}

export async function updateBillingPlanItem(payload) {
	const projectId = String(payload.projectId || '').trim()
	const salesOrderItem = String(payload.salesOrderItem || '').trim()
	const billingPlanItem = String(payload.billingPlanItem || getBillingPlanItemKey(payload.sapPlanUri) || '').trim()
	const billingDate = String(payload.billingPlanBillingDate || '').trim()
	if (!projectId) throw new Error('Project is required to update a billing plan item.')
	if (!salesOrderItem) throw new Error('Sales order item is required to update a billing plan item.')
	if (!billingPlanItem) throw new Error('Billing plan item key is missing from SAP billing details.')
	if (!billingDate) throw new Error('Billing due date is required.')
	const plan = {
		BillingPlanBillingDate: toSapDateTime(billingDate),
	}
	if (payload.billingPlanAmount !== undefined) {
		plan.BillingPlanAmount = String(payload.billingPlanAmount ?? '0')
		plan.TransactionCurrency = String(payload.transactionCurrency || 'INR')
	}
	if (payload.billingPlanItemDescription !== undefined) {
		plan.BillingPlanItemDescription = String(payload.billingPlanItemDescription || '')
	}
	if (payload.billingPlanItemUsage !== undefined) {
		plan.BillingPlanItemUsage = normalizeBillingPlanItemUsage(payload.billingPlanItemUsage)
	}
	const serviceStartDate = String(payload.billingPlanServiceStartDate || '').trim()
	const serviceEndDate = String(payload.billingPlanServiceEndDate || '').trim()
	if (serviceStartDate) plan.BillingPlanServiceStartDate = toSapDateTime(serviceStartDate)
	if (serviceEndDate) plan.BillingPlanServiceEndDate = toSapDateTime(serviceEndDate)
	await sapProjectIntegration.updateCustomerProjectBillingPlanItem({ projectId, salesOrderItem, billingPlanItem, plan })
	return { status: 'success', message: 'Billing due date updated successfully.' }
}

export async function deleteBillingPlanItem(payload) {
	const projectId = String(payload.projectId || '').trim()
	const salesOrderItem = String(payload.salesOrderItem || '').trim()
	const billingPlanItem = String(payload.billingPlanItem || getBillingPlanItemKey(payload.sapPlanUri) || '').trim()
	if (!projectId || !salesOrderItem || !billingPlanItem) {
		throw new Error('Project, sales order item, and billing plan item are required to delete a billing due date.')
	}
	return sapProjectIntegration.deleteCustomerProjectBillingPlanItem({ projectId, salesOrderItem, billingPlanItem })
}

export async function deleteProjectBillingItem(projectId, salesOrderItem) {
	const safeProjectId = String(projectId || '').trim()
	const safeSalesOrderItem = String(salesOrderItem || '').trim()
	if (!safeProjectId || !safeSalesOrderItem) throw new Error('Project and billing item are required.')
	return sapProjectIntegration.deleteProjectBillingItem({ projectId: safeProjectId, salesOrderItem: safeSalesOrderItem })
}

export async function saveProjectBilling({ projectId, customerReference, customerReferenceDate, items = [] }) {
	const text = value => typeof value === 'string' ? value.trim() : ''
	const validKey = (value, maxLength) => value.length > 0 && value.length <= maxLength && !/[\x00-\x20/\\]/.test(value)
	projectId = text(projectId)
	if (!validKey(projectId, 40) || !Array.isArray(items)) throw new Error('A valid project and billing changes are required.')
	const header = billingCustomerReferenceFields(customerReference, customerReferenceDate)
	const seen = new Set()
	const changes = items.map(change => {
		const salesOrderItem = text(change?.salesOrderItem)
		if (!/^\d{1,6}$/.test(salesOrderItem) || seen.has(salesOrderItem)) throw new Error('Provide each billing item once with a valid item number.')
		seen.add(salesOrderItem)
		const fields = {}
		if (change.amountToBill !== undefined) {
			const amount = text(change.amountToBill)
			if (!/^\d{1,13}(?:\.\d{1,3})?$/.test(amount)) throw new Error('Enter a valid non-negative Amount to Be Billed.')
			fields.ExpectedNetAmount = amount
		}
		if (change.billingType !== undefined) {
			if (!Object.hasOwn(BILLING_TYPE_CONFIG, change.billingType)) throw new Error('Select a valid contract type.')
			fields.SalesOrderItemCategory = BILLING_TYPE_CONFIG[change.billingType].salesOrderItemCategory
		}
		let workPackageIds
		if (change.workPackageIds !== undefined) {
			if (!Array.isArray(change.workPackageIds) || change.workPackageIds.some(id => !validKey(text(id), 50))) {
				throw new Error('Provide valid work package IDs for each billing item.')
			}
			workPackageIds = [...new Set(change.workPackageIds.map(text))]
		}
		const billingInstructions = change.billingInstructions
		if (billingInstructions !== undefined && typeof billingInstructions !== 'string') throw new Error('Billing Instructions must be text.')
		return { salesOrderItem, workPackageIds, billingInstructions, fields }
	})
	return sapProjectIntegration.saveProjectBillingChanges({ projectId, header, items: changes })
}

const pendingProjectBillingReads = new Map()

export function getProjectBilling(projectId) {
	if (!projectId) throw new Error('Project ID is required.')
	const normalizedProjectId = String(projectId).trim()
	const key = normalizedProjectId.toUpperCase()
	const existing = pendingProjectBillingReads.get(key)
	if (existing) return existing
	const pending = loadProjectBilling(normalizedProjectId).finally(() => {
		if (pendingProjectBillingReads.get(key) === pending) pendingProjectBillingReads.delete(key)
	})
	pendingProjectBillingReads.set(key, pending)
	return pending
}

async function loadProjectBilling(projectId) {
	const [orders, profitCenters, instructionTexts] = await Promise.all([
		sapProjectIntegration.getProjectBillingSalesOrders(projectId),
		sapProjectIntegration.getProfitCenters().catch(() => []),
		sapProjectIntegration.getProjectBillingInstructions(projectId).catch(() => null),
	])
	const profitCenterNames = new Map(profitCenters.map(item => [String(item.code || '').trim(), String(item.name || '').trim()]))
	const typeNames = { PS01: 'Fixed Price', PS02: 'Time and Expenses (T&M)', PS06: 'Periodic Service', PS07: 'Usage Based' }
	const processStatusNames = { A: 'Open', B: 'In Progress', C: 'Completed' }
	const contracts = orders.flatMap(order => (order.__items || []).map((item, index) => {
		const workPackages = item.__workPackages || []
		const dueDates = item.__billingPlanItems || []
		const currency = item.TransactionCurrency || order.TransactionCurrency || 'INR'
		const profitCenterCode = String(item.ProfitCenter || order.ProfitCenter || '')
		const profitCenterName = String(item.ProfitCenterName || profitCenterNames.get(profitCenterCode.trim()) || '')
		return {
			id: String(item.SalesOrderItem || index + 1),
			salesOrderId: String(order.SalesOrder || ''),
			editable: ['PS02', 'PS07'].includes(String(item.SalesOrderItemCategory || '')),
			contractType: typeNames[item.SalesOrderItemCategory] || item.SalesOrderItemCategory || 'Billing Contract',
			product: item.Product || item.Material || item.ProductID || '',
			billingInstructions: instructionTexts === null ? undefined : String(findBillingInstructionsText(instructionTexts, item.SalesOrderItem)?.LongText ?? ''),
			description: item.SalesOrderItemText || item.ProductDescription || item.Description || '',
			workPackages: workPackages.map(workPackage => ({
				id: String(workPackage.WorkPackage || workPackage.WorkPackageID || '').trim(),
				name: workPackage.WorkPackageName || '',
			})).filter(workPackage => workPackage.id),
			profitCenter: profitCenterName && profitCenterCode ? `${profitCenterName} (${profitCenterCode})` : profitCenterName || profitCenterCode,
			plannedRevenue: String(item.ExpectedNetAmount || item.NetAmount || ''),
			amountToBill: String(item.AmountToBill || item.ExpectedNetAmount || item.NetAmount || ''),
			ssp: String(item.SSP || item.StandaloneSellingPrice || item.ServicePriceList || item.ServicePriceListName || ''),
			amountCap: String(item.AmountCap || item.SalesOrderItemAmountCap || item.AmountLimit || ''),
			capNotificationThreshold: String(item.CapNotificationThreshold || item.CapNotificationThresholdPercent || item.CapNotificationThresholdPercentage || ''),
			wbsElement: String(item.WBSElementExternalID || item.WBSElement || item.WbsElement || item.WorkBreakdownStructureElement || ''),
			customerMaterial: String(item.CustomerMaterial || item.MaterialByCustomer || ''),
			customerReference: String(item.PurchaseOrderByCustomer || item.CustomerReference || item.CustomerPurchaseOrder || order.PurchaseOrderByCustomer || order.CustomerPurchaseOrder || order.CustomerReference || ''),
			currency,
			status: processStatusNames[String(item.SDProcessStatus || '').trim().toUpperCase()] || item.RejectionReasonName || item.RejectionReasonDescription || item.SalesDocumentRjcnReasonName || item.SalesDocumentRjcnReason || item.ProcessingStatusName || item.ProcessingStatus || 'Open',
			dueDates: dueDates.map(plan => ({
				date: formatSapDate(plan.BillingPlanBillingDate),
				itemUsage: normalizeBillingPlanItemUsage(plan.BillingPlanItemUsage),
				note: plan.BillingPlanItemDescription || '',
				processingStatus: ({ A: 'Open', E: 'Billing requested', C: 'Invoiced' })[String(plan.BillingPlanRelatedBillgStatus || '').trim().toUpperCase()] || plan.ProcessingStatusName || plan.ProcessingStatus || 'Open',
				amount: String(plan.BillingPlanAmount || ''),
				currency: plan.TransactionCurrency || currency,
				serviceStart: formatSapDate(plan.BillingPlanServiceStartDate),
				serviceEnd: formatSapDate(plan.BillingPlanServiceEndDate),
				billingPlanItem: String(plan.BillingPlanItem || plan.BillingPlanItemID || getBillingPlanItemKey(plan.__metadata?.uri)),
				sapPlanUri: plan.__metadata?.uri || '',
			})),
		}
	})).sort((left, right) => String(left.wbsElement || left.id).localeCompare(String(right.wbsElement || right.id), undefined, { numeric: true, sensitivity: 'base' }))
	return {
		customerReference: orders[0]?.PurchaseOrderByCustomer || orders[0]?.CustomerPurchaseOrder || orders[0]?.CustomerReference || '',
		customerReferenceDate: formatSapDate(orders[0]?.CustomerPurchaseOrderDate),
		salesOrder: orders[0]?.SalesOrder || '',
		amountToBill: contracts.reduce((total, contract) => total + (Number(contract.amountToBill) || 0), 0),
		currency: contracts.find(contract => contract.currency)?.currency || 'INR',
		contracts,
	}
}

function resolvePersonName(workforce, value) {
	const raw = String(value || '').trim()
	if (!raw) return ''
	const match = workforce.find(person =>
		String(person.person || '').trim() === raw ||
		String(person.personExternalId || '').trim() === raw ||
		String(person.defaultEmailAddress || '').trim() === raw ||
		String(person.personFullName || '').trim() === raw,
	)
	return match?.personFullName || raw
}

function resolveOrgName(orgOptions, value) {
	const raw = String(value || '').trim()
	if (!raw) return ''
	const match = orgOptions.find(option =>
		String(option.code || '').trim() === raw ||
		String(option.name || '').trim() === raw,
	)
	return match?.name || raw
}

// Concurrent requests can receive the same SAP array. Index that snapshot once.
// Keep the complete dropdown catalog. Write/validation paths still read SAP directly.
let catalogSnapshot, catalogRead
// Only confirmed assignment changes, including partial batch success, change this catalog.
export const catalogWriter = new AsyncLocalStorage()
export let catalogGeneration = 0
export function invalidateWorkItems() {
	catalogGeneration++
	catalogSnapshot = catalogRead = undefined
	detachWorkItemRead()
}
function workItemsChanged() {
	invalidateWorkItems()
	const response = catalogWriter.getStore()
	if (response && !response.headersSent) response.setHeader('x-work-items-changed', '1')
}
export function readWorkItemCatalog() {
	if (catalogSnapshot?.expires > Date.now()) return Promise.resolve(catalogSnapshot.index)
	if (catalogRead) return catalogRead
	catalogSnapshot = undefined
	const job = sapProjectIntegration.getWorkPackageWorkItems().then(rows => {
		const index = indexWorkItems(rows)
		if (catalogRead === job && rows.length && Buffer.byteLength(JSON.stringify([[...index.assigned], index.availableWorkItems])) <= 4 * 1024 * 1024) {
			catalogSnapshot = { index, expires: Date.now() + 300000 }
		}
		return index
	}).finally(() => { if (catalogRead === job) catalogRead = undefined })
	catalogRead = job
	return job
}

const workItemIndexes = new WeakMap()
export function indexWorkItems(workItemRecords) {
	const indexed = workItemIndexes.get(workItemRecords)
	if (indexed) return indexed
	const allWorkItems = workItemRecords
		.map(item => {
			const workItemGroupField = Object.entries(item).find(([key, value]) =>
				value != null && (/^workitemgroup/i.test(key.replace(/[^a-z]/gi, '')) || /^workitemgrp(name|text)?$/i.test(key.replace(/[^a-z]/gi, '')) || /^groupname$/i.test(key.replace(/[^a-z]/gi, ''))))
			const workItemGroupValue = item.Workitemgroup || item.WorkItemGroup || item.WorkItemGroupName || item.WorkitemGroupName || item.WorkItemGroupText || item.WorkitemGroupText || item.WorkItemGrp || item.WorkitemGrp || item.WorkItemCategory || item.WorkitemCategory || item.GroupName || workItemGroupField?.[1] || ''
			return ({
			projectId: item.ProjectID || '',
			workPackageId: item.WorkPackageID || '',
			workPackageName: item.WorkPackageName || '',
			workItem: item.Workitem || item.WorkItem || '',
			workItemName: item.Workitemname || item.WorkItemName || '',
			workItemGroup: typeof workItemGroupValue === 'string' ? workItemGroupValue : String(workItemGroupValue?.Name || workItemGroupValue?.name || workItemGroupValue?.Value || ''),
		})})
	const availableWorkItems = [...new Map(allWorkItems.filter(item => item.workItem).map(item => [item.workItem, item])).values()]
	const assigned = new Map()
	for (const item of allWorkItems) {
		const key = JSON.stringify([String(item.projectId).trim(), String(item.workPackageId).trim()])
		if (!assigned.has(key)) assigned.set(key, [])
		assigned.get(key).push(item)
	}
	const result = { assigned, availableWorkItems }
	workItemIndexes.set(workItemRecords, result)
	return result
}

export async function getWorkPackageDemandDetails({ projectId, workPackageId, workPackageName, workPackageType }, sharedCatalog, grouped) {
	const isServiceWorkPackage = ['U', 'SERVICE'].includes(String(workPackageType || '').trim().toUpperCase())
	let partial = false
	const fallback = value => () => { partial = true; return value }
	const [resourceDemands, staffingRecords, orgNames, workforceResponse, serviceRecords, catalog] = await Promise.all([
		grouped?.demands?.get(workPackageId) ?? sapProjectIntegration.getWorkPackageResourceDemands({ workPackageId }),
		grouped?.staffing?.get(workPackageId) ?? sapProjectIntegration.getWorkPackageStaffingData({ workPackageId }).catch(error => {
			console.warn(`[SAP] Unable to load staffing data for work package ${workPackageId}: ${error?.message || error}`)
			partial = true
			return []
		}),
		getDemandOrganizations().catch(fallback([])),
		getWorkforceDirectory().catch(fallback({ workforce: [] })),
		isServiceWorkPackage
			? grouped?.service?.get(workPackageId) ?? sapProjectIntegration.getWorkPackageServices({ workPackageId })
			: Promise.resolve([]),
		sharedCatalog ?? readWorkItemCatalog().catch(error => {
			console.warn(`[SAP] Unable to load work items for work package ${workPackageId}: ${error?.message || error}`)
			partial = true
			return indexWorkItems([])
		}),
	])
	const workforce = workforceResponse?.workforce || []
	const serviceRecord = serviceRecords.find(item => String(item.WorkPackage || '') === String(workPackageId))
	const { assigned, availableWorkItems } = catalog
	const workItems = assigned.get(JSON.stringify([String(projectId).trim(), String(workPackageId).trim()])) || []
	const staffingByDemand = new Map()
	for (const record of staffingRecords) {
		const key = JSON.stringify([
			String(record.WorkPackageID || ''),
			String(record.ResType || ''),
			String(record.ResourceId || ''),
			String(record.StaffedEmpDelvryServOrg || ''),
		])
		const employeeId = String(record.StaffedEmployee || '').trim()
		const employeeName = String(record.StaffedEmployeeName || employeeId).trim()
		if (!employeeName) continue
		const employees = staffingByDemand.get(key) || new Map()
		const employeeKey = employeeId || employeeName
		const employee = employees.get(employeeKey) || {
			id: employeeId,
			name: employeeName,
			effort: 0,
			allocation: '',
			billing: record.BillingControlCategory || '',
		}
		employee.effort += Number(record.StaffedEffort) || 0
		employees.set(employeeKey, employee)
		staffingByDemand.set(key, employees)
	}

	const result = {
		workItems,
		availableWorkItems,
		team: resourceDemands.map(item => {
			const staffingKey = JSON.stringify([
				String(item.WorkPackage || ''),
				String(item.EngagementProjectResourceType || ''),
				String(item.EngagementProjectResource || ''),
				String(item.DeliveryOrganization || ''),
			])
			const staffedResources = [...(staffingByDemand.get(staffingKey)?.values() || [])].map(employee => ({
				...employee,
				effort: String(employee.effort),
			}))
			const staffedEffort = staffedResources.reduce((total, resource) => total + (Number(resource.effort) || 0), 0)
			const plannedQuantity = Number(item.PlndEffortQty || 0)
			const demandCost = Number(item.PlndCostAmt || 0)
			const demandRevenue = Number(item.PlndRevnAmt || 0)
			const costCurrency = item.CostCurrency || item.ExpenseCostCurrency || item.PlndCostAmtCurrency || item.PlndCostAmtCrcy || item.CostCrcy || item.Currency || ''
			const revenueCurrency = item.RevenueCurrency || item.ExpenseRevenueCurrency || item.PlndRevnAmtCurrency || item.PlndRevnAmtCrcy || item.RevenueCrcy || item.Currency || ''
			const costPerHour = item.CostPerHour ?? item.CostRate ?? item.DemandCostRate
			const revenuePerHour = item.RevenuePerHour ?? item.RevenueRate ?? item.DemandRevenueRate ?? item.DemandRevRate
			const deliveredOrg = item.DelvryServOrg || item.DeliveryOrganization || item.DeliveryServiceOrg || ''
			const requestedUserId = item.WorkforcePersonUserID || item.RequestedWorkerUserID || item.RequestedWorker || item.EmploymentInternalID || ''
			const roleName = item.ResourceRoleName || item.RoleName || item.EngagementProjectResourceRole || item.ResourceTypeName || item.ResourceRole || item.Role || item.EngagementProjectResource || 'Resource-Time'

		return ({
			projectId,
			workPackageId,
			workPackageName,
			type: item.EngagementProjectResourceType === '0ADL' ? 'additional' : item.EngagementProjectResourceType === '0EXP' ? 'expense' : 'team',
			resourceId: item.EngagementProjectResource || '',
			roleName: String(roleName || '').trim() || 'Resource-Time',
			resourceDemandId: item.ID || item.PlanLineItemUUID || '',
			sapDeleteKeys: [{
				projectId: item.ProjectID || projectId,
				workPackageId: item.WorkPackageID || workPackageId,
				workPackageName: item.WorkPackageName || workPackageName,
				resType: item.ResType || item.EngagementProjectResourceType || '',
				resourceId: item.ResourceId || item.EngagementProjectResource || '',
				workitem: item.Workitem ?? item.WorkItem ?? '',
				deliveryServiceOrg: item.DelvryServOrg ?? item.DeliveryOrganization ?? item.DeliveryServiceOrg ?? '',
			}],
			resourceDemandStatus: '',
			effort: String(item.PlndEffortQty || ''),
			unitOfMeasure: item.UnitOfMeasure || '',
			currency: item.Currency || '',
			costCurrency,
			revenueCurrency,
			skills: item.Skills || '',
			deliveryServiceOrg: deliveredOrg,
			deliveryServiceOrgName: resolveOrgName(orgNames, deliveredOrg),
			expenseRevenue: String(item.PlndRevnAmt || ''),
			billingControlCategory: item.BillingControlCategory || '',
			workitem: item.Workitem || item.WorkItem || '',
			expenseCost: String(item.PlndCostAmt || ''),
			costPerHour: costPerHour != null && costPerHour !== ''
				? String(costPerHour)
				: plannedQuantity > 0 && Number.isFinite(demandCost) ? String(demandCost / plannedQuantity) : '',
			revenuePerHour: revenuePerHour != null && revenuePerHour !== ''
				? String(revenuePerHour)
				: plannedQuantity > 0 && Number.isFinite(demandRevenue) ? String(demandRevenue / plannedQuantity) : '',
			staffedResource: staffedResources.map(resource => resource.id).filter(Boolean).join(', '),
			staffedResourceName: staffedResources.map(resource => resource.name).join(', '),
			staffedEffort: String(staffedEffort),
			staffedResources,
			requestedWorker: requestedUserId,
			requestedWorkerName: resolvePersonName(workforce, requestedUserId),
		})}),
		expensesAvailable: true,
		serviceDetails: serviceRecord ? {
			service: serviceRecord.EntProjElmntDlvbrlTypeText || '',
			quantity: serviceRecord.EntProjElmntDlvbrlQuantity ?? null,
			unit: serviceRecord.EntProjElmntDlvbrlQuantityUnit || '',
			revenue: serviceRecord.EntProjElmntDlvbrlRevnAmount ?? null,
			currency: serviceRecord.EntProjElmntDlvbrlRevnCurrency || '',
		} : null,
	}
	if (partial) incomplete.add(result)
	return result
}

export async function updateProjectStage(projectId, projectStage) {
	await sapProjectIntegration.updateProjectStage(projectId, projectStage)
	return { status: 'success', message: 'Project stage updated successfully.', projectStage }
}

function billableHoursField(value) {
	const hours = String(value ?? '').trim()
	return hours ? { YY1_ProjectBillableDai_Cpr: hours } : {}
}

export async function updateProjectDetails(projectId, project) {
	const normalizedProjectId = String(projectId || '').trim()
	if (!normalizedProjectId) throw new Error('Project ID is required.')
	if (!project || typeof project !== 'object' || Array.isArray(project)) throw new Error('Project update data is required.')
	const isYes = value => ['YES', 'Y', 'X', 'TRUE', '1'].includes(String(value ?? '').trim().toUpperCase())
	const projectNature = project.projectNature === undefined
		? undefined
		: await resolveSapProjectNatureCode(project.projectNature)
	const sapPayload = {
		ProjectName: project.name,
		ProjectDesc: project.description,
		ProjectStage: project.stage,
		YY1_ProjectCategory_Cpr: project.category,
		YY1_TypeofProject_Cpr: project.typeOfProject,
		OrgID: project.orgId,
		Currency: project.currency === undefined ? undefined : String(project.currency).split(' - ').at(-1).trim(),
		StartDate: project.startDate ? toProjectDate(project.startDate) : undefined,
		EndDate: project.endDate ? toProjectDate(project.endDate) : undefined,
		ProjManagerExtId: project.projectManagerExternalId,
		Customer: project.customerCode,
		YY1_EndCustomer_Cpr: project.endCustomer,
		YY1_Paymentterms_Cpr: project.paymentTerms,
		CostCenter: project.costCenter,
		ProfitCenter: project.profitCenter,
		Confidential: project.publicProject !== undefined
			? isYes(project.publicProject) ? 'N' : 'Y'
			: project.confidential === undefined ? undefined : isYes(project.confidential) ? 'Y' : 'N',
		RestrictTimePosting: project.restrictTimePosting === undefined ? undefined : isYes(project.restrictTimePosting) ? 'Y' : 'N',
		YY1_Billability1_Cpr: project.billability,
		YY1_ExpenseBookingAllo_Cpr: project.expenseBookingAllowed,
		YY1_OvertimeAllowed_Cpr: project.overtimeAllowed,
		...billableHoursField(project.projectBillableDailyHours),
		YY1_SOWStatus_Cpr: project.sowStatus,
		YY1_ContractingCompan_Cpr: project.contractingCompanyCode,
		YY1_CustomerGroupName_Cpr: project.customerGroup,
		YY1_ProjectNature_Cpr: projectNature,
	}
	const requestedPayload = Object.fromEntries(Object.entries(sapPayload).filter(([, value]) => value !== undefined))
	if (!Object.keys(requestedPayload).length) throw new Error('No editable project fields were provided.')
	const currentProject = await sapProjectIntegration.getProjectForUpdate(normalizedProjectId)
	if (!currentProject) throw new Error(`Project ${normalizedProjectId} was not found in SAP.`)
	const comparable = (value, property) => {
		if (value === undefined || value === null) return ''
		const dateMatch = String(value).match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/)
		if (dateMatch) return `date:${dateMatch[1]}`
		const normalized = String(value).trim()
		return property === 'Currency' ? normalized.split(' - ').at(-1).trim().toUpperCase() : normalized
	}
	const payload = Object.fromEntries(Object.entries(requestedPayload)
		.filter(([property, value]) => comparable(value, property) !== comparable(currentProject[property], property)))
	if (!Object.keys(payload).length) {
		return { status: 'success', message: 'Project already has the requested values.', projectId: normalizedProjectId }
	}
	await sapProjectIntegration.updateProject(normalizedProjectId, payload)
	return { status: 'success', message: 'Project details updated successfully.', projectId: normalizedProjectId }
}

export async function removeProjectResponsibility(projectId, roleId) {
	const normalizedRole = roleId.trim().toUpperCase()
	const project = await sapProjectIntegration.getProjectForUpdate(projectId)
	if (!project || String(project.ProjectCategory).trim().toUpperCase() !== 'C' ||
		String(project.ProjectStage).trim().toUpperCase() !== 'P001' ||
		!['0SAP_RL_005', 'ZSAP_RL_003', 'ZSAP_RL_002', 'ZSAP_RL_001'].includes(normalizedRole)) {
		throw Object.assign(new Error('This responsibility can only be removed from a customer project in Planning.'), { code: 'responsibility-removal-not-allowed' })
	}
	try {
		await sapProjectIntegration.deleteProjectRole(projectId, normalizedRole)
	} catch (error) {
		if (error?.details?.status !== 404) throw error
	}
	return { status: 'success', message: 'Project responsibility removed.' }
}

export async function updateProjectResponsibility(projectId, projectRoleId, businessPartnerId) {
	const normalizedProjectId = String(projectId || '').trim()
	const normalizedRoleId = String(projectRoleId || '').trim()
	const normalizedBusinessPartnerId = String(businessPartnerId || '').trim()
	if (!normalizedProjectId || !normalizedRoleId || !normalizedBusinessPartnerId) {
		throw new Error('Project ID, Project Role ID, and Business Partner ID are required.')
	}
	await sapProjectIntegration.updateProjectRole(normalizedProjectId, normalizedRoleId, normalizedBusinessPartnerId)
	return { status: 'success', message: 'Project responsibility updated successfully.' }
}

function valueOf(record, ...keys) {
	for (const key of keys) {
		const value = record?.[key]
		if (value !== undefined && value !== null && String(value).trim()) return String(value).trim()
	}
	return ''
}

// Only the workspace screen needs the two option lists. Keep the plain API
// unchanged for demand, billing and refresh callers. Never publish a partial
// option set to an editable screen or store it as a successful context.
function timedMaster() {
	const hit = inMemoryCache.get('master-data')?.expiresAt > Date.now()
	return timeDependency('MasterData', () => getMasterData(), hit ? 'hit' : pendingMasterData ? 'shared' : 'read')
}
function timedWorkforce(includeSbu = false) {
	const key = includeSbu ? 'with-sbu' : 'standard'
	const hit = workforceCache.get(key)?.expiresAt > Date.now()
	return timeDependency(includeSbu ? 'WorkforceSBU' : 'Workforce', () => getCachedWorkforce({ includeSbu }),
		hit ? 'hit' : pendingWorkforce.has(key) ? 'shared' : 'read')
}
export async function getWorkspaceContext(projectId, cacheRead, separateDirectory = false) {
	const [workspace, masterData, workforce] = await Promise.all([
		getProjectWorkspace(projectId, cacheRead),
		timedMaster(),
		separateDirectory ? [] : timedWorkforce(true),
	])
	if (incomplete.has(workspace) || incomplete.has(masterData) || !Array.isArray(workforce)) {
		const error = new Error('Workspace data is incomplete. Please reopen the project.')
		error.status = 503
		throw error
	}
	return separateDirectory ? { ...workspace, masterData } : { ...workspace, masterData, workforce }
}

export async function getProjectWorkspace(projectId, cacheRead = false) {
	let complete = true
	const fallback = value => () => { complete = false; return value }
	const read = async () => {
		const [data, masterData, workforce, projectRoles] = await Promise.all([
			sapProjectIntegration.getProjectWorkspace(projectId, cacheRead),
			timedMaster().catch(fallback(null)),
			timedWorkforce().catch(fallback([])),
			timeDependency('Roles', () => cacheRead
				? cachedProjectRead('roles:' + projectId, () => sapProjectIntegration.getProjectRoles(projectId))
				: sapProjectIntegration.getProjectRoles(projectId)).catch(fallback([])),
		])
		if (incomplete.has(masterData)) complete = false
		const workspace = await assembleWorkspace(projectId, data, masterData, workforce, projectRoles)
		if (!complete) incomplete.add(workspace)
		return workspace
	}
	return cacheRead ? cachedProjectRead('workspace:' + projectId, read, () => complete) : read()
}

async function assembleWorkspace(projectId, data, masterData, workforce, projectRoles) {
	if (!data) {
		const error = new Error(`Project ${projectId} was not found in SAP.`)
		error.code = 'project-not-found'
		throw error
	}
	const project = data.project
	const projectCategoryCode = valueOf(project, 'ProjectCategory')
	let buName = valueOf(project, 'YY1_BUName_Cpr', 'BusinessUnitName', 'BusinessUnit', 'ProfitCenterGroup')
	if (!buName && projectCategoryCode.toUpperCase() === 'I') {
		const profitCenterCode = valueOf(project, 'ProfitCenter')
		const hierarchy = masterData?.profitCenters.find(item => item.code === profitCenterCode)?.standardHierarchy?.trim()
		const matchingGroups = hierarchy
			? masterData.profitCenterGroups.filter(group => group.hierarchyIds.includes(hierarchy))
			: []
		if (matchingGroups.length === 1) buName = matchingGroups[0].name
	}
	const projectCostCenterCode = valueOf(project, 'CostCenter', 'CostCenterID', 'ResponsibleCostCenter', 'RespCostCenter')
	const projectCostCenter = masterData?.costCenters?.find(item => String(item.code || '').trim() === projectCostCenterCode)
	const projectCompanyCode = valueOf(project, 'YY1_ContractingCompan_Cpr', 'YY1_ContractingCompanyCode_Cpr', 'ContractingCompanyCode', 'CompanyCode') || projectCostCenter?.companyCode ||
		(projectCostCenterCode ? await sapProjectIntegration.getCostCenterCompanyCode(projectCostCenterCode).catch(() => '') : '')
	const customers = masterData?.customers || []
	const customer = customers.find(item => item.code === project.Customer)
	const manager = workforce.find(item => item.personExternalId === project.ProjManagerExtId)
	const responsibilities = projectRoles.map(role => {
		const businessPartnerId = role.BusinessPartnerID || role.BusinessPartner || ''
		const worker = workforce.find(person =>
			String(person.person || '') === String(businessPartnerId) ||
			String(person.personExternalId || '') === String(businessPartnerId),
		)
		return {
			roleId: role.ProjectRoleID || '',
			roleName: role.ProjectRoleName || role.ProjectRoleID || '',
			workerId: businessPartnerId,
			workerName: role.BusinessPartnerName || worker?.personFullName || businessPartnerId,
			email: role.EmailAddress || worker?.defaultEmailAddress || '',
		}
	})
	const hasProjectManagerRole = responsibilities.some(item =>
		item.roleId === 'YP_RL_0001' || item.roleName.trim().toLowerCase() === 'project manager',
	)
	if (!hasProjectManagerRole && project.ProjManagerExtId) {
		responsibilities.push({
			roleId: 'YP_RL_0001',
			roleName: 'Project Manager',
			workerId: manager?.person || project.ProjManagerExtId,
			workerName: manager?.personFullName || project.ProjManagerExtId,
			email: manager?.defaultEmailAddress || '',
		})
	}
	const optionLabel = (options, code) => {
		const option = options?.find(item => item.code === code)
		return option?.name || code || ''
	}
	const stageNames = { P001: 'In Planning', P002: 'Contract Preparation', P003: 'In Execution', P004: 'Completed', P005: 'Closed' }
	return {
		project: {
			...sapProjectIntegration.projectHeader(project, projectId),
			customer: project.CustomerName || customer?.name || '',
			manager: manager?.personFullName || '',
			status: stageNames[project.ProjectStage] || project.ProjectStage || '',
			stage: project.ProjectStage || '',
			startDate: formatSapDate(project.StartDate),
			endDate: formatSapDate(project.EndDate),
			billability: project.YY1_Billability1_Cpr || '',
			// ProjectDescription is SAP's short project name on some responses.
			// Prefer ProjectDesc, which is the long project description field.
			description: project.ProjectDesc || project.ProjectLongDescription || project.ProjectLongText || project.Description || project.ProjectDescription || '',
			blockedFunctions: project.BlockedFunctions || project.BlockedFunction || '',
			typeOfProject: project.YY1_TypeofProject_Cpr || '',
			expenseBookingAllowed: project.YY1_ExpenseBookingAllo_Cpr || '',
			overtimeAllowed: project.YY1_OvertimeAllowed_Cpr || '',
			projectBillableDailyHours: String(project.YY1_ProjectBillableDai_Cpr ?? ''),
			sowStatus: project.YY1_SOWStatus_Cpr || '',
			paymentTerms: project.YY1_Paymentterms_Cpr || '',
			endCustomer: project.YY1_EndCustomer_Cpr || '',
			confidential: project.Confidential || '',
			publicProject: ['Y', 'X', 'TRUE', '1'].includes(String(project.Confidential || '').trim().toUpperCase()) ? 'No' : 'Yes',
			useProjectBilling: project.UseProjectBilling || '',
			restrictTimePosting: project.RestrictTimePosting || '',
			projectCategoryCode,
			category: optionLabel(masterData?.projectCategories, project.YY1_ProjectCategory_Cpr || project.ProjectCategory),
			contractingCompanyCode: projectCompanyCode,
			projectNature: optionLabel(masterData?.projectNatures, project.YY1_ProjectNature_Cpr),
			costCenter: optionLabel(masterData?.costCenters, project.CostCenter),
			profitCenter: optionLabel(masterData?.profitCenters, project.ProfitCenter),
			buName,
			orgId: optionLabel(masterData?.orgIds, project.OrgID || project.ServiceOrganization),
			currency: optionLabel(masterData?.currencies, project.Currency),
			plannedEffort: String(project.PlannedEffort || project.PlannedEffortInHours || project.PlannedWorkQuantity || ''),
			plannedCost: String(project.PlannedCost || project.PlannedCostAmount || project.PlanCost || ''),
			plannedRevenue: String(project.PlannedRevenue || project.PlannedRevenueAmount || project.PlanRevenue || ''),
			revenueSold: String(project.RevenueSold || project.SoldRevenue || project.ActualRevenue || ''),
			marginSold: String(project.MarginSold || project.SoldMargin || project.ActualMargin || ''),
			customerCode: project.Customer || '',
			customerGroup: optionLabel(masterData?.customerGroups, project.YY1_CustomerGroupName_Cpr),
			projectManagerExternalId: project.ProjManagerExtId || '',
		},
		workPackages: data.workPackages.map(item => {
			const id = String(item.WorkPackageID || '')
			// WorkPackageID is the ID used by this app and the WBS filter. Do not
			// synthesize a different WBS from ProjectName; that can select another WBS rate.
			const wbsElementExternalID = String(item.WBSElementExternalID || item.WBSElement || item.WbsElement || id)
			return { id, wbsElementExternalID, name: item.WorkPackageName || '', description: item.Description || '', type: item.WorkPackageType || '', startDate: formatSapDate(item.WPStartDate), endDate: formatSapDate(item.WPEndDate), unitId: item.UnitId || '', unitQuantity: String(item.UnitQuantity ?? '') }
		}),
		responsibilities,
	}
}

let overviewVersion = 0
let salesOrderRead
function getOverviewOrders() {
	const cached = getCached('overview-orders')
	if (cached) return Promise.resolve(cached)
	if (!salesOrderRead) {
		const version = overviewVersion
		const pending = sapProjectIntegration.getCustomerProjectSalesOrders()
			.then(rows => version === overviewVersion ? setCached('overview-orders', rows, 30000) : rows)
			.finally(() => { if (salesOrderRead === pending) salesOrderRead = undefined })
		salesOrderRead = pending
	}
	return salesOrderRead
}
export function invalidateOverview(projectId, projectOnly = false) {
	rateReads = newRateReads()
	if (projectId !== null) clearProjectReads(projectId)
	if (projectOnly) return
	overviewVersion++
	inMemoryCache.delete('overview-orders')
	pendingSummary = salesOrderRead = pendingRecentProjects = pendingFullRecentProjects = undefined
	recentProjectsCache = recentProjectRowsCache = undefined
}
let pendingRecentProjects
let recentProjectRowsCache
let recentProjectRowsCacheExpiresAt = 0
// Share the assembled list briefly between requests handled by this process.
const RECENT_PROJECTS_CACHE_TTL_MS = Number(process.env.RECENT_PROJECTS_CACHE_TTL_MS || 30_000)
let recentProjectsCache
let recentProjectsCacheExpiresAt = 0

let pendingFullRecentProjects, pendingSummary

export async function getRecentProjects({ summary = false } = {}) {
	if (summary) {
		const version = overviewVersion
		pendingSummary ??= loadRecentProjects({ summary: true }).finally(() => {
			if (version === overviewVersion) pendingSummary = undefined
		})
		return pendingSummary
	}
	if (recentProjectsCache && recentProjectsCacheExpiresAt > Date.now()) return recentProjectsCache
	const version = overviewVersion
	pendingFullRecentProjects ??= loadRecentProjects()
		.finally(() => { if (version === overviewVersion) pendingFullRecentProjects = undefined })
	return pendingFullRecentProjects
}

async function loadRecentProjects({ summary = false } = {}) {
	const version = overviewVersion
	let complete = true
	const fallback = value => () => { complete = false; return value }
	if (!recentProjectRowsCache || recentProjectRowsCacheExpiresAt <= Date.now()) {
		pendingRecentProjects ??= sapProjectIntegration.getRecentProjects()
			.then(rows => {
				if (version !== overviewVersion || !fitsCache(rows)) return rows
				recentProjectRowsCache = rows
				recentProjectRowsCacheExpiresAt = Date.now() + RECENT_PROJECTS_CACHE_TTL_MS
				return rows
			})
			.finally(() => { if (version === overviewVersion) pendingRecentProjects = undefined })
	}
	const [projects, masterData, workforce, salesOrders] = await Promise.all([
		recentProjectRowsCache && recentProjectRowsCacheExpiresAt > Date.now() ? recentProjectRowsCache : pendingRecentProjects,
		summary ? getCached('master-data') : getMasterData().catch(fallback(null)),
		summary ? [] : getCachedWorkforce().catch(fallback([])),
		summary ? [] : getOverviewOrders().catch(fallback([])),
	])
	const customers = masterData?.customers || []
	const costCenters = masterData?.costCenters || []
	const indexFirst = (rows, getKey) => {
		const index = new Map()
		for (const row of rows) {
			const key = getKey(row)
			if (!index.has(key)) index.set(key, row)
		}
		return index
	}
	const customersByCode = indexFirst(customers, item => item.code)
	const workforceById = indexFirst(workforce, item => item.personExternalId)
	const costCentersByCode = indexFirst(costCenters, item => item.code)
	const salesOrdersByProjectId = indexFirst(salesOrders, item =>
		item.ProjectID || item.Project || item.EnterpriseProject || item.CustomerProject || item.WBSElementExternalID,
	)
	const stageNames = { P001: 'In Planning', P002: 'Contract Preparation', P003: 'In Execution', P004: 'Completed', P005: 'Closed' }
	const projectTypeNames = { C: 'Customer Project', I: 'Internal Project' }
	const optionLabelIndexes = new Map()
	const optionLabel = (options, code) => {
		const normalizedCode = String(code || '').trim()
		let index = optionLabelIndexes.get(options)
		if (!index) {
			index = indexFirst(options || [], item => String(item.code || '').trim())
			optionLabelIndexes.set(options, index)
		}
		const option = index.get(normalizedCode)
		return option?.name || normalizedCode
	}
	const result = {
		projects: projects.map(project => {
			const customerCode = valueOf(project, 'Customer', 'CustomerCode', 'SoldToParty')
			const customer = customersByCode.get(customerCode)
			const manager = workforceById.get(project.ProjManagerExtId)
			const costCenterCode = valueOf(project, 'CostCenter', 'CostCenterID', 'ResponsibleCostCenter', 'RespCostCenter')
			const costCenter = costCentersByCode.get(costCenterCode)
			const stageCode = valueOf(project, 'ProjectStage', 'CurrentStage', 'ProcessingStatus')
			const salesOrder = salesOrdersByProjectId.get(project.ProjectID)
			const projectType = project.ProjectCategory || ''
			return {
				...sapProjectIntegration.projectHeader(project),
				customer: project.CustomerName || customer?.name || project.Customer || '',
				manager: project.ProjectManagerName || manager?.personFullName || project.ProjManagerExtId || '',
				salesOrder: project.SalesOrder || project.SalesOrderID || salesOrder?.SalesOrder || salesOrder?.SalesOrderID || '',
				serviceOrganization:
					valueOf(project, 'ServiceOrganizationName', 'ProjectServiceOrganizationName', 'ServiceOrganizationText', 'ProjectServiceOrganizationText') ||
					optionLabel(
						masterData?.orgIds,
						valueOf(project, 'ServiceOrganization', 'ProjectServiceOrganization', 'ServiceOrganizationID', 'OrgID'),
					),
				stage: valueOf(project, 'ProjectStageName', 'CurrentStageName') || stageNames[stageCode] || stageCode,
				billability: project.YY1_Billability1_Cpr || '',
				currency: project.Currency || '',
				projectNature: project.YY1_ProjectNature_Cpr || '',
				projectType: projectTypeNames[projectType] || projectType,
				startDate: formatSapDate(project.StartDate),
				endDate: formatSapDate(project.EndDate),
				changedOn: formatSapDate(project.ChangedOn || project.CreatedOn),
				contractingCompanyCode: optionLabel(masterData?.companyCodes, valueOf(project, 'YY1_ContractingCompan_Cpr', 'YY1_ContractingCompan_CprT', 'YY1_ContractingCompanyCode_Cpr', 'YY1_ContractingCompanyCode_CprT', 'ContractingCompanyCode', 'CompanyCode') || costCenter?.companyCode),
				costCenter: optionLabel(costCenters, costCenterCode),
				currentStage: valueOf(project, 'CurrentStageName', 'ProjectStageName') || stageNames[stageCode] || stageCode,
				customerGroupName: optionLabel(masterData?.customerGroups, valueOf(project, 'YY1_CustomerGroupName_CprT', 'YY1_CustomerGroupName_Cpr', 'YY1_CustomerGroupName_Cpr_Text', 'CustomerGroupName', 'AdditionalCustomerGroup1Name') || customer?.customerGroup),
				profitCenter: optionLabel(masterData?.profitCenters, valueOf(project, 'ProfitCenter', 'ProfitCenterID', 'ResponsibleProfitCenter') || costCenter?.profitCenter),
				solutionOrderItem: project.SolutionOrderItem || project.SolutionOrder || '',
			}
		}).filter(project => project.id),
	}
	if (!complete || incomplete.has(masterData)) incomplete.add(result)
	if (!summary && complete && !incomplete.has(masterData) && version === overviewVersion && fitsCache(result)) {
		recentProjectsCache = result
		recentProjectsCacheExpiresAt = Date.now() + masterDataCacheLifetime(RECENT_PROJECTS_CACHE_TTL_MS)
	}
	return result
}

async function confirmInternalProjectBuName(projectId, buName) {
	try {
		const readBuName = async () => valueOf(await sapProjectIntegration.getProjectForUpdate(projectId), 'YY1_BUName_Cpr')
		if (await readBuName() === buName) return

		await sapProjectIntegration.updateProject(projectId, { YY1_BUName_Cpr: buName })
		if (await readBuName() === buName) return
	} catch (error) {
		console.warn(`[SAP] BU Name update could not be confirmed for ${projectId}: ${error?.message || error}`)
	}
	return `SAP did not confirm the saved BU Name for project ${projectId}.`
}

export async function createProjectAndResponsibilities(payload, requestId) {
	const started = performance.now()
	const steps = {}
	async function measure(key, action) {
		const before = performance.now()
		try { return await action() }
		finally { steps[key] = (steps[key] || 0) + Math.round(performance.now() - before) }
	}
	try { return await createWithTimings(payload, measure, requestId) }
	finally { console.log(JSON.stringify({ event: 'create_timing', requestId, stepsMs: steps, totalMs: Math.round(performance.now() - started) })) }
}

async function createWithTimings(payload, measure, requestId) {
	const { project, responsibilities } = payload
	const defaults = getConfiguredDefaults()
	const isInternal = project.ProjectCategory === 'I'
	const projectManagerExtId = resolveProjectManagerExtId(project, defaults)
	const requestedProjectId = String(project.ProjectID || '').trim()
	const projectIdToCreate = requestedProjectId || (await measure('generateProjectId', () => sapProjectIntegration.generateProjectId(isInternal ? 'INTDEV' : undefined)))

	if (!projectManagerExtId) {
		const error = new Error(
			'Project Manager Ext ID is mandatory in SAP. Provide ProjManagerExtId in payload or configure PROJECT_DEFAULTS.projectManagerExtId.',
		)
		error.code = 'missing-proj-manager-ext-id'
		throw error
	}

	const projectPayload = {
		ProjectID: projectIdToCreate,
		ProjectName: project.ProjectName,
		ProjectDesc: project.ProjectDesc,
		ProjectStage: isInternal ? 'P001' : project.ProjectStage,
		OrgID: project.OrgID,
		Currency: project.Currency,
		StartDate: isInternal ? toInternalProjectDate(project.StartDate) : toProjectDate(project.StartDate),
		EndDate: isInternal ? toInternalProjectDate(project.EndDate) : toProjectDate(project.EndDate),
		ProjManagerExtId: projectManagerExtId,
		CostCenter: project.CostCenter,
		ProfitCenter: project.ProfitCenter,
		ProjectCategory: isInternal ? 'I' : defaults.projectCategory,
		RestrictTimePosting: isInternal ? 'Y' : defaults.restrictTimePosting,
	}

	const requestedBuName = String(project.YY1_BUName_Cpr || '').trim()
	if (isInternal && requestedBuName) projectPayload.YY1_BUName_Cpr = requestedBuName

	if (!isInternal) {
		const customerGroupNameCode =
			project.YY1_CustomerGroupName_Cpr || project.YY1_CustomerGroupName_CprT || ''
		const projectNatureCode = await measure('nature', () => resolveSapProjectNatureCode(project.YY1_ProjectNature_Cpr))
		const { profitCenter: selectedProfitCenter } = await measure('costCenter', () => resolveCostCenterAndProfitCenter(
			project.CostCenter,
			project.ProfitCenter,
		))
		const businessUnitName = String(
			project.YY1_BUName_Cpr || project.BUName || project.buName || selectedProfitCenter.buName || '',
		).trim()

		const orgMapping = getServiceOrgMapping(project.CostCenter)
		const serviceOrganization =
			project.ServiceOrganization || orgMapping.serviceOrganization || defaults.serviceOrganization || ''

		if (project.YY1_ProjectNature_Cpr === 'COR') {
			const customers = await measure('customers', () => validationRead('getCustomerData'))
			const matchingCustomer = customers.find(
				item => item.code === project.Customer && (!customerGroupNameCode || item.customerGroup === customerGroupNameCode),
			)
			if (!matchingCustomer) {
				throw new Error(
					'The selected Customer Code does not belong to the selected Additional Customer Group.',
				)
			}
		}

		Object.assign(projectPayload, {
			YY1_ProjectCategory_Cpr: project.YY1_ProjectCategory_Cpr,
			YY1_TypeofProject_Cpr: project.YY1_TypeofProject_Cpr || '',
			YY1_BUName_Cpr: businessUnitName,
			Customer: project.Customer || '',
			YY1_EndCustomer_Cpr: project.YY1_EndCustomer_Cpr || '',
			YY1_Paymentterms_Cpr: project.YY1_Paymentterms_Cpr || '',
			Confidential: defaults.confidential,
			UseProjectBilling: defaults.useProjectBilling,
			YY1_Billability1_Cpr: project.YY1_Billability1_Cpr,
			YY1_ExpenseBookingAllo_Cpr: project.YY1_ExpenseBookingAllo_Cpr || '',
			YY1_OvertimeAllowed_Cpr: project.YY1_OvertimeAllowed_Cpr || '',
			...billableHoursField(project.YY1_ProjectBillableDai_Cpr),
			YY1_SOWStatus_Cpr: project.YY1_SOWStatus_Cpr || '',
			YY1_ContractingCompan_Cpr: project.YY1_ContractingCompan_Cpr,
			YY1_CustomerGroupName_Cpr: customerGroupNameCode,
			YY1_CustomerGroupName_CprT: customerGroupNameCode,
			YY1_ProjectNature_Cpr: projectNatureCode,
		})

		if (serviceOrganization) projectPayload.ServiceOrganization = serviceOrganization
	}

	const attemptedIds = new Set()
	let projectResult
	for (;;) {
		const id = projectPayload.ProjectID
		attemptedIds.add(id)
		try {
			projectResult = await measure('create', () => sapProjectIntegration.createProject(projectPayload))
			break
		} catch (error) {
			const details = error?.details
			const collision = /\bID\s+(\S+)\s+is already used by a project or one of its structures\b/i.exec(details?.sapResponse)
			if (requestedProjectId || attemptedIds.size >= 3 || details?.method !== 'POST' ||
				details.status !== 400 || collision?.[1]?.toUpperCase() !== id.toUpperCase()) throw error
			// generateProjectId reserves above this instance's last ID and the fresh SAP maximum.
			const next = await measure('generateProjectId', () => sapProjectIntegration.generateProjectId(isInternal ? 'INTDEV' : undefined))
			if (!next || attemptedIds.has(next)) throw error
			projectPayload.ProjectID = next
		}
	}
	let projectId = projectResult.projectId
	try {
		const ready = await measure('availability', () =>
			sapProjectIntegration.waitForProjectAvailability(projectId, projectPayload.ProjectName))
		if (ready?.projectId) {
			console.log(JSON.stringify({ event: 'project_ready', requestId, attempts: ready.attempts, caseChanged: ready.projectId !== projectId }))
			projectId = ready.projectId
		}
	} catch (error) {
		if (error?.code !== 'sap-project-not-visible') throw error
		// The POST succeeded. Surface pending work via the existing partial result,
		// never invite another create or write roles against an unverified key.
		return {
			status: 'partial',
			projectId,
			message: 'Project saved. Verify the SAP project ID before retrying responsibilities.',
			failedResponsibilities: responsibilities.map(role => ({
				projectRoleId: role.projectRoleId,
				businessPartnerId: role.businessPartnerId,
				businessPartnerName: role.businessPartnerName || role.businessPartnerId,
				projectRoleName: buildRolePayload(projectId, role, ROLES).ProjectRoleName,
				error: 'Project visibility not confirmed. Responsibility not submitted.',
			})),
			workItemWarning: 'Default work items were not assigned. Verify the saved project in SAP.',
			buNameWarning: isInternal && requestedBuName ? 'Business unit confirmation is pending.' : undefined,
		}
	}

	const buNameWarning = isInternal && requestedBuName
		? await measure('confirmBU', () => confirmInternalProjectBuName(projectId, requestedBuName))
		: undefined
	const failedResponsibilities = []

	for (const role of responsibilities) {
		const rolePayload = buildRolePayload(projectId, role, ROLES)
		try {
			await measure('roles', () => sapProjectIntegration.createProjectRole(rolePayload))
		} catch (error) {
			const sapMessage = `${error?.details?.sapResponse || ''} ${error?.message || ''}`
			if (error?.details?.status === 400 && /Role\s+\S+\s+has already been assigned\.?/i.test(sapMessage)) {
				continue
			}
			failedResponsibilities.push({
				projectRoleId: rolePayload.ProjectRoleID,
				projectRoleName: rolePayload.ProjectRoleName,
				businessPartnerId: rolePayload.BusinessPartnerID,
				businessPartnerName: rolePayload.BusinessPartnerName,
				error: error?.message || 'Responsibility creation failed.',
			})
		}
	}

	const workItemWarning = await measure('workItems', () => assignDefaultWorkPackageItems(projectId))
	if (failedResponsibilities.length || workItemWarning || buNameWarning) {
		const message = [
			'Project creation succeeded.',
			failedResponsibilities.length ? 'One or more responsibilities failed. Retry responsibility assignment.' : '',
			buNameWarning,
			workItemWarning,
		].filter(Boolean).join(' ')
		return {
			status: 'partial',
			message,
			projectId,
			failedResponsibilities,
			buNameWarning,
			workItemWarning,
		}
	}

	return {
		status: 'success',
		message: 'Project and responsibilities created successfully.',
		projectId,
	}
}

export async function retryResponsibilities(payload) {
	const failures = []

	for (const role of payload.responsibilities) {
		const rolePayload = buildRolePayload(payload.projectId, role, ROLES)
		try {
			await sapProjectIntegration.createProjectRole(rolePayload)
		} catch (error) {
			failures.push(`${rolePayload.ProjectRoleID}/${rolePayload.BusinessPartnerID}: ${error?.message || 'Failed'}`)
		}
	}

	if (failures.length) {
		throw new Error(`Retry failed for responsibilities: ${failures.join('; ')}`)
	}

	return {
		status: 'success',
		message: 'Responsibilities assigned successfully.',
		projectId: payload.projectId,
	}
}

// Process-local request histograms and cache counters.
const limits = [50, 100, 250, 500, 1000, 2000, 5000, 10000, 20000, 60000]
const buckets = Array(limits.length + 1).fill(0)
let hits = 0, misses = 0, requests = 0, failures = 0

function cacheAccess(hit) {
	if (hit) hits++
	else misses++
}

export function recordRequest(duration, status) {
	requests++
	if (status >= 500) failures++
	const index = limits.findIndex(limit => duration <= limit)
	buckets[index < 0 ? limits.length : index]++
}

export function reportMetrics(queue) {
	const { rss, heapUsed } = process.memoryUsage()
	let count = 0
	const index = buckets.findIndex(n => (count += n) >= Math.ceil(requests * 0.95))
	console.log(JSON.stringify({
		event: 'minute_metrics', requests, failures, hits, misses, ...queue,
		rssMiB: Math.round(rss / 1048576), heapMiB: Math.round(heapUsed / 1048576),
		p95UpperMs: requests ? (limits[index] ?? '>60000') : null, buckets, limits,
	}))
	requests = failures = hits = misses = 0
	buckets.fill(0)
}
