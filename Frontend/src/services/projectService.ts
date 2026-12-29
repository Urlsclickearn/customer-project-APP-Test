import { ApiError, currentUserHeaders, request } from '../config/api'

export type Option = {
	code: string
	name: string
	currency?: string
	buHead?: string
	buHeadPersonId?: string
	buHeadEmployeeId?: string
	buHeadExternalId?: string
}

export type CurrencyExchangeRate = {
	sourceCurrency: string
	targetCurrency: string
	exchangeRateType: 'M' | 'P'
	effectiveDate: string
	exchangeRate: number
	quotation: 'direct' | 'indirect'
}

export type CostCenterOption = {
	code: string
	name: string
	description: string
	companyCode: string
	orgId: string
	profitCenter: string
  profitCenterName: string
}

export type ProfitCenterOption = {
	code: string
	name: string
	buName: string
	buHead?: string
	buHeadPersonId?: string
	buHeadEmployeeId?: string
	buHeadExternalId?: string
	sbuHead?: string
	sbuHeadPersonId?: string
	sbuHeadExternalId?: string
	standardHierarchy: string
	assignedCompanyCodes?: string[]
}

export type CustomerOption = {
	code: string
	name: string
	customerGroup: string
	customerGroupName: string
	customerAccountGroup: string
	companyCodes?: string[]
}

export type BusinessPartnerOption = {
	id: string
	name: string
}

export type RoleOption = {
	code: string
	name: string
}

export type ProjectMasterData = {
	companyCodes: Option[]
	projectNatures: Option[]
	billability: Option[]
	customerGroups: Option[]
	projectCategories: Option[]
	currencies: Option[]
	projectStages: Option[]
	costCenters: CostCenterOption[]
	profitCenters: ProfitCenterOption[]
	profitCenterGroups: Array<Option & { hierarchyIds: string[] }>
	customers: CustomerOption[]
	orgIds: Option[]
	deliveryOrganizationDivisions?: Array<Option & { division: string }>
	roles: RoleOption[]
	businessPartners: BusinessPartnerOption[]
	serviceUnits: Option[]
	teamRoles: Option[]
	additionalResourceTypes: Option[]
	expenseTypes: Option[]
	inExecutionStageCode: string
	defaults: {
		projectCategory: string
		projectStage: string
		projectManagerExtId?: string
		billabilityByNature: Record<string, string>
	}
}

export type ResponsibilityInput = {
	projectRoleId: string
	businessPartnerId: string
	businessPartnerName?: string
}

export type WorkforcePerson = {
	person: string
	personFullName: string
	personExternalId: string
	defaultEmailAddress: string
	buName?: string
	sbuName?: string
}

type CustomerProjectFields = {
	YY1_ContractingCompan_Cpr: string
	YY1_ProjectNature_Cpr: string
	YY1_Billability1_Cpr: string
	YY1_ExpenseBookingAllo_Cpr: string
	YY1_OvertimeAllowed_Cpr: string
	YY1_ProjectBillableDai_Cpr: string
	YY1_SOWStatus_Cpr: string
	YY1_CustomerGroupName_Cpr: string
	YY1_CustomerGroupName_CprT?: string
	Customer: string
	CustomerName: string
	YY1_EndCustomer_Cpr: string
	YY1_Paymentterms_Cpr: string
	YY1_ProjectCategory_Cpr: string
	YY1_TypeofProject_Cpr: string
}

export type ProjectFormPayload = {
	YY1_BUName_Cpr: string
	ProjectID?: string
	ProjectName: string
	ProjectDesc: string
	CostCenter: string
	ProfitCenter: string
	OrgID: string
	Currency: string
	StartDate: string
	EndDate: string
	ProjectStage: string
	ProjManagerExtId?: string
} & (CustomerProjectFields | { ProjectCategory: 'I' })

export type CreateProjectRequest = {
	project: ProjectFormPayload
	responsibilities: ResponsibilityInput[]
}

export type ResponsibilityFailure = {
	projectRoleId: string
	projectRoleName: string
	businessPartnerId: string
	businessPartnerName: string
	error: string
}

export type CreateProjectResponse = {
	status: 'success' | 'partial'
	message: string
	projectId: string
	failedResponsibilities?: ResponsibilityFailure[]
	buNameWarning?: string
	workItemWarning?: string
}

export type CustomersLookupResponse = {
	customers: CustomerOption[]
	profitCenter?: ProfitCenterOption
}

export type RetryResponsibilitiesResponse = {
	status: 'success'
	message: string
	projectId: string
}

export type WorkforceResponse = {
	workforce: WorkforcePerson[]
}

export type CreateWorkPackageRequest = {
	projectId: string
	type: 'resource' | 'service'
	workPackageName: string
	description: string
	startDate: string
	endDate?: string
	unitId?: string
	unitQuantity?: string
	assignAllWorkItems?: boolean
}

export type CreateWorkPackageResponse = {
	status: 'success'
	message: string
	workPackageId: string
	failedWorkItems?: string[]
}

export type CreateWorkPackagesBatchResponse = { results: Array<{ status: 'success' | 'failed' | 'unknown' | 'notAttempted'; reason: string; workPackageId: string; failedWorkItems?: string[] }> }
export type UpdateWorkPackagesBatchResponse = { results: Array<{ status: 'success' | 'failed' | 'unknown' | 'notAttempted'; reason: string; workPackageId: string }> }
export type CreateDemandsBatchResponse = { results: Array<{ status: 'success' | 'failed' | 'unknown' | 'notAttempted'; reason: string }> }

export type UpdateWorkPackageRequest = {
	workPackageName: string
	name?: string
	description?: string
	startDate?: string
	endDate?: string
	unitId?: string
	unitQuantity?: string
}

export type SapDemandDeleteKey = {
	projectId: string
	workPackageId: string
	workPackageName: string
	resType?: string
	resourceId: string
	workitem: string
	deliveryServiceOrg: string
}

export type CreateDemandRequest = {
	projectId: string
	workPackageId: string
	workPackageName: string
	workPackageType?: string
	type: 'team' | 'additional' | 'expense'
	resourceId: string
	roleName?: string
	effort?: string
	skills?: string
	deliveryServiceOrg?: string
	deliveryServiceOrgName?: string
	expenseRevenue?: string
	billingControlCategory?: string
	workitem?: string
	expenseCost?: string
	costPerHour?: string
	revenuePerHour?: string
	resourceDemandId?: string
	sapDeleteKeys?: SapDemandDeleteKey[]
	resourceDemandStatus?: string
	unitOfMeasure?: string
	currency?: string
	costCurrency?: string
	revenueCurrency?: string
	staffedResource?: string
	staffedResourceName?: string
	staffedEffort?: string
	staffedResources?: Array<{ id: string; name: string; effort: string; allocation?: string; billing?: string; assignmentPeriod?: string }>
	requestedWorker?: string
	requestedWorkerName?: string
	summaryContribution?: boolean
	copyExisting?: boolean
}

export type UpdateDemandRequest = {
	type: CreateDemandRequest['type']
	original: CreateDemandRequest
	fields: Partial<CreateDemandRequest>
}

export type DemandRevenueRate = { conditionRecord: string; priority: number; rate: number; unitRate: number; conditionQuantity: number; currency: string; unit: string } | null

export type WorkPackageDemandDetailsResponse = {
	workItems: Array<{ projectId: string; workPackageId: string; workPackageName: string; workItem: string; workItemName: string; workItemGroup?: string }>
	availableWorkItems?: Array<{ projectId: string; workPackageId: string; workPackageName: string; workItem: string; workItemName: string; workItemGroup?: string }>
	team: CreateDemandRequest[]
	expensesAvailable: boolean
	serviceDetails: {
		service: string
		quantity: string | number | null
		unit: string
		revenue: string | number | null
		currency: string
	} | null
}

export type BillingType = 'fixed' | 'timeAndMaterials' | 'periodic' | 'usageBased'

type BillingPlanFields = {
	billingPlanBillingDate?: string
	billingPlanAmount?: string
	billingPlanItemDescription?: string
	billingPlanItemUsage?: string
	billingPlanServiceStartDate?: string
	billingPlanServiceEndDate?: string
}

export type CreateBillingPlanRequest = BillingPlanFields & {
	projectId: string
	salesOrderId?: string
	createSalesOrderItem?: boolean
	billingType: BillingType
	workPackageId: string
	workPackageIds?: string[]
	customerReference?: string
	customerReferenceDate?: string
	customerPurchaseOrderDate: string
	paymentMethod?: string
	expectedNetAmount: string
	transactionCurrency: string
	salesOrderItem: string
	underlyingPurchaseOrderItem: string
	salesOrderItemText: string
	billingPlanItems?: Array<BillingPlanFields & { billingPlanBillingDate: string }>
}

export type CreateBillingItemsBatchItem = {
	billingType: BillingType
	workPackageId: string
	workPackageIds: string[]
	expectedNetAmount: string
	transactionCurrency?: string
	salesOrderItem?: string
	underlyingPurchaseOrderItem?: string
	salesOrderItemText?: string
}

export type CreateBillingItemsBatchRequest = {
	projectId: string
	transactionCurrency: string
	customerPurchaseOrderDate: string
	customerReference?: string
	customerReferenceDate?: string
	items: CreateBillingItemsBatchItem[]
}

export type CreateBillingItemsBatchResponse = {
	results: Array<{ status: 'success' | 'failed' | 'unknown' | 'notAttempted'; reason: string; salesOrderItem: string; rawStatus?: number }>
	salesOrderCreated?: boolean
}

export type CreateBillingDueDatesBatchItem = {
	salesOrderItem: string
	billingType: BillingType
	billingPlanBillingDate: string
	billingPlanItemUsage?: string
	billingPlanItemDescription?: string
	billingPlanAmount?: string
	transactionCurrency?: string
	billingPlanServiceStartDate?: string
	billingPlanServiceEndDate?: string
}

export type CreateBillingDueDatesBatchRequest = {
	projectId: string
	transactionCurrency: string
	items: CreateBillingDueDatesBatchItem[]
}

export type CreateBillingDueDatesBatchResponse = {
	results: Array<{ status: 'success' | 'failed' | 'unknown' | 'notAttempted'; reason: string; salesOrderItem: string; billingPlanItem: string; rawStatus?: number }>
}

export type BillingContract = {
	billingInstructions?: string
	id: string
	salesOrderId: string
	editable: boolean
	contractType: string
	product: string
	description: string
	workPackages: Array<{ id: string; name: string }>
	profitCenter: string
	plannedRevenue: string
	amountToBill: string
	ssp: string
	amountCap: string
	capNotificationThreshold: string
	wbsElement: string
	customerMaterial: string
	customerReference: string
	currency: string
	status: string
	dueDates: Array<{ date: string; itemUsage: string; note: string; processingStatus: string; amount: string; currency: string; serviceStart: string; serviceEnd: string; billingPlanItem?: string; sapPlanUri?: string }>
}

export type ProjectBillingResponse = {
	customerReference: string
	customerReferenceDate: string
	salesOrder: string
	amountToBill: number
	currency: string
	contracts: BillingContract[]
}

export type ProjectServicePrice = {
	material: string
	standardConditionRecord: string
	validityStartDate: string
	validityEndDate: string
	current: boolean
	standardRate: string
	standardCurrency: string
	unit: string
	projectPrice: { conditionRecord: string; validityStartDate: string; validityEndDate: string; rate: string; currency: string } | null
}

export type ProjectWorkspaceResponse = {
	project: { id: string; name: string; customer: string; manager: string; status: string; stage: string; startDate: string; endDate: string; billability: string; description: string; blockedFunctions: string; projectCategoryCode?: string; category: string; contractingCompanyCode: string; projectNature: string; typeOfProject: string; costCenter: string; profitCenter: string; buName: string; orgId: string; currency: string; customerCode: string; customerGroup: string; projectManagerExternalId: string; expenseBookingAllowed: string; overtimeAllowed: string; projectBillableDailyHours: string; sowStatus: string; paymentTerms: string; endCustomer: string; publicProject: string; confidential: string; useProjectBilling: string; restrictTimePosting: string; plannedEffort: string; plannedCost: string; plannedRevenue: string; revenueSold: string; marginSold: string }
	workPackages: Array<{ id: string; wbsElementExternalID?: string; name: string; description: string; type: string; startDate: string; endDate: string; unitId: string; unitQuantity: string }>
	responsibilities: Array<{ roleId: string; roleName: string; workerId: string; workerName: string; email: string }>
}
export function isInternalProject(project: ProjectWorkspaceResponse['project']) {
  const category = (project.projectCategoryCode || project.category || '').trim().toUpperCase()
  return category === 'I' || category === 'INTERNAL PROJECT'
}

export type ProjectListItem = { id: string; name: string; customer: string; manager: string; salesOrder: string; serviceOrganization: string; stage: string; billability: string; currency: string; projectNature: string; projectType: string; startDate: string; endDate: string; changedOn: string; contractingCompanyCode: string; costCenter: string; currentStage: string; customerGroupName: string; profitCenter: string; solutionOrderItem: string }
export type ApprovalLevel = { level: number; roleId: string; roleName: string; businessPartnerId: string; businessPartnerName: string; email: string; status: 'pending' | 'not_started' | 'approved' | 'rejected' }
export type ApprovalWorkflow = { projectId: string; levels: ApprovalLevel[]; completed: boolean; rejected: boolean; currentLevel: number | null; currentStage: string; userLevel: number; userState: 'action_required' | 'waiting_on_earlier_level' | 'already_approved' | 'already_rejected' | 'fully_approved' | 'workflow_rejected'; canAct: boolean; history: Array<{ level: number; action: string; comment: string; actedAt: string; actor: string }> }
export type ApprovalInboxItem = { project: ProjectListItem; approval: ApprovalWorkflow }

type TermOptions = Array<{ value: string; label: string }>
let paymentTerms: { value: TermOptions; until: number } | undefined
let pendingTerms: Promise<TermOptions> | undefined
let groupUnsupported = false
let freshMasterDataRequest: Promise<ProjectMasterData> | undefined

// Both views validate exactly the same project snapshot. The SBU directory
// has its own cache key and never has to be downloaded for a detail click.
function workspaceCore(projectId: string, signal: AbortSignal) {
	return request<ProjectWorkspaceResponse & { masterData: ProjectMasterData }>(
		`/api/projects/workspace?projectId=${encodeURIComponent(projectId)}&context=core`, { signal, priority: 'high' })
}

export const projectService = {
	getDemandOptions: (type: 'team' | 'additional' | 'expense' | 'service') => request<Option[]>(`/api/projects/demand-options?type=${type}`),
	getMasterData: (fresh = false, signal?: AbortSignal) => {
		if (!fresh) return request<ProjectMasterData>('/api/projects/master-data', { signal })
		freshMasterDataRequest ??= request<ProjectMasterData>('/api/projects/master-data?refresh=true')
			.finally(() => { freshMasterDataRequest = undefined })
		return freshMasterDataRequest
	},
	getCustomers: (params: {
		customerGroup: string
		costCenter?: string
		profitCenter?: string
		projectNature?: string
	}) => {
		const query = new URLSearchParams(params)
		return request<CustomersLookupResponse>(`/api/projects/customers?${query.toString()}`)
	},
	getPaymentTermOptions: () => {
		if (paymentTerms && paymentTerms.until > Date.now()) return Promise.resolve(paymentTerms.value)
		pendingTerms ??= request<TermOptions>('/api/projects/payment-terms?options=true', { priority: 'high' })
			.then(value => {
				if (value.length <= 5000) paymentTerms = { value, until: Date.now() + 30000 }
				return value
			}).finally(() => { pendingTerms = undefined })
		return pendingTerms
	},
	readBudgetGroup: async (projectId: string, packages: Array<{ id: string; name: string; type?: string }>, signal: AbortSignal, summaryCurrency?: string) => {
		if (groupUnsupported) return undefined
		try {
			const data = await request<{ rows: Array<WorkPackageDemandDetailsResponse | null> }>('/api/work-packages/budget-read', {
				method: 'POST', signal, priority: 'low',
				body: JSON.stringify({ projectId, summaryCurrency, packages: packages.map(({ id, name, type }) => ({ id, name, type: type || '' })), version: summaryCurrency === undefined ? undefined : packages.map((p: Partial<ProjectWorkspaceResponse['workPackages'][number]>) => [p.startDate, p.endDate, p.unitId, p.unitQuantity]) }),
			})
			return data.rows?.length === packages.length ? data.rows : undefined
		} catch (error) {
			signal.throwIfAborted()
			if (error instanceof ApiError && [404, 405].includes(error.status)) groupUnsupported = true
			return undefined
		}
	},
	getPaymentTerms: (params: { customerCode: string; companyCode: string }) => {
		const query = new URLSearchParams(params)
		return request<{ paymentTerms: string; paymentTermsName: string }>(`/api/projects/payment-terms?${query.toString()}`)
	},
	getWorkforce: (includeSbu = false, signal?: AbortSignal) => request<WorkforceResponse>(
		includeSbu ? '/api/projects/workforce?includeSbu=true' : '/api/projects/workforce',
		{ signal },
	),
	getWorkspaceContext: async (projectId: string, signal: AbortSignal) => {
		const [core, directory] = await Promise.all([
			workspaceCore(projectId, signal),
			request<WorkforceResponse>('/api/projects/workforce?includeSbu=true', { signal }),
		])
		return { ...core, workforce: directory.workforce }
	},
	getDetailWorkspace: async (projectId: string, signal: AbortSignal) => {
		const { masterData: _directory, ...workspace } = await workspaceCore(projectId, signal)
		return workspace
	},
	getWorkspace: (projectId: string, signal?: AbortSignal) => request<ProjectWorkspaceResponse>(`/api/projects/workspace?projectId=${encodeURIComponent(projectId)}${signal ? '' : '&refresh=true'}`, { signal, priority: 'high' }),
	getBilling: (projectId: string, _sharePending = false) => request<ProjectBillingResponse>(`/api/projects/billing?projectId=${encodeURIComponent(projectId)}`),
	getProjectServicePrices: (projectId: string, salesOrganization: string) => request<{ prices: ProjectServicePrice[] }>(`/api/projects/service-prices?projectId=${encodeURIComponent(projectId)}&salesOrganization=${encodeURIComponent(salesOrganization)}`),
	updateProjectServicePrice: (payload: { projectId: string; material: string; rate: string; currency: string; unit: string; validityStartDate: string; validityEndDate: string }) => request<{ status: 'success'; action: 'updated' | 'created'; conditionRecord: string }>(`/api/projects/service-prices`, { method: 'PATCH', body: JSON.stringify(payload) }),
	getRecentProjects: (summary = false, signal?: AbortSignal) => request<{ projects: ProjectListItem[]; complete?: boolean }>(summary ? '/api/projects/recent?summary=true' : '/api/projects/recent', summary ? { signal, headers: { 'X-CPM-Prefer-Full': '1' } } : { signal }),
	getApprovals: () => request<{ inProgress: ApprovalInboxItem[]; approved: ApprovalInboxItem[] }>('/api/approvals', { headers: currentUserHeaders() }),
	getApproval: (projectId: string) => request<{ workspace: ProjectWorkspaceResponse; approval: ApprovalWorkflow }>(`/api/approvals/${encodeURIComponent(projectId)}`, { headers: currentUserHeaders() }),
	actOnApproval: (projectId: string, action: 'approve' | 'reject', comment = '') => request<ApprovalWorkflow>(`/api/approvals/${encodeURIComponent(projectId)}`, { method: 'POST', headers: currentUserHeaders(), body: JSON.stringify({ action, comment }) }),
	getWorkPackageDemandDetails: (workPackage: { projectId: string; id: string; name: string; type?: string }, signal?: AbortSignal, view = false, verify = false) => {
		const query = new URLSearchParams({ projectId: workPackage.projectId, workPackageId: workPackage.id, workPackageName: workPackage.name, workPackageType: workPackage.type || '' })
		if (verify) query.set('refresh', 'true')
		return request<WorkPackageDemandDetailsResponse>(`/api/work-packages/details?${query.toString()}`, { signal, cache: view ? 'default' : 'no-store', priority: signal ? 'low' : 'auto' })
	},
	updateProjectStage: (projectId: string, projectStage: 'P002') =>
		request<{ status: 'success'; message: string; projectStage: string }>(`/api/projects/${encodeURIComponent(projectId)}/stage`, {
			method: 'PATCH',
			body: JSON.stringify({ projectStage }),
		}),
	updateProject: (projectId: string, project: Partial<ProjectWorkspaceResponse['project']>) =>
		request<{ status: 'success'; message: string; projectId: string }>(`/api/projects/${encodeURIComponent(projectId)}`, {
			method: 'PATCH',
			body: JSON.stringify({ project }),
		}),
	removeProjectResponsibility: (projectId: string, roleId: string) =>
		request<{ status: 'success'; message: string }>(`/api/projects/${encodeURIComponent(projectId)}/responsibilities/${encodeURIComponent(roleId)}`, { method: 'DELETE' }),
	updateProjectResponsibility: (projectId: string, roleId: string, businessPartnerId: string) =>
		request<{ status: 'success'; message: string }>(`/api/projects/${encodeURIComponent(projectId)}/responsibilities/${encodeURIComponent(roleId)}`, {
			method: 'PATCH',
			body: JSON.stringify({ businessPartnerId }),
		}),
	createBillingPlan: (payload: CreateBillingPlanRequest) =>
		request<{ status: 'success'; message: string }>('/api/billing-plans', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	createBillingItemsBatch: (payload: CreateBillingItemsBatchRequest) =>
		request<CreateBillingItemsBatchResponse>('/api/billing-plans/batch', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	createBillingDueDatesBatch: (payload: CreateBillingDueDatesBatchRequest) =>
		request<CreateBillingDueDatesBatchResponse>('/api/billing-plans/due-dates/batch', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	updateBillingPlanItem: (payload: { projectId: string; salesOrderItem: string; billingPlanItem?: string; sapPlanUri?: string; billingPlanBillingDate: string; transactionCurrency?: string; billingPlanItemDescription?: string; billingPlanItemUsage?: string; billingPlanAmount?: string; billingPlanServiceStartDate?: string; billingPlanServiceEndDate?: string }) =>
		request<{ status: 'success'; message: string }>('/api/billing-plans', { method: 'PATCH', body: JSON.stringify(payload) }),
	deleteBillingPlanItem: (payload: { projectId: string; salesOrderItem: string; billingPlanItem?: string; sapPlanUri?: string }) =>
		request<{ ok: true }>('/api/billing-plans', { method: 'DELETE', body: JSON.stringify(payload) }),
	saveBilling: (payload: { projectId: string; customerReference?: string; customerReferenceDate?: string; items: Array<{ salesOrderItem: string; workPackageIds?: string[]; amountToBill?: string; billingInstructions?: string; billingType?: CreateBillingPlanRequest['billingType'] }> }) =>
		request<{ ok: true }>('/api/projects/billing', { method: 'PATCH', body: JSON.stringify(payload) }),
	deleteBillingItem: (projectId: string, salesOrderItem: string) =>
		request<{ ok: true }>(`/api/projects/${encodeURIComponent(projectId)}/billing-items/${encodeURIComponent(salesOrderItem)}`, { method: 'DELETE' }),
	create: (payload: CreateProjectRequest) =>
		request<CreateProjectResponse>('/api/projects', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	retryResponsibilities: (projectId: string, responsibilities: ResponsibilityInput[]) =>
		request<RetryResponsibilitiesResponse>(`/api/projects/${encodeURIComponent(projectId)}/responsibilities/retry`, {
			method: 'POST',
			body: JSON.stringify({ responsibilities }),
		}),
	createWorkPackage: (payload: CreateWorkPackageRequest) =>
		request<CreateWorkPackageResponse>('/api/work-packages', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	createWorkPackagesBatch: (payload: { projectId: string; assignAllWorkItems?: boolean; workPackages: Array<Omit<CreateWorkPackageRequest, 'projectId'>> }) =>
		request<CreateWorkPackagesBatchResponse>('/api/work-packages/batch', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	updateWorkPackagesBatch: (payload: { projectId: string; updates: Array<UpdateWorkPackageRequest & { workPackageId: string }> }) =>
		request<UpdateWorkPackagesBatchResponse>('/api/work-packages/batch', {
			method: 'PATCH',
			body: JSON.stringify(payload),
		}),
	createDemandsBatch: (payload: { projectId: string; demands: Array<Omit<CreateDemandRequest, 'projectId' | 'workPackageId' | 'workPackageName' | 'workPackageType'> & { workPackageId: string; workPackageName: string; workPackageType?: string }> }) =>
		request<CreateDemandsBatchResponse>('/api/demands/batch', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	createWorkPackageWorkItem: (payload: { projectId: string; workPackageId: string; workPackageName: string; workItem: string; workItemName: string }) =>
		request<{ status: 'success'; message: string }>('/api/work-packages/work-items', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	deleteWorkPackageWorkItem: (payload: { projectId: string; workPackageId: string; workPackageName: string; workItem: string }) =>
		request<{ status: 'success'; message: string }>('/api/work-packages/work-items', {
			method: 'DELETE',
			body: JSON.stringify(payload),
		}),
	getWorkPackageFunctions: (projectId: string, workPackageId: string, signal: AbortSignal) =>
		request<Array<{ id: string; name: string; blocked: boolean }>>(
			`/api/work-packages/${encodeURIComponent(projectId)}/${encodeURIComponent(workPackageId)}/functions`, { signal },
		),
	updateWorkPackageFunctions: (projectId: string, workPackageId: string, changes: Array<{ id: string; blocked: boolean }>) =>
		request<{ ok: true }>(`/api/work-packages/${encodeURIComponent(projectId)}/${encodeURIComponent(workPackageId)}/functions`, {
			method: 'PATCH',
			body: JSON.stringify({ changes }),
		}),
	updateWorkPackage: (projectId: string, workPackageId: string, payload: UpdateWorkPackageRequest) =>
		request<{ ok: true }>(`/api/work-packages/${encodeURIComponent(projectId)}/${encodeURIComponent(workPackageId)}`, {
			method: 'PATCH',
			body: JSON.stringify(payload),
		}),
	deleteWorkPackage: (projectId: string, workPackageId: string, workPackageName: string) =>
		request<{ status: 'success'; message: string }>(`/api/work-packages/${encodeURIComponent(projectId)}/${encodeURIComponent(workPackageId)}`, {
			method: 'DELETE',
			body: JSON.stringify({ workPackageName }),
		}),
	createDemand: (payload: CreateDemandRequest) =>
		request<{ status: 'success'; message: string }>('/api/demands', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	getDemandCostRate: (payload: { projectId: string; workPackageId: string; workPackageStartDate?: string; workPackageEndDate?: string; wbsElementExternalID?: string; workItem?: string; activityType: string; deliveryServiceOrg: string; companyCode?: string; intercompanyOnly?: boolean; includeStandardCost?: boolean }) =>
		request<{ costPerHour: number | string | null; currency: string; standardCost?: { costPerHour: number | string | null; currency: string } }>('/api/demands/cost-rate', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	saveDemandCostRate: (payload: { projectId: string; workPackageId: string; workPackageStartDate?: string; workPackageEndDate?: string; wbsElementExternalID?: string; workItem?: string; activityType: string; deliveryServiceOrg: string; companyCode?: string; rate: string; currency: string; unit?: string }) =>
		request<{ costPerHour: number | string | null; currency: string }>('/api/demands/cost-rate', {
			method: 'PATCH',
			body: JSON.stringify(payload),
		}),
	recalculateDemandRevenueRates: (payload: { projectId: string; onlyTable507?: boolean; workPackageStartDate?: string; workPackageEndDate?: string; customer?: string; salesOrganization?: string; rows: Array<{ type: CreateDemandRequest['type'] | 'service'; material: string; deliveryServiceOrg: string; workItem: string; workPackage: string; workPackageStartDate?: string; workPackageEndDate?: string; billable?: boolean }> }) =>
		request<{ rates: DemandRevenueRate[] }>('/api/demands/revenue-rates', {
			method: 'POST',
			body: JSON.stringify(payload),
		}),
	saveDemandRevenueRate: (payload: { projectId?: string; material: string; deliveryServiceOrg: string; customer: string; workPackage: string; workPackageStartDate?: string; workPackageEndDate?: string; rate: string; currency: string; unit?: string; perUnit?: boolean }) =>
		request<{ action: 'created' | 'updated' | 'unchanged'; conditionRecord: string }>('/api/demands/revenue-rates', {
			method: 'PATCH',
			body: JSON.stringify(payload),
		}),
	getCurrencyExchangeRates: (targetCurrency: string, sourceCurrencies: string[]) => {
		const query = new URLSearchParams({ targetCurrency, sourceCurrencies: sourceCurrencies.join(',') })
		return request<{ rates: CurrencyExchangeRate[] }>(`/api/currencies/exchange-rates?${query.toString()}`)
	},
	updateDemand: (payload: UpdateDemandRequest) =>
		request<{ status: 'success'; message: string }>('/api/demands', {
			method: 'PATCH',
			body: JSON.stringify(payload),
		}),
	deleteDemands: (type: CreateDemandRequest['type'], keys: SapDemandDeleteKey[]) =>
		request<{ status: 'success'; deletedKeys: SapDemandDeleteKey[] }>('/api/demands', {
			method: 'DELETE',
			body: JSON.stringify({ type, keys }),
		}),
}

// Share two slots across simultaneous summary, billing and import jobs in this tab.
// Let the visible detail finish before scheduling the next background budget group.
let detailLoads = 0
const budgetWaiters = new Set<() => void>()
export function prioritizeDetails() {
  detailLoads++
  let done = false
  return () => {
    if (done) return
    done = true
    if (--detailLoads === 0) for (const resume of budgetWaiters) resume()
  }
}
function waitForDetail(signal?: AbortSignal) {
  if (!detailLoads || signal?.aborted) return
  return new Promise<void>(resolve => {
    const resume = () => {
      budgetWaiters.delete(resume)
      signal?.removeEventListener('abort', resume)
      resolve()
    }
    budgetWaiters.add(resume)
    signal?.addEventListener('abort', resume, { once: true })
  })
}

let active = 0
const waiting: Array<() => void> = []
async function inSlot<R>(read: () => Promise<R>, signal?: AbortSignal) {
  if (active < 2) active++
  else await new Promise<void>(resolve => waiting.push(resolve))
  try {
    signal?.throwIfAborted()
    return await read()
  } finally {
    const resume = waiting.shift()
    if (resume) resume()
    else active--
  }
}

// Keep input order even when the SAP responses arrive out of order.
export async function limitedMap<T, R>(
  items: readonly T[],
  read: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
  lane?: 'summary' | 'detail' | 'openingRates',
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failed = false
  async function worker() {
    while (!failed && next < items.length) {
      signal?.throwIfAborted()
      const index = next++
      try {
        if (lane === 'summary') await waitForDetail(signal)
        signal?.throwIfAborted()
        results[index] = lane === 'detail' || lane === 'openingRates' ? await read(items[index], index) : await inSlot(() => read(items[index], index), signal)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(lane === 'openingRates' ? 10 : 2, items.length) }, worker))
  signal?.throwIfAborted()
  return results
}
