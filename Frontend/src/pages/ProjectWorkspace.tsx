import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import type { CellObject } from 'xlsx-js-style'
import type { DialogState } from '../components/dialogs/Dialog'
import { ApiError, intentHandlers, readGeneration } from '../config/api'
import { PROJECT_BILLABLE_HOURS_OPTIONS } from '../config/projectBillableHours'
import { DataTable } from '../components/tables/DataTable'
import { SettingsIcon } from '../components/SettingsIcon'
import { GlassDropdown } from '../components/forms/GlassDropdown'
import { WorkforcePicker } from '../components/forms/WorkforcePicker'
import { isInternalProject, limitedMap, projectService, type ApprovalWorkflow, type BillingContract, type BillingType, type BusinessPartnerOption, type CreateBillingDueDatesBatchItem, type CreateBillingItemsBatchItem, type CreateBillingPlanRequest, type CreateDemandRequest, type CreateWorkPackageRequest, type Option, type ProjectBillingResponse, type ProjectMasterData, type ProjectServicePrice, type ProjectWorkspaceResponse, type WorkPackageDemandDetailsResponse, type WorkforcePerson } from '../services/projectService'
import { buildWorkPackageResultWorkbook, buildWorkPackageTemplateWorkbook, type WorkPackageResultExportRow, type WorkPackageTemplateExistingRow, type WorkPackageTemplateInput } from '../utils/workPackageTemplateWorkbook'
import { buildDemandLiveLookup, classifyDemandProjectStage, createDemandResultWorkbook, createDemandTemplateWorkbook, DEMAND_BUSINESS_UNITS, evaluateDemandAgainstLiveSap, groupSapDemandsForBulk, NO_MAPPED_DELIVERY_ORG_LABEL, type DemandRowComparisonResult, type DemandTemplateExistingRow, type GroupedSapDemand } from '../utils/demandTemplateWorkbook'
import { buildBillingResultWorkbook, buildBillingTemplateWorkbook, formatBillingWorkPackageLabel, isServiceWorkPackageType, type BillingResultExportRow, type BillingTemplateExistingRow, type BillingTemplateWorkPackage } from '../utils/billingTemplateWorkbook'
import { createBillingDueDateResultWorkbook, createBillingDueDateTemplateWorkbook, formatBillingItemOptionLabel, formatBillingItemWorkPackageIds, formatBillingItemWorkPackageNames, isProcessedBillingDueDateStatus, normalizeBillingDueDateProcessingStatus, normalizeBillingItemNumber, normalizeDueDateBillingTypeLabel, type BillingDueDateResultExportRow } from '../utils/billingDueDateTemplateWorkbook'
import { formatMargin } from '../utils/formatMargin'
import { currencyCode, summarizeWorkPackageBudget } from '../utils/workPackageBudget'
import { ProjectAttachments } from './ProjectAttachments'
import './ProjectWorkspace.css'

const tabs = [{ label: 'Project Information', icon: 'project', sapIcon: 'sap-icon://project-definition-triangle-2' }, { label: 'Budget', icon: 'budget', sapIcon: 'sap-icon://money-bills' }, { label: 'Billing', icon: 'billing', sapIcon: 'sap-icon://receipt' }, { label: 'Billing Due Dates', icon: 'dates', sapIcon: 'sap-icon://date-time' }, { label: 'Attachments', icon: 'attachment', sapIcon: 'sap-icon://attachment' }]
type WorkPackageFormState = Omit<CreateWorkPackageRequest, 'type'> & { type: '' | CreateWorkPackageRequest['type'] }
export type WorkspaceSaveRequest = { register: (save: () => Promise<boolean | void>, validate?: () => string | DialogState | null) => void; warn?: (message: string) => void }
type BillingPlanItemUpdated = { projectId: string; contractId: string; dueDates: DueDateRow[] }
export type WorkspaceDirtyRequest = { register: (check: () => boolean) => void }
type WorkPackageCopyOptions = { blockedFunctions: boolean; workItem: boolean; team: boolean; requestedResources: boolean; additionalResources: boolean; expenses: boolean; attachments: boolean }
const defaultWorkPackageCopyOptions: WorkPackageCopyOptions = { blockedFunctions: false, workItem: true, team: true, requestedResources: true, additionalResources: true, expenses: true, attachments: false }
let xlsxModulePromise: Promise<typeof import('xlsx-js-style')> | undefined
const loadXlsx = () => xlsxModulePromise ??= import('xlsx-js-style')
const blankWorkPackage = (): WorkPackageFormState => ({ projectId: '', type: '', workPackageName: '', description: '', startDate: '', endDate: '', unitId: '', unitQuantity: '' })
const numeric = (value?: string | number | null) => { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0 }
const localIsoDate = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
const validCalendarIso = (year: number, month: number, day: number) => {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) || year < 2000 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return ''
  const check = new Date(Date.UTC(year, month - 1, day))
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return ''
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}
const excelDateValue = (value: string | number | Date) => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return validCalendarIso(value.getFullYear(), value.getMonth() + 1, value.getDate())
  }
  if (typeof value === 'number' && value > 0) {
    if (!Number.isFinite(value)) return ''
    const wholeDays = Math.floor(value)
    if (wholeDays === 60) return ''
    const serialDays = wholeDays > 60 ? wholeDays - 1 : wholeDays
    const date = new Date(Date.UTC(1899, 11, 31) + serialDays * 86_400_000)
    return validCalendarIso(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())
  }
  const text = String(value ?? '').trim()
  if (!text) return ''
  const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|T)/)
  if (iso) return validCalendarIso(Number(iso[1]), Number(iso[2]), Number(iso[3]))
  const parts = text.match(/^(\d{1,2})[-/. ](\s*[A-Za-z]{3,9}\s*|\d{1,2})[-/. ](\d{2}|\d{4})$/)
  if (!parts) return ''
  const rawMid = parts[2].trim()
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
  const rawYear = Number(parts[3])
  const year = parts[3].length === 2 ? (rawYear >= 70 ? 1900 + rawYear : 2000 + rawYear) : rawYear
  if (!/^\d+$/.test(rawMid)) {
    const month = months.indexOf(rawMid.slice(0, 3).toLowerCase()) + 1
    return validCalendarIso(year, month, Number(parts[1]))
  }
  const first = Number(parts[1])
  const second = Number(rawMid)
  const dmy = validCalendarIso(year, second, first)
  if (dmy) return dmy
  if (second > 12 && first >= 1 && first <= 12) {
    return validCalendarIso(year, first, second)
  }
  return ''
}
type WorkPackageBudgetSummary = { status: 'staffed' | 'partial' | 'unstaffed'; effort: number; staffedEffort: number; cost: number; revenue: number; revenueUnavailable?: boolean; margin?: number | null; workItems: WorkPackageDemandDetailsResponse['workItems']; availableWorkItems: NonNullable<WorkPackageDemandDetailsResponse['availableWorkItems']>; serviceDetails: WorkPackageDemandDetailsResponse['serviceDetails'] }

type BudgetPackage = { id: string; name: string; type?: string }

// Billing publishes a fresh work-package array to Budget while exporting it.
// Share only this refresh, never reuse a read from an earlier workspace.
type RefreshGroup = ReturnType<typeof projectService.readBudgetGroup>
const billingRefreshes = new WeakMap<BudgetPackage[], Map<number, RefreshGroup>>()

// Keep the same two shared slots for overview summaries and fresh template reads.
// Process one group at a time per worker without nesting limitedMap calls.
async function mapBudgetPackages<T extends BudgetPackage, R>(
  projectId: string,
  packages: T[],
  read: (item: T, details?: WorkPackageDemandDetailsResponse) => Promise<R>,
  signal: AbortSignal = new AbortController().signal,
  summary = false,
  summaryCurrency?: string,
): Promise<R[]> {
  const size = packages.length > 10 ? 10 : 1
  const groups = Array.from({ length: Math.ceil(packages.length / size) }, (_, index) => packages.slice(index * size, (index + 1) * size))
  const refresh = billingRefreshes.get(packages)
  const results = await limitedMap(groups, async (group, index) => {
    signal.throwIfAborted()
    let pending = refresh?.get(index)
    if (pending) refresh?.delete(index)
    else if (group.length > 1) {
      // A tab switch may cancel Budget while the template still needs these rows.
      pending = projectService.readBudgetGroup(projectId, group, refresh ? new AbortController().signal : signal, refresh ? undefined : summaryCurrency)
      refresh?.set(index, pending)
    }
    const rows = await pending
    const entries: R[] = []
    for (const [index, item] of group.entries()) {
      signal.throwIfAborted()
      entries.push(await read(item, rows?.[index] ?? undefined))
    }
    return entries
  }, signal, summary ? 'summary' : undefined)
  return results.flat()
}

let budgetPrefetch: Promise<unknown> | undefined
function loadBudgetEntries(projectId: string, packages: BudgetPackage[], currency: string, signal: AbortSignal) {
  return mapBudgetPackages(projectId, packages, async (item, details) =>
    [item.id, await fetchWorkPackageBudgetSummary(projectId, item, currency, signal, details)] as const, signal, true, currency)
}

async function fetchWorkPackageBudgetSummary(projectId: string, workPackage: { id: string; name: string; type?: string }, currency: string, signal?: AbortSignal, loaded?: WorkPackageDemandDetailsResponse): Promise<WorkPackageBudgetSummary> {
  try {
    const details = loaded ?? await projectService.getWorkPackageDemandDetails({ projectId, id: workPackage.id, name: workPackage.name, type: workPackage.type }, signal)
    signal?.throwIfAborted()
    const demands = details.team || []
    const teamRows = demands.filter(item => item.type === 'team')
    // Match the Team table in WorkPackageDetail: repeated demand lines for the
    // same role/org/billing category are displayed as one row, and a person
    // appearing on multiple lines in that group is counted only once.
    const teamGroups = new Map<string, typeof teamRows[number]>()
    for (const item of teamRows) {
      const key = JSON.stringify([
        item.roleName || item.resourceId,
        item.deliveryServiceOrg || item.deliveryServiceOrgName,
        item.billingControlCategory?.toLowerCase().includes('non') ? 'Non-Billable' : 'Billable',
      ])
      const existing = teamGroups.get(key)
      if (!existing) {
        teamGroups.set(key, { ...item, staffedResources: [...(item.staffedResources || [])] })
        continue
      }
      const resources = [...(existing.staffedResources || [])]
      for (const resource of item.staffedResources || []) {
        if (!resources.some(current => (current.id && current.id === resource.id) || (!current.id && current.name === resource.name))) resources.push(resource)
      }
      teamGroups.set(key, {
        ...existing,
        effort: String(numeric(existing.effort) + numeric(item.effort)),
        staffedEffort: String(resources.length
          ? resources.reduce((total, resource) => total + numeric(resource.effort), 0)
          : numeric(existing.staffedEffort) + numeric(item.staffedEffort)),
        staffedResources: resources,
      })
    }
    const groupedTeamRows = [...teamGroups.values()]
    const staffing = groupedTeamRows.map(item => {
      const staffedResources = item.staffedResources || []
      const staffedEffort = staffedResources.length
        ? staffedResources.reduce((total, resource) => total + numeric(resource.effort), 0)
        : numeric(item.staffedEffort)
      const workerName = String(item.staffedResourceName || item.staffedResource || '').trim().toLowerCase()
      const assigned = staffedResources.length > 0 || numeric(item.staffedEffort) > 0 || Boolean(workerName && workerName !== 'unassigned' && workerName !== '-')
      const fullyStaffed = assigned && Math.abs(numeric(item.effort) - staffedEffort) <= 0.01
      return { assigned, fullyStaffed }
    })
    const anyAssigned = staffing.some(item => item.assigned)
    const allFullyStaffed = staffing.length > 0 && staffing.every(item => item.fullyStaffed)
    const serviceBased = ['U', 'SERVICE'].includes(String(workPackage.type || '').toUpperCase())
    const targetCurrency = currencyCode(currency)
    const sourceCurrencies = [...new Set([
      ...demands.flatMap(item => [item.costCurrency || item.currency, item.revenueCurrency || item.currency]),
      details.serviceDetails?.currency,
    ].map(currencyCode).filter(code => code && code !== targetCurrency))]
    const exchangeRates = targetCurrency && sourceCurrencies.length
      ? await projectService.getCurrencyExchangeRates(targetCurrency, sourceCurrencies).catch(() => null)
      : null
    const rates = Object.fromEntries((exchangeRates?.rates || []).map(rate => [
      currencyCode(rate.sourceCurrency), { rate: Number(rate.exchangeRate), quotation: rate.quotation },
    ]))
    const { margin } = summarizeWorkPackageBudget(demands, currency, serviceBased, details.serviceDetails, rates)
    return {
      status: !anyAssigned ? 'unstaffed' : allFullyStaffed ? 'staffed' : 'partial',
      effort: teamRows.reduce((total, item) => total + numeric(item.effort), 0),
      staffedEffort: groupedTeamRows.reduce((total, item) => total + (item.staffedResources?.length ? item.staffedResources.reduce((rowTotal, resource) => rowTotal + numeric(resource.effort), 0) : numeric(item.staffedEffort)), 0),
      cost: demands.reduce((total, item) => total + numeric(item.expenseCost), 0),
      revenue: serviceBased
        ? numeric(details.serviceDetails?.revenue ?? undefined)
        : demands.reduce((total, item) => total + numeric(item.expenseRevenue), 0),
      workItems: details.workItems || [],
      margin,
      availableWorkItems: details.availableWorkItems || [],
      serviceDetails: details.serviceDetails,
    }
  } catch {
    return { status: 'unstaffed', effort: 0, staffedEffort: 0, cost: 0, revenue: 0, revenueUnavailable: true, workItems: [], availableWorkItems: [], serviceDetails: null }
  }
}

function WorkspaceTabIcon({ name }: { name: string }) {
  return <span className="workspace-tab-icon" aria-hidden="true"><svg viewBox="0 0 24 24">
    {name === 'project' && <><circle cx="12" cy="12" r="8.5"/><path d="M12 10.5v5M12 7.5h.01"/></>}
    {name === 'budget' && <><rect x="3.5" y="6" width="17" height="13" rx="2"/><path d="M3.5 10h17M8 14h3"/><circle cx="16.5" cy="14.5" r="1.5"/></>}
    {name === 'resources' && <><circle cx="9" cy="8" r="3"/><path d="M3.5 19c.4-3.1 2.2-4.7 5.5-4.7s5.1 1.6 5.5 4.7M16 5.5a3 3 0 0 1 0 5.8M17 14c2 .4 3.1 1.9 3.5 4"/></>}
    {name === 'billing' && <><path d="M6 3.5h9l4 4V20a1 1 0 0 1-1 1H6a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2Z"/><path d="M14.5 3.5v5h5M8 12h8M8 16h8"/></>}
    {name === 'dates' && <><rect x="4" y="5.5" width="16" height="15" rx="2"/><path d="M8 3.5v4M16 3.5v4M4 10h16M8 13h2M13 13h3M8 16h2"/></>}
    {name === 'attachment' && <path d="m9 12.5 6.8-6.8a3.2 3.2 0 0 1 4.5 4.5l-9.2 9.2a5 5 0 0 1-7.1-7.1l9.2-9.2"/>}
  </svg></span>
}

const masterName = (options: Array<{ code: string; name: string }>, value: string) => {
  const normalizedValue = value.trim().toLowerCase()
  const option = options.find(item => item.code?.trim().toLowerCase() === normalizedValue || item.name?.trim().toLowerCase() === normalizedValue)
  if (!option) return value
  const code = option.code?.trim() || ''
  const name = option.name?.trim() || ''
  return name && code && name !== code ? `${name} - ${code}` : name || code
}

const masterDisplayName = (options: Array<{ code: string; name: string }>, value: string) => {
  const normalizedValue = value.trim().toLowerCase()
  const option = options.find(item => item.code?.trim().toLowerCase() === normalizedValue || item.name?.trim().toLowerCase() === normalizedValue)
  return option?.name?.trim() || option?.code?.trim() || value
}

const nameAndCode = (name: string, code: string) => {
  const cleanName = name?.trim() || ''
  const cleanCode = code?.trim() || ''
  return cleanName && cleanCode && cleanName !== cleanCode ? `${cleanName} - ${cleanCode}` : cleanName || cleanCode
}

const codeFromDisplayValue = (value: string, options?: Array<{ code: string; name: string }>) => {
  const match = options?.find(option => option.name?.trim().toLowerCase() === value.trim().toLowerCase() || option.code?.trim().toLowerCase() === value.trim().toLowerCase())
  if (match) return match.code
  return value.includes(' - ') ? value.split(' - ').at(-1)?.trim() || value : value
}
const nameFromDisplayValue = (value: string) => value.includes(' - ') ? value.slice(0, value.lastIndexOf(' - ')).trim() : value
const dateInputValue = (value: string) => {
  const trimmed = value.trim()
  if (!trimmed) return ''
  // SAP dates are displayed as `26 Oct 2026`. Parsing that as a local Date and
  // then converting it to ISO moves it to the previous day in UTC+ timezones.
  const displayDate = trimmed.match(/^(\d{1,2})[-\s]+([A-Za-z]{3,9})[-\s]+(\d{4})$/)
  if (displayDate) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(displayDate[2].slice(0, 3).toLowerCase()) + 1
    if (month) return validCalendarIso(Number(displayDate[3]), month, Number(displayDate[1]))
  }
  const slashOrDotDate = trimmed.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/)
  if (slashOrDotDate) {
    const first = Number(slashOrDotDate[1])
    const second = Number(slashOrDotDate[2])
    const year = Number(slashOrDotDate[3])
    const dmy = validCalendarIso(year, second, first)
    if (dmy) return dmy
    if (second > 12 && first >= 1 && first <= 12) {
      return validCalendarIso(year, first, second)
    }
    return ''
  }
  // Preserve calendar dates in ISO strings, including timestamps, without
  // applying the browser's local timezone.
  const isoDate = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/)
  if (isoDate) return validCalendarIso(Number(isoDate[1]), Number(isoDate[2]), Number(isoDate[3]))
  const sapDate = trimmed.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/)
  const parsed = sapDate ? new Date(Number(sapDate[1])) : new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) return ''
  return `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, '0')}-${String(parsed.getUTCDate()).padStart(2, '0')}`
}

const projectStageName = (value: string) => {
  const stages = [
    { code: 'P001', name: 'In Planning' },
    { code: 'P002', name: 'Contract Preparation' },
    { code: 'P003', name: 'In Execution' },
    { code: 'P004', name: 'Completed' },
    { code: 'P005', name: 'Closed' },
  ]
  const normalizedValue = value.trim().toLowerCase()
  const stage = stages.find(item => item.code.toLowerCase() === normalizedValue || item.name.toLowerCase() === normalizedValue)
  return stage?.name || value || '-'
}

const yesNoOptions = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }]
const projectTypeOptions = [
  { value: 'Capex', label: 'Capex Project' },
  { value: 'Fixed-Bid', label: 'Fixed Price / Milestone Based' },
  { value: 'Managed-TM', label: 'Managed Time & Material' },
  { value: 'Overhead', label: 'Overhead Project' },
  { value: 'Periodic', label: 'Recurring Billing (Periodic Billing)' },
  { value: 'TM', label: 'Time & Material' },
]
const sowStatusOptions = ['Available', 'Expired', 'Not Available', 'Renewed'].map(value => ({ value, label: value }))
const projectStageOptions = [
  { value: 'P001', label: 'In Planning' },
  { value: 'P002', label: 'Contract Preparation' },
  { value: 'P003', label: 'In Execution' },
  { value: 'P004', label: 'Completed' },
  { value: 'P005', label: 'Closed' },
]
const yesNoValue = (value: string) => ['YES', 'Y', 'X', 'TRUE', '1'].includes(value.trim().toUpperCase()) ? 'Yes' : 'No'

function withMasterDataNames(workspace: ProjectWorkspaceResponse, masterData: ProjectMasterData, workforce: WorkforcePerson[]): ProjectWorkspaceResponse {
  const project = workspace.project
  const customerCode = project.customerCode.match(/\(([^()]+)\)$/)?.[1] || codeFromDisplayValue(project.customerCode)
  const customerValue = (customerCode || project.customer).trim().toLowerCase()
  const customer = masterData.customers.find(item => item.code?.trim().toLowerCase() === customerValue || item.name?.trim().toLowerCase() === customerValue)
  const managerValue = (project.projectManagerExternalId || project.manager).trim().toLowerCase()
  const manager = workforce.find(item => item.personExternalId?.trim().toLowerCase() === managerValue || item.personFullName?.trim().toLowerCase() === managerValue || item.person?.trim().toLowerCase() === managerValue)
  return {
    ...workspace,
    project: {
      ...project,
      customer: nameAndCode(customer?.name || project.customer, customer?.code || customerCode),
      manager: manager?.personFullName || nameFromDisplayValue(project.manager),
      category: masterName(masterData.projectCategories, project.category),
      contractingCompanyCode: masterName(masterData.companyCodes, project.contractingCompanyCode),
      projectNature: masterName(masterData.projectNatures, project.projectNature),
      billability: masterName(masterData.billability, project.billability),
      costCenter: masterName(masterData.costCenters, project.costCenter),
      profitCenter: masterName(masterData.profitCenters, project.profitCenter),
      buName: masterName(masterData.profitCenterGroups, project.buName),
      orgId: masterDisplayName(masterData.orgIds, project.orgId),
      currency: masterName(masterData.currencies, project.currency),
      customerCode: customer?.code || customerCode,
      customerGroup: masterName(masterData.customerGroups, project.customerGroup),
      projectManagerExternalId: project.projectManagerExternalId || manager?.personExternalId || '',
    },
  }
}

export type SelectedWorkPackage = {
  projectId: string
  internalProject?: boolean
  projectName?: string
  companyCode?: string
  costCenter?: string
  customerCode?: string
  currency: string
  projectStage?: string
  id: string
  wbsElementExternalID?: string
  name: string
  description?: string
  blockedFunctions?: string
  type: string
  startDate?: string
  endDate?: string
  unitId?: string
  unitQuantity?: string
}

type CreatedWorkPackage = Pick<ProjectWorkspaceResponse['workPackages'][number], 'id' | 'name' | 'description' | 'type' | 'startDate' | 'endDate'> & { unitId: string; unitQuantity: string }

type ProjectIntent = {
  id: string
  epoch: number
  active: boolean
  until: number
  context: ReturnType<typeof projectService.getWorkspaceContext>
  packages?: BudgetPackage[]
  currency?: string
  entries?: ReturnType<typeof loadBudgetEntries>
}
let intent: ProjectIntent | undefined
function matchingIntent(id: string) {
  return intent?.id === id && intent.epoch === readGeneration() &&
    (intent.active || performance.now() < intent.until) ? intent : undefined
}

export function prefetchProjectInfo(id: string) {
  if (!id || intent?.active || matchingIntent(id)) return
  const { signal } = new AbortController()
  const job: ProjectIntent = { id, epoch: readGeneration(), active: true, until: 0,
    context: projectService.getWorkspaceContext(id, signal) }
  intent = job
  void job.context.then(async data => {
    if (!matchingIntent(id) || data.project.id !== id || !data.masterData || !Array.isArray(data.workforce)) return
    job.packages = data.workPackages
    job.currency = data.project.currency || ''
    if (job.packages.length) {
      job.entries = loadBudgetEntries(id, job.packages, job.currency, signal)
      const rows = await job.entries
      if (rows.some(([, item]) => item.revenueUnavailable)) return
    }
    // Brief click handoff only. The proxy owns long-lived freshness.
    job.until = performance.now() + 2000
  }).catch(() => { job.entries = undefined }).finally(() => {
    job.active = false
    window.setTimeout(() => { if (intent === job) intent = undefined }, 2010)
  })
}

export function ProjectWorkspace({ openingHeader, workspace: storedWorkspace, initialProjectId = '', initialTab = 'Project Information', approvalMode = false, onApprovalBack, onTabChange, onWorkspaceChange, onOpenWorkPackage, onMessage, onDirtyChange, onBillingDirtyChange }: { openingHeader?: { id: string; name: string } | null; workspace: ProjectWorkspaceResponse | null; initialProjectId?: string; initialTab?: string; approvalMode?: boolean; onApprovalBack?: () => void; onTabChange?: (tab: string) => void; onWorkspaceChange: Dispatch<SetStateAction<ProjectWorkspaceResponse | null>>; onOpenWorkPackage: (workPackage: SelectedWorkPackage) => void; onMessage: (state: DialogState) => void; onDirtyChange: (dirty: boolean) => void; onBillingDirtyChange: (dirty: boolean) => void }) {
  // Retain the last response for validation, never expose unverified editable data.
  const [readyFor, setReadyFor] = useState('')
  const workspace = initialProjectId && readyFor.toUpperCase() !== initialProjectId.trim().toUpperCase() ? null : storedWorkspace
  const [tab, setTabState] = useState(initialTab)
  const [billingDetailOpen, setBillingDetailOpen] = useState(false)
  const [editingProject, setEditingProject] = useState(false)
  const [billingDirty, setBillingDirty] = useState(false)
  const [projectDraft, setProjectDraft] = useState<ProjectWorkspaceResponse['project'] | null>(workspace?.project || null)
  const internalProject = Boolean(workspace && isInternalProject(workspace.project))
  const visibleTabs = internalProject
    ? tabs.filter(({ label }) => label !== 'Billing' && label !== 'Billing Due Dates')
    : tabs
  const billingDisabled = projectStageName(String(workspace?.project.stage || workspace?.project.status || '')).trim().toLowerCase() === 'in planning'
  const [responsibilitiesDraft, setResponsibilitiesDraft] = useState<ProjectWorkspaceResponse['responsibilities']>(workspace?.responsibilities || [])
  const [projectMasterData, setProjectMasterData] = useState<ProjectMasterData | null>(null)
  const [workforceOptions, setWorkforceOptions] = useState<WorkforcePerson[]>([])
  const [paymentTermCatalog, setPaymentTermCatalog] = useState<Array<{ value: string; label: string }>>([])
  const refreshMasterData = (manual = true) => {
    void projectService.getMasterData(manual).then(setProjectMasterData).catch(() => {
      onMessage({ type: 'error', title: 'Refresh failed', message: 'Unable to refresh master data from SAP.' })
    })
  }
  const refreshPartners = () => {
    refreshMasterData(false)
    void projectService.getWorkforce(true).then(data => setWorkforceOptions(data.workforce || [])).catch(() => {
      onMessage({ type: 'error', title: 'Refresh failed', message: 'Unable to refresh workforce data from SAP.' })
    })
  }

  const savedPaymentTerm = workspace?.project.paymentTerms || ''
  const savedPaymentTermCode = codeFromDisplayValue(savedPaymentTerm)
  const paymentTermOptions = savedPaymentTermCode
    ? [
        paymentTermCatalog.find(option => option.value === savedPaymentTermCode) ?? { value: savedPaymentTermCode, label: savedPaymentTerm },
        ...paymentTermCatalog.filter(option => option.value !== savedPaymentTermCode),
      ]
    : paymentTermCatalog
  const [savingProject, setSavingProject] = useState(false)
  const [createdWorkPackages, setCreatedWorkPackages] = useState<CreatedWorkPackage[]>([])
  const verifiedSummaries = useRef(new Map<string, WorkPackageBudgetSummary>())
  const [workPackageSummaries, setWorkPackageSummaries] = useState<Record<string, WorkPackageBudgetSummary>>({})
  const [soldRevenue, setSoldRevenue] = useState<number | undefined>()
  const [workspaceLoading, setWorkspaceLoading] = useState(Boolean(initialProjectId.trim() && !workspace))
  const contextReady = !workspaceLoading && !!readyFor && readyFor === workspace?.project.id &&
    (!initialProjectId || readyFor.toUpperCase() === initialProjectId.trim().toUpperCase())
  const [approval, setApproval] = useState<ApprovalWorkflow | null>(null)
  const [approvalWorking, setApprovalWorking] = useState(false)
  useEffect(() => { setProjectDraft(workspace?.project || null); setResponsibilitiesDraft(workspace?.responsibilities || []); setEditingProject(false); setCreatedWorkPackages([]); setWorkPackageSummaries({}); setSoldRevenue(undefined) }, [workspace?.project.id])
  useEffect(() => {
    if ((billingDisabled && tab === 'Billing') || (internalProject && (tab === 'Billing' || tab === 'Billing Due Dates'))) {
      setTabState('Project Information')
    }
    if (internalProject) {
      setBillingDetailOpen(false)
      setBillingDirty(false)
    }
  }, [billingDisabled, internalProject, tab])
  useEffect(() => {
    const projectId = workspace?.project.id
    if (!projectId || internalProject) return
    let cancelled = false
    projectService.getBilling(projectId, true).then(result => {
      const total = result.contracts.reduce((sum, contract) => sum + numeric(contract.plannedRevenue), 0)
      if (!cancelled && total > 0) setSoldRevenue(total)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [internalProject, workspace?.project.id])
  const budgetTimer = useRef<number | undefined>(undefined)
  const openingRead = useRef<ProjectIntent | undefined>(undefined)
  const budgetRead = useRef<{ epoch: number; until: number; active: boolean; promise?: Promise<void> } | null>(null)
  const [summaryVersion, setSummaryVersion] = useState(0)
  const [resolvedBudget, setResolvedBudget] = useState<typeof budgetRead.current>(null)
  useEffect(() => {
    const reset = () => {
      budgetRead.current = null
      verifiedSummaries.current.clear()
      setResolvedBudget(null)
      setSummaryVersion(version => version + 1)
    }
    window.addEventListener('cpm-budget-invalidated', reset)
    return () => window.removeEventListener('cpm-budget-invalidated', reset)
  }, [])
  const budgetAllowed = contextReady && !!projectDraft && visibleTabs.some(item => item.label === 'Budget')
  const cancelBudgetTimer = () => window.clearTimeout(budgetTimer.current)
  useEffect(() => {
    setResolvedBudget(null)
    verifiedSummaries.current.clear()
    return () => {
      cancelBudgetTimer()
      budgetRead.current = null
    }
  }, [workspace?.project.id, workspace?.project.currency, workspace?.workPackages, budgetAllowed])

  const requestBudget = (background: boolean) => {
    if (!budgetAllowed || !workspace || !workspace.workPackages.length) return
    const epoch = readGeneration()
    const previous = budgetRead.current
    if (previous?.epoch === epoch && (previous.active || previous.until > performance.now())) return previous.promise
    if (background && budgetPrefetch) return
    const job: NonNullable<typeof budgetRead.current> = { epoch, until: 0, active: true }
    budgetRead.current = job
    const preview = openingRead.current
    openingRead.current = undefined
    const shared = preview?.epoch === epoch && preview.id === workspace.project.id &&
      preview.packages === workspace.workPackages && preview.currency === (workspace.project.currency || '')
      ? preview.entries : undefined
    const pending = (shared ?? loadBudgetEntries(workspace.project.id, workspace.workPackages, workspace.project.currency || '', new AbortController().signal))
      .then(entries => {
        if (budgetRead.current !== job) return
        if (epoch !== readGeneration()) {
          setSummaryVersion(version => version + 1)
          return
        }
        if (entries.some(([, row]) => row.revenueUnavailable)) return
        job.until = performance.now() + 10000
        setResolvedBudget(job)
        setWorkPackageSummaries(Object.fromEntries([...entries, ...verifiedSummaries.current]))
      })
      .catch(error => { if (budgetRead.current === job) console.error('Budget summary load failed', error) })
      .finally(() => {
        job.active = false
        if (budgetPrefetch === pending) budgetPrefetch = undefined
      })
    job.promise = pending
    if (background) budgetPrefetch = pending
    return pending
  }
  const scheduleBudget = () => {
    cancelBudgetTimer()
    if (budgetAllowed && tab !== 'Budget') budgetTimer.current = window.setTimeout(() => requestBudget(true), 120)
  }
  useEffect(() => {
    if (!budgetAllowed) return
    requestBudget(false)
  }, [tab, budgetAllowed, workspace?.project.id, workspace?.workPackages, workspace?.project.currency, summaryVersion])
  useEffect(() => { onTabChange?.(tab) }, [tab, onTabChange])
  useEffect(() => { onDirtyChange(editingProject); return () => onDirtyChange(false) }, [editingProject, onDirtyChange])
  useEffect(() => { onBillingDirtyChange(billingDirty); return () => onBillingDirtyChange(false) }, [billingDirty, onBillingDirtyChange])
  useEffect(() => {
    const editRequest = () => openProjectEdit()
    const saveRequest = (event: Event) => {
      const onComplete = (event as CustomEvent<{ onComplete?: (saved: boolean) => void }>).detail?.onComplete
      void commitAllChanges().then(saved => onComplete?.(saved))
    }
    const cancelRequest = () => cancelProjectChanges()
    window.addEventListener('workspace-edit-click', editRequest)
    window.addEventListener('workspace-save-click', saveRequest)
    window.addEventListener('workspace-cancel-click', cancelRequest)
    return () => {
      window.removeEventListener('workspace-edit-click', editRequest)
      window.removeEventListener('workspace-save-click', saveRequest)
      window.removeEventListener('workspace-cancel-click', cancelRequest)
    }
  })
  useEffect(() => {
    const startBillingEdit = () => { setEditingProject(true); window.dispatchEvent(new CustomEvent('billing-edit-mode', { detail: true })); window.dispatchEvent(new CustomEvent('workspace-edit-mode', { detail: true })) }
    const handleBillingEditMode = (event: Event) => { if (!(event as CustomEvent<boolean>).detail) setEditingProject(false) }
    window.addEventListener('billing-request-edit', startBillingEdit)
    window.addEventListener('billing-edit-mode', handleBillingEditMode)
    return () => { window.removeEventListener('billing-request-edit', startBillingEdit); window.removeEventListener('billing-edit-mode', handleBillingEditMode) }
  }, [])
  const discardBillingDraft = () => {
    window.dispatchEvent(new Event('billing-cancel-edit'))
    window.dispatchEvent(new CustomEvent('billing-edit-mode', { detail: false }))
    window.dispatchEvent(new CustomEvent('workspace-edit-mode', { detail: false }))
    setEditingProject(false)
    setBillingDirty(false)
  }
  const setTab = (nextTab: string) => {
    if (nextTab === tab) return
    if (tab === 'Billing' && billingDirty) {
      onMessage({ type: 'warning', title: 'Warning', message: 'Data has been changed. Do you want to save?', confirmLabel: 'Yes', secondaryLabel: 'No',
        onConfirm: () => { void commitAllChanges().then(saved => { if (saved) setTabState(nextTab) }) },
        onSecondary: () => { discardBillingDraft(); setTabState(nextTab) },
      })
      return
    }
    setTabState(nextTab)
  }
  useEffect(() => {
    const targetProjectId = initialProjectId.trim() || workspace?.project.id || ''
    if (!targetProjectId) { setWorkspaceLoading(false); return }
    let cancelled = false
    const controller = new AbortController()
    setWorkspaceLoading(true)
    setReadyFor('')
    // Never install the preview in the editable workspace. The server joins
    // full packages, roles and both directories under the same read generation.
    const preview = matchingIntent(targetProjectId)
    openingRead.current = preview
    const read = () => projectService.getWorkspaceContext(targetProjectId, controller.signal)
    const context = preview ? preview.context.then(data =>
      !cancelled && preview.epoch !== readGeneration() ? read() : data) : read()
    context
      .then(({ masterData, workforce, ...nextWorkspace }) => {
        if (cancelled) return
        if (!masterData || !Array.isArray(workforce) || !Array.isArray(nextWorkspace.workPackages) ||
            !Array.isArray(nextWorkspace.responsibilities) ||
            nextWorkspace.project.id.toUpperCase() !== targetProjectId.toUpperCase()) {
          throw new Error('Incomplete workspace')
        }
        const enriched = withMasterDataNames(nextWorkspace, masterData, workforce)
        setProjectMasterData(masterData)
        setWorkforceOptions(workforce)
        setProjectDraft(enriched.project)
        setResponsibilitiesDraft(enriched.responsibilities)
        onWorkspaceChange(enriched)
        setReadyFor(nextWorkspace.project.id)
      })
      .catch(error => {
        if (!cancelled) onMessage({ type: 'error', title: 'Project fetch failed', message: error instanceof ApiError ? error.message : 'Unable to fetch project details from SAP.' })
      })
      .finally(() => { if (!cancelled) setWorkspaceLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [initialProjectId || workspace?.project.id])
  const hasProject = Boolean(projectDraft)
  useEffect(() => {
    if (!hasProject) return
    let cancelled = false
    projectService.getPaymentTermOptions().then(options => {
      if (!cancelled) setPaymentTermCatalog(options)
    }).catch(() => { if (!cancelled) setPaymentTermCatalog([]) })
    return () => { cancelled = true }
  }, [hasProject])
  useEffect(() => {
    if (!approvalMode) { setApproval(null); return }
    const projectId = initialProjectId.trim() || workspace?.project.id || ''
    if (!projectId) { setApproval(null); return }
    projectService.getApproval(projectId).then(result => setApproval(result.approval)).catch(error => {
      setApproval(null)
      if (approvalMode) onMessage({ type: 'error', title: 'Approval details failed', message: error instanceof ApiError ? error.message : 'Unable to load approval details.' })
    })
  }, [approvalMode, initialProjectId, workspace?.project.id])
  const changeProjectField = (key: keyof ProjectWorkspaceResponse['project'], value: string) => setProjectDraft(current => {
    if (!current || !canEditProjectFieldAtStage(savedStage, key)) return current
    if (key === 'customerGroup') return { ...current, customerGroup: value }
    if (key === 'buName') return { ...current, buName: value, profitCenter: '', costCenter: '', orgId: '' }
    if (key === 'profitCenter') return { ...current, profitCenter: value }
    if (key === 'costCenter') {
      const selected = projectMasterData?.costCenters.find(item => item.code === value)
      const mappedOrg = projectMasterData?.orgIds.find(item => item.code === selected?.orgId)
      return { ...current, costCenter: value, orgId: mappedOrg?.name || mappedOrg?.code || selected?.orgId || '' }
    }
    if (key === 'contractingCompanyCode') {
      const company = projectMasterData?.companyCodes.find(item => item.code === value)
      return { ...current, contractingCompanyCode: value, currency: company?.currency || current.currency }
    }
    return { ...current, [key]: value }
  })
  const savedStage = workspace?.project.stage || workspace?.project.status || ''
  const responsibilityStage = codeFromDisplayValue(savedStage).trim().toLowerCase()
  const responsibilitiesPlanning = ['p001', 'in planning', 'planning'].includes(responsibilityStage)
  const responsibilitiesLocked = !responsibilitiesPlanning
  const removeProjectResponsibility = (roleId: string) => {
    if (internalProject || !editingProject || !responsibilitiesPlanning || !isRemovablePlanningRole(roleId)) return
    setResponsibilitiesDraft(current => current.filter(item => item.roleId.trim().toUpperCase() !== roleId.trim().toUpperCase()))
  }
  const changeProjectResponsibility = (roleId: string, workerId: string) => {
    if (responsibilitiesLocked || (responsibilitiesPlanning && isPlanningResponsibilityLocked(roleId))) return
    const partner = projectMasterData?.businessPartners.find(item => item.id === workerId)
    const person = workforceOptions.find(item => item.person === workerId || item.personExternalId === workerId)
    setResponsibilitiesDraft(current => {
      const existingIndex = current.findIndex(item => item.roleId.trim().toLowerCase() === roleId.trim().toLowerCase())
      if (existingIndex >= 0) return current.map((item, itemIndex) => itemIndex === existingIndex
        ? { ...item, workerId, workerName: partner?.name || person?.personFullName || workerId }
        : item)
      const roleName = projectMasterData?.roles.find(role => role.code === roleId)?.name
        || STANDARD_PROJECT_RESPONSIBILITY_ROLES.find(role => role.roleId.toLowerCase() === roleId.toLowerCase())?.roleName || roleId
      return [...current, { roleId, roleName, workerId, workerName: partner?.name || person?.personFullName || workerId, email: person?.defaultEmailAddress || '' }]
    })
  }
  const persistProjectChanges = async (): Promise<'saved' | 'unchanged' | 'failed'> => {
    if (!workspace || !projectDraft) return 'failed'
    setSavingProject(true)
    try {
      const normalize = (project: ProjectWorkspaceResponse['project']) => ({
        ...project,
        contractingCompanyCode: codeFromDisplayValue(project.contractingCompanyCode),
        projectNature: codeFromDisplayValue(project.projectNature),
        billability: codeFromDisplayValue(project.billability),
        category: codeFromDisplayValue(project.category),
        costCenter: codeFromDisplayValue(project.costCenter),
        profitCenter: codeFromDisplayValue(project.profitCenter),
        orgId: codeFromDisplayValue(project.orgId, projectMasterData?.orgIds),
        currency: codeFromDisplayValue(project.currency),
        customerGroup: codeFromDisplayValue(project.customerGroup),
        stage: codeFromDisplayValue(project.stage || project.status),
        startDate: dateInputValue(project.startDate),
        endDate: dateInputValue(project.endDate),
        publicProject: project.publicProject,
        useProjectBilling: yesNoValue(project.useProjectBilling),
        restrictTimePosting: yesNoValue(project.restrictTimePosting),
      })
      const current = normalize(projectDraft)
      const original = normalize(workspace.project)
      const editableKeys: Array<keyof typeof current> = [
        'name', 'description', 'stage', 'category', 'typeOfProject', 'currency', 'startDate', 'endDate',
        'projectManagerExternalId', 'customerCode', 'endCustomer', 'paymentTerms', 'profitCenter',
        'publicProject', 'restrictTimePosting', 'billability', 'expenseBookingAllowed',
        'overtimeAllowed', 'projectBillableDailyHours', 'sowStatus', 'contractingCompanyCode', 'customerGroup', 'projectNature',
      ]
      const updatePayload = Object.fromEntries(editableKeys
        .filter(key => canEditProjectFieldAtStage(savedStage, key) && String(current[key] ?? '') !== String(original[key] ?? ''))
        .map(key => [key, current[key]])) as Partial<ProjectWorkspaceResponse['project']>
      const draftRoleIds = new Set(responsibilitiesDraft.map(item => item.roleId.trim().toUpperCase()))
      const removedRoles = !internalProject && responsibilitiesPlanning
        ? workspace.responsibilities.filter(item => item.workerId && isRemovablePlanningRole(item.roleId) && !draftRoleIds.has(item.roleId.trim().toUpperCase()))
        : []
      for (const item of removedRoles) {
        await projectService.removeProjectResponsibility(workspace.project.id, item.roleId)
      }
      if (Object.keys(updatePayload).length) await projectService.updateProject(workspace.project.id, updatePayload)
      const originalResponsibilities = new Map(workspace.responsibilities.map(item => [item.roleId.trim().toLowerCase(), item.workerId]))
      const changedResponsibilities = responsibilitiesDraft.filter(item => !responsibilitiesLocked && (!responsibilitiesPlanning || !isPlanningResponsibilityLocked(item.roleId)) && originalResponsibilities.get(item.roleId.trim().toLowerCase()) !== item.workerId)
      const existingRoleChanges = changedResponsibilities.filter(item => originalResponsibilities.has(item.roleId.trim().toLowerCase()))
      const newRoleAssignments = changedResponsibilities.filter(item => !originalResponsibilities.has(item.roleId.trim().toLowerCase()))
      const roleResults = await Promise.allSettled([
        ...existingRoleChanges.map(item => projectService.updateProjectResponsibility(workspace.project.id, item.roleId, item.workerId)),
        ...(newRoleAssignments.length ? [projectService.retryResponsibilities(workspace.project.id, newRoleAssignments.map(item => ({ projectRoleId: item.roleId, businessPartnerId: item.workerId, businessPartnerName: item.workerName })))] : []),
      ])
      const refreshedWorkspace = await projectService.getWorkspace(workspace.project.id)
      const normalizedWorkspace = projectMasterData
        ? withMasterDataNames(refreshedWorkspace, projectMasterData, workforceOptions)
        : refreshedWorkspace
      onWorkspaceChange(normalizedWorkspace)
      setProjectDraft(normalizedWorkspace.project)
      setResponsibilitiesDraft(normalizedWorkspace.responsibilities)
      const failedRoleNames = existingRoleChanges.filter((_, index) => roleResults[index].status === 'rejected').map(item => item.roleName)
      if (newRoleAssignments.length && roleResults[existingRoleChanges.length]?.status === 'rejected') failedRoleNames.push(...newRoleAssignments.map(item => item.roleName))
      if (failedRoleNames.length) {
        onMessage({ type: 'warning', title: 'Project updated with responsibility errors', message: `Project details were saved, but these responsibility updates failed: ${failedRoleNames.join(', ')}.` })
      } else if (!Object.keys(updatePayload).length && !changedResponsibilities.length && !removedRoles.length) {
        return 'unchanged'
      }
      return failedRoleNames.length === 0 ? 'saved' : 'failed'
    } catch (error) {
      onMessage({ type: 'error', title: 'Project update failed', message: error instanceof ApiError ? error.message : 'Unable to update project details in SAP.' })
      return 'failed'
    } finally {
      setSavingProject(false)
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    const update = (event: Event) => {
      const { projectId, workPackageId, refreshed } = (event as CustomEvent<{ projectId: string; workPackageId: string; refreshed: WorkPackageDemandDetailsResponse }>).detail
      const pkg = workspace?.workPackages.find(row => row.id === workPackageId)
      if (!workspace || workspace.project.id !== projectId || !pkg) return
      void fetchWorkPackageBudgetSummary(projectId, pkg, workspace.project.currency || '', controller.signal, refreshed)
        .then(summary => { if (!controller.signal.aborted) {
          verifiedSummaries.current.set(workPackageId, summary)
          setWorkPackageSummaries(prev => ({ ...prev, [workPackageId]: summary }))
        } })
        .catch(() => { if (!controller.signal.aborted) onMessage({ type: 'warning', title: 'Budget refresh failed', message: 'Reopen the project to check the saved amounts.' }) })
    }
    window.addEventListener('verified-work-package', update)
    return () => { controller.abort(); window.removeEventListener('verified-work-package', update) }
  }, [workspace])
  const saveLock = useRef(false)
  const commitAllChanges = async () => {
    if (!contextReady || saveLock.current) return false
    saveLock.current = true
    try { return await commitOnce() } finally { saveLock.current = false }
  }
  const commitOnce = async () => {
    const childSaves: Array<{ save: () => Promise<boolean | void>; validate?: () => string | DialogState | null }> = []
    const childDirtyChecks: Array<() => boolean> = []
    window.dispatchEvent(new CustomEvent<WorkspaceDirtyRequest>('workspace-dirty-request', { detail: { register: check => childDirtyChecks.push(check) } }))
    const childChangesPending = childDirtyChecks.some(check => check())
    const warnings = new Set<string>()
    window.dispatchEvent(new CustomEvent<WorkspaceSaveRequest>('workspace-save-request', {
      detail: { register: (save, validate) => childSaves.push({ save, validate }), warn: message => warnings.add(message) },
    }))
    const validationError = childSaves.map(item => item.validate?.()).find(Boolean)
    if (validationError) {
      onMessage(typeof validationError === 'string'
        ? { type: 'error', title: 'Some changes cannot be saved', message: validationError }
        : validationError)
      return false
    }
    setSavingProject(true)
    let childChangesSaved = false
    for (const item of childSaves) {
      try { if (await item.save() === true) childChangesSaved = true }
      catch (reason) {
        setSavingProject(false)
        if (reason instanceof Error && reason.name === 'SapReadbackWarning') {
          onMessage({ type: 'warning', title: 'Check saved work package', message: reason.message })
          return false
        }
        onMessage({ type: 'error', title: 'Some changes need attention', message: reason instanceof Error ? reason.message : 'One or more project sections could not be saved. Your edit session is still open.' })
        return false
      }
    }
    const projectSave = await persistProjectChanges()
    if (projectSave === 'failed') return false
    if (warnings.size) onMessage({
      type: 'warning', title: 'Billing save results', message: '',
      messages: [...Array.from(warnings, text => ({ type: 'warning' as const, text })), { type: 'success', text: 'Your changes were saved to SAP.' }],
    })
    else if (projectSave === 'saved' || childChangesSaved || childChangesPending) onMessage({ type: 'success', title: 'Project changes saved', message: 'Your changes were saved to SAP.' })
    else onMessage({ type: 'info', title: 'No changes to save', message: 'No changes were found.' })
    setEditingProject(false)
    window.dispatchEvent(new CustomEvent('billing-edit-mode', { detail: false }))
    window.dispatchEvent(new CustomEvent('workspace-edit-mode', { detail: false }))
    setBillingDirty(false)
    return true
  }
  const saveProjectChanges = () => { void commitAllChanges() }
  const discardProjectChanges = () => { setProjectDraft(workspace?.project || null); setResponsibilitiesDraft(workspace?.responsibilities || []); setEditingProject(false); window.dispatchEvent(new Event('billing-cancel-edit')); window.dispatchEvent(new CustomEvent('billing-edit-mode', { detail: false })); window.dispatchEvent(new CustomEvent('workspace-edit-mode', { detail: false })) }
  const cancelProjectChanges = () => {
    const childChecks: Array<() => boolean> = []
    window.dispatchEvent(new CustomEvent<WorkspaceDirtyRequest>('workspace-dirty-request', { detail: { register: check => childChecks.push(check) } }))
    const projectValues = (project: ProjectWorkspaceResponse['project']) => {
      const normalized = {
        ...project,
        contractingCompanyCode: codeFromDisplayValue(project.contractingCompanyCode),
        projectNature: codeFromDisplayValue(project.projectNature),
        billability: codeFromDisplayValue(project.billability),
        category: codeFromDisplayValue(project.category),
        currency: codeFromDisplayValue(project.currency),
        customerGroup: codeFromDisplayValue(project.customerGroup),
        stage: codeFromDisplayValue(project.stage || project.status),
        startDate: dateInputValue(project.startDate),
        endDate: dateInputValue(project.endDate),
        publicProject: yesNoValue(project.publicProject),
        useProjectBilling: yesNoValue(project.useProjectBilling),
        restrictTimePosting: yesNoValue(project.restrictTimePosting),
      }
      return ['name', 'description', 'stage', 'category', 'typeOfProject', 'currency', 'startDate', 'endDate', 'projectManagerExternalId', 'customerCode', 'endCustomer', 'paymentTerms', 'profitCenter', 'publicProject', 'restrictTimePosting', 'billability', 'expenseBookingAllowed', 'overtimeAllowed', 'projectBillableDailyHours', 'sowStatus', 'contractingCompanyCode', 'customerGroup', 'projectNature']
        .map(key => String(normalized[key as keyof typeof normalized] ?? '')).join('\u0000')
    }
    const projectChanged = Boolean(projectDraft && workspace && projectValues(projectDraft) !== projectValues(workspace.project))
    const responsibilityValues = (items: ProjectWorkspaceResponse['responsibilities']) => items.map(item => `${item.roleId}\u0000${item.workerId}`).sort().join('\u0001')
    const responsibilitiesChanged = Boolean(workspace && responsibilityValues(responsibilitiesDraft) !== responsibilityValues(workspace.responsibilities))
    if (!projectChanged && !responsibilitiesChanged && !childChecks.some(check => check())) {
      discardProjectChanges()
      return
    }
    onMessage({ type: 'warning', title: 'Discard project changes?', message: 'Your unsaved changes will be discarded. Do you want to continue?', confirmLabel: 'Discard', onConfirm: discardProjectChanges })
  }
  const openProjectEdit = () => { if (!contextReady) return; setEditingProject(true); window.dispatchEvent(new CustomEvent('billing-edit-mode', { detail: true })); window.dispatchEvent(new CustomEvent('workspace-edit-mode', { detail: true })) }
  const takeApprovalAction = (action: 'approve' | 'reject') => {
    if (!workspace || !approval?.canAct) return
    onMessage({ type: 'warning', title: `${action === 'approve' ? 'Approve' : 'Reject'} project?`, message: `Confirm that you want to ${action} this project at Level ${approval.userLevel}.`, confirmLabel: action === 'approve' ? 'Approve' : 'Reject', onConfirm: () => { setApprovalWorking(true); projectService.actOnApproval(workspace.project.id, action).then(next => { setApproval(next); onMessage({ type: action === 'approve' ? 'success' : 'info', title: action === 'approve' ? 'Project approved' : 'Project rejected', message: `Your Level ${next.userLevel} decision was recorded.` }) }).catch(error => onMessage({ type: 'error', title: 'Approval action failed', message: error instanceof ApiError ? error.message : 'Unable to update approval.' })).finally(() => setApprovalWorking(false)) } })
  }
  const [revealed, setRevealed] = useState('')
  const opening = !!initialProjectId && !approvalMode && tab === 'Project Information' && revealed !== initialProjectId
  const ready = contextReady && !!projectDraft && (!workspace?.workPackages.length || !!resolvedBudget)
  useEffect(() => {
    if (!opening) return
    if (ready) { setRevealed(initialProjectId); return }
    const timer = window.setTimeout(() => {
      setRevealed(initialProjectId)
      setWorkspaceLoading(false)
    }, 15000)
    return () => window.clearTimeout(timer)
  }, [opening, ready, initialProjectId])
  if (opening && !ready && (workspaceLoading || workspace)) {
    return <div className="workspace-content"><div className="card empty workspace-loading-card" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading project data from SAP...</span></div></div>
  }
  const hasWorkPackageTotals = Object.keys(workPackageSummaries).length > 0
  const workPackageTotals = Object.values(workPackageSummaries).reduce((totals, item) => ({ effort: totals.effort + item.effort, cost: totals.cost + item.cost, revenue: totals.revenue + item.revenue }), { effort: 0, cost: 0, revenue: 0 })
    return <div className={billingDetailOpen ? "workspace-billing-item-detail-mode" : ""}><div className="breadcrumb">Project Management / {approvalMode ? 'Approvals / Project Details' : 'Project Workspace'}</div>{workspaceLoading && !workspace && openingHeader && (
      <div className="sap-project-details"><div className="sap-project-header-panel">
        <div className="sap-project-headline-row">
          <h1 className="sap-project-title">{openingHeader.name || 'Project Details'} ({openingHeader.id})</h1>
        </div>
      </div></div>
    )}{workspace && projectDraft && <ProjectDetails data={{ ...workspace, project: projectDraft }} summaryPending={!contextReady || (!!workspace.workPackages.length && !resolvedBudget)} plannedSummary={hasWorkPackageTotals ? workPackageTotals : undefined} soldRevenueOverride={soldRevenue} hideRevenue={internalProject} editing={false} onChange={() => undefined} />}<div className="tabs workspace-tabs" role="tablist" aria-label="Project workspace sections">{visibleTabs.map(({ label, icon }) => {
      const disabled = label === 'Billing' && billingDisabled
      return <button key={label} type="button" className={`tab workspace-tab ${tab === label && !disabled ? 'active' : ''} ${disabled ? 'disabled' : ''}`} {...(label === 'Budget' && !disabled ? { onMouseEnter: scheduleBudget, onMouseLeave: cancelBudgetTimer, onFocus: scheduleBudget, onBlur: cancelBudgetTimer } : {})} onClick={() => { cancelBudgetTimer(); if (!disabled) { if (label === 'Budget') requestBudget(false); setTab(label) } }} role="tab" aria-selected={tab === label && !disabled} aria-disabled={disabled} disabled={disabled}><WorkspaceTabIcon name={icon} />{label}</button>
    })}</div><div className="workspace-content">{!workspace || !projectDraft ? workspaceLoading ? <div className="card empty workspace-loading-card" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading project data from SAP...</span></div> : <div className="card empty">Select a project from <strong>Project Overview</strong> to view its SAP data.</div> : <>{workspace && projectDraft && <div style={{ display: tab === 'Project Information' ? 'contents' : 'none' }}><FullProjectDetails refreshOptions={() => refreshMasterData(false)} refreshPaymentTerms={() => {
      void projectService.getPaymentTermOptions().then(setPaymentTermCatalog).catch(() => {
        onMessage({ type: 'error', title: 'Refresh failed', message: 'Unable to refresh payment terms from SAP.' })
      })
    }} project={projectDraft} savedStage={workspace.project.stage || workspace.project.status} masterData={projectMasterData} workforce={workforceOptions} paymentTermOptions={paymentTermOptions} editing={editingProject} onChange={changeProjectField} /><ProjectDescription value={projectDraft.description} editing={editingProject && canEditProjectFieldAtStage(savedStage, 'description')} onChange={value => changeProjectField('description', value)} /><ProjectResponsibilities onRemove={internalProject ? undefined : removeProjectResponsibility} refreshOptions={refreshPartners} key={`${workspace.project.id}-${editingProject}`} planning={responsibilitiesPlanning} roles={projectMasterData?.roles} items={responsibilitiesDraft} editing={editingProject && !responsibilitiesLocked} locked={responsibilitiesLocked} partners={projectMasterData?.businessPartners || []} workforce={workforceOptions} onPartnerChange={changeProjectResponsibility} />{approval && <ApprovalHierarchy approval={approval} working={approvalWorking} onAction={takeApprovalAction} onBack={() => onApprovalBack?.()} showActions={approvalMode} />}</div>}<div style={{ display: tab === 'Budget' ? 'contents' : 'none' }}><WorkPackages internalProject={isInternalProject(workspace.project)} onOpen={workPackage => onOpenWorkPackage({ ...workPackage, projectName: workspace.project.name, internalProject: isInternalProject(workspace.project) })} onMessage={onMessage} existing={workspace.workPackages} created={createdWorkPackages} setCreated={setCreatedWorkPackages} projectId={workspace.project.id} projectCurrency={codeFromDisplayValue(projectDraft.currency)} projectCompanyCode={codeFromDisplayValue(projectDraft.contractingCompanyCode)} projectCostCenter={codeFromDisplayValue(projectDraft.costCenter)} projectContext={{ name: projectDraft.name, customer: projectDraft.customer, manager: projectDraft.manager, status: projectDraft.status, stage: projectDraft.stage, startDate: projectDraft.startDate, endDate: projectDraft.endDate, blockedFunctions: projectDraft.blockedFunctions, customerCode: projectDraft.customerCode }} serviceUnits={projectMasterData?.serviceUnits || []} masterData={projectMasterData} onMasterDataChange={setProjectMasterData} editingMode={editingProject} budgetSummaries={workPackageSummaries} onBudgetSummariesChange={setWorkPackageSummaries} onWorkPackagesChange={workPackages => onWorkspaceChange(workspace ? { ...workspace, workPackages } : null)} /></div>{!internalProject && <><div style={{ display: tab === 'Billing' ? 'contents' : 'none' }}><Billing active={tab === 'Billing'} workPackages={workspace.workPackages} createdWorkPackages={createdWorkPackages} projectId={workspace.project.id} projectName={projectDraft.name} projectStage={projectDraft.stage} salesOrganization={codeFromDisplayValue(projectDraft.contractingCompanyCode)} projectCurrency={codeFromDisplayValue(projectDraft.currency)} projectProfitCenter={projectDraft.profitCenter} serviceOptions={[...(projectMasterData?.teamRoles || []), ...(projectMasterData?.additionalResourceTypes || []), ...(projectMasterData?.serviceUnits || [])]} budgetSummaries={workPackageSummaries} onMessage={onMessage} onBillingDirtyChange={setBillingDirty} onDetailPageChange={setBillingDetailOpen} onWorkPackagesChange={workPackages => onWorkspaceChange({ ...workspace, workPackages })} /></div><div style={{ display: tab === 'Billing Due Dates' ? 'contents' : 'none' }}><BillingDueDates projectId={workspace.project.id} projectName={projectDraft.name} projectCurrency={codeFromDisplayValue(projectDraft.currency)} projectStartDate={dateInputValue(projectDraft.startDate)} projectEndDate={dateInputValue(projectDraft.endDate)} workPackages={workspace.workPackages} active={tab === 'Billing Due Dates' && !billingDetailOpen} editing={editingProject} /></div></>}{tab === 'Attachments' && <ProjectAttachments key={workspace.project.id} projectId={workspace.project.id} canEdit={editingProject && !approvalMode} onMessage={onMessage} />}</>}</div>{workspace && !approvalMode && <div className="project-bottom-actions workspace-global-actions">{editingProject ? <><button className="primary" type="button" disabled={!contextReady || savingProject} onClick={saveProjectChanges}>{savingProject ? 'Saving...' : 'Save'}</button><button className="secondary" type="button" onClick={cancelProjectChanges} disabled={savingProject}>Cancel</button></> : <button className="primary" type="button" disabled={!contextReady} onClick={openProjectEdit}>Edit</button>}</div>}</div>
}

function ApprovalHierarchy({ approval, working, onAction, onBack, showActions = true }: { approval: ApprovalWorkflow; working: boolean; onAction: (action: 'approve' | 'reject') => void; onBack: () => void; showActions?: boolean }) {
  const statusLabel = (status: ApprovalWorkflow['levels'][number]['status']) => status === 'pending' ? 'Pending Approval' : status === 'not_started' ? 'Not Started' : status === 'approved' ? 'Approved' : 'Rejected'
  const compactStatus = approval.canAct && !approval.completed
    ? <button className="primary approval-compact-action" type="button" disabled={working} onClick={() => onAction('approve')}>{working ? 'Approving...' : 'Approve'}</button>
    : approval.userState === 'already_approved' || approval.userState === 'fully_approved'
      ? <button className="approval-approved-button approval-compact-action" type="button" disabled>âœ“ Approved</button>
      : approval.userState === 'waiting_on_earlier_level'
        ? <span className="approval-waiting-badge"><b>Previous level pending</b><small>Wait for approval</small></span>
        : approval.rejected
          ? <span className="approval-rejected-badge">Workflow rejected</span>
          : null
  return <section className="card approval-card approval-decision-card">
    <h2>Approval Status Flow</h2>
    <div className="approval-flow-track">{approval.levels.map((level, index) => <article className={`approval-flow-step ${level.status}`} key={`${level.level}-${level.roleId}`}><div className="approval-flow-connector" aria-hidden="true" /><span className="approval-flow-dot" aria-hidden="true">{level.status === 'approved' ? 'âœ“' : level.status === 'rejected' ? 'Ã—' : ''}</span><small>LEVEL {level.level}</small><strong>{level.roleName || level.roleId || '-'}</strong><a>{level.businessPartnerName || level.businessPartnerId || 'Unassigned'}</a><em>{statusLabel(level.status)}</em>{index === approval.userLevel - 1 && <b className="approval-you-badge">You</b>}</article>)}</div>
    <div className="approval-stage-actions">
      <div className="approval-current-stage"><span>Current Stage</span><strong>{approval.userState === 'waiting_on_earlier_level' ? `Waiting on Earlier Level â€” ${approval.currentStage}` : approval.currentStage}</strong></div>
      {showActions ? <div className="project-bottom-actions approval-actions"><button className="secondary" type="button" disabled={working} onClick={onBack}>â† Go Back (decide later)</button>{approval.canAct && !approval.completed ? <><button className="danger" type="button" disabled={working} onClick={() => onAction('reject')}>Reject</button><button className="primary" type="button" disabled={working} onClick={() => onAction('approve')}>Approve</button></> : (approval.userState === 'already_approved' || approval.userState === 'fully_approved') && <button className="approval-approved-button" type="button" disabled>âœ“ Approved</button>}</div> : <div className="approval-compact-control">{compactStatus}</div>}
    </div>
  </section>
}

type ProjectFieldKey = keyof ProjectWorkspaceResponse['project']
const projectPlanningFields = new Set<ProjectFieldKey>([
  'name', 'projectNature', 'billability', 'projectManagerExternalId', 'category', 'typeOfProject',
  'expenseBookingAllowed', 'overtimeAllowed', 'projectBillableDailyHours', 'paymentTerms',
  'sowStatus', 'endCustomer', 'publicProject', 'restrictTimePosting',
])

function canEditProjectFieldAtStage(stage: string, field: ProjectFieldKey) {
  const normalized = projectStageName(stage.trim()).trim().toLowerCase()
  const planning = normalized === 'in planning' || normalized === 'planning'
  const preparing = normalized === 'contract preparation'
  const executing = normalized === 'in execution'
  const completed = normalized === 'completed'
  if (field === 'currency' || field === 'startDate') return planning || preparing
  if (field === 'endDate') return planning || preparing || executing
  if (field === 'stage' || field === 'description') return planning || preparing || executing || completed
  return planning && projectPlanningFields.has(field)
}

type ProjectDetailField = { label: string; key: ProjectFieldKey; value: string; displayValue?: string; options?: Array<{ value: string; label: string }>; type?: string; readOnly?: boolean; onSelect?: (value: string) => void }

function DetailsSection({ title, refreshOptions, refreshPaymentTerms, fields, editing, canEdit, onChange }: { refreshOptions: () => void; refreshPaymentTerms: () => void; title: string; fields: ProjectDetailField[]; editing: boolean; canEdit: (key: ProjectFieldKey) => boolean; onChange: (key: ProjectFieldKey, value: string) => void }) {
  return <section className="card full-project-details workspace-detail-section"><div className="card-header"><h2>{title}</h2></div><div className="form-grid">{fields.map(field => {
    const editable = editing && !field.readOnly && canEdit(field.key)
    const selectedValue = field.options ? codeFromDisplayValue(field.value) : field.value
    const dropdownOptions = field.options ? [...field.options] : []
    if (field.key !== 'stage' && selectedValue && !dropdownOptions.some(option => option.value === selectedValue)) dropdownOptions.unshift({ value: selectedValue, label: field.displayValue || field.value })
    return <div className="field" key={field.label}>
      <label>{field.label}</label>
      {editable && field.options ? <GlassDropdown onOpen={field.key === 'paymentTerms' ? refreshPaymentTerms : refreshOptions} value={selectedValue} selectedLabel={field.key === 'stage' ? field.displayValue || field.value : undefined} options={dropdownOptions} placeholder={`Select ${field.label}`} searchPlaceholder={`Search ${field.label.toLowerCase()}...`} onChange={value => field.onSelect ? field.onSelect(value) : onChange(field.key, value)} /> : editable && field.type === 'textarea' ? <textarea className="project-editable-input" value={field.value} onChange={event => onChange(field.key, event.target.value)} /> : <input type={editable ? field.type || 'text' : 'text'} readOnly={!editable} className={editable ? 'project-editable-input' : ''} value={editable ? (field.type === 'date' ? dateInputValue(field.value) : field.value) : (field.displayValue ?? field.value) || '-'} onChange={event => onChange(field.key, event.target.value)} />}
    </div>
  })}</div></section>
}

function FullProjectDetails({ project, refreshOptions, refreshPaymentTerms, savedStage, masterData, workforce, paymentTermOptions, editing, onChange }: { refreshOptions: () => void; refreshPaymentTerms: () => void; project: ProjectWorkspaceResponse['project']; savedStage: string; masterData: ProjectMasterData | null; workforce: WorkforcePerson[]; paymentTermOptions: Array<{ value: string; label: string }>; editing: boolean; onChange: (key: ProjectFieldKey, value: string) => void }) {
  const internal = isInternalProject(project)
  const canEdit = (key: ProjectFieldKey) => canEditProjectFieldAtStage(savedStage, key)
  const options = (items: Array<{ code: string; name: string }> | undefined) => (items || []).map(item => ({ value: item.code, label: item.name || item.code }))
  const projectTypeName = projectTypeOptions.find(item => item.value === project.typeOfProject)?.label || project.typeOfProject
  const paymentTermsName = paymentTermOptions.find(item => item.value === codeFromDisplayValue(project.paymentTerms))?.label || project.paymentTerms
  const configuredStages = [...projectStageOptions, ...(masterData?.projectStages || []).map(item => ({ value: item.code, label: item.name }))]
    .filter((item, index, all) => all.findIndex(candidate => candidate.value === item.value) === index)
  const currentStage = project.stage || project.status
  const normalizedStage = String(savedStage || '').trim().toLowerCase()
  const currentStageName = projectStageName(normalizedStage).trim().toLowerCase()
  const isCompleted = normalizedStage === 'p004' || normalizedStage === 'completed' || currentStageName === 'completed'
  const savedStageIndex = configuredStages.findIndex(item =>
    item.value.trim().toLowerCase() === normalizedStage || item.label.trim().toLowerCase() === currentStageName,
  )
  const availableStages = isCompleted
    ? configuredStages.filter(item => item.value === 'P003' || item.value === 'P004' || item.value === 'P005')
    : savedStageIndex >= 0 ? configuredStages.slice(savedStageIndex + 1) : []
  const eligibleStages = internal
    ? availableStages.filter(item =>
        item.value.trim().toUpperCase() !== 'P002' && item.label.trim().toLowerCase() !== 'contract preparation',
      )
    : availableStages
  const projectStages = isCompleted ? eligibleStages : eligibleStages.slice(0, 1)
  const savedHours = project.projectBillableDailyHours
  const hoursValue = PROJECT_BILLABLE_HOURS_OPTIONS.find(option => Number(option.value) === Number(savedHours))?.value ?? savedHours
  const hoursDisplay = savedHours?.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')
  const managerOptions = workforce.map(person => ({ value: person.personExternalId, label: nameAndCode(person.personFullName, person.personExternalId) }))
  if (project.projectManagerExternalId && !managerOptions.some(item => item.value === project.projectManagerExternalId)) managerOptions.push({ value: project.projectManagerExternalId, label: project.manager || project.projectManagerExternalId })
  const internalFoundationKeys: ProjectFieldKey[] = ['id', 'name', 'projectManagerExternalId', 'category', 'startDate', 'endDate', 'stage']
  const foundationFields: ProjectDetailField[] = [
    { label: 'Project ID', key: 'id', value: project.id, readOnly: true },
    { label: 'Project Name', key: 'name', value: project.name },
    { label: 'Project Nature', key: 'projectNature', value: project.projectNature, options: options(masterData?.projectNatures) },
    { label: 'Billability', key: 'billability', value: project.billability, options: options(masterData?.billability) },
    { label: 'Project Manager', key: 'projectManagerExternalId', value: project.projectManagerExternalId, displayValue: project.manager, options: managerOptions },
    { label: 'Project Category', key: 'category', value: project.category, displayValue: internal ? 'Internal Project' : undefined, options: options(masterData?.projectCategories), readOnly: internal },
    { label: 'Type of Project', key: 'typeOfProject', value: project.typeOfProject, displayValue: projectTypeName, options: projectTypeOptions },
    { label: 'Project Start Date', key: 'startDate', value: project.startDate, type: 'date' },
    { label: 'Project End Date', key: 'endDate', value: project.endDate, type: 'date' },
    { label: 'Stage', key: 'stage', value: currentStage, displayValue: projectStageName(currentStage), options: projectStages },
    { label: 'Expense Booking Allowed', key: 'expenseBookingAllowed', value: project.expenseBookingAllowed, options: yesNoOptions },
    { label: 'Overtime Allowed', key: 'overtimeAllowed', value: project.overtimeAllowed, options: yesNoOptions },
    { label: 'Project Billable Daily Hours', key: 'projectBillableDailyHours', value: hoursValue, displayValue: hoursDisplay, options: PROJECT_BILLABLE_HOURS_OPTIONS },
    { label: 'Payment Terms', key: 'paymentTerms', value: project.paymentTerms, displayValue: paymentTermsName, options: paymentTermOptions },
    { label: 'SOW Status', key: 'sowStatus', value: project.sowStatus, options: sowStatusOptions },
    { label: 'End Customer', key: 'endCustomer', value: project.endCustomer },
    { label: 'Public Project', key: 'publicProject', value: project.publicProject, options: yesNoOptions },
    { label: 'Restrict Unstaffed Posting', key: 'restrictTimePosting', value: yesNoValue(project.restrictTimePosting), options: yesNoOptions },
    { label: 'Use Project Billing (New)', key: 'useProjectBilling', value: yesNoValue(project.useProjectBilling), readOnly: true },
  ]
  return <>
    {!internal && <DetailsSection canEdit={canEdit} refreshOptions={refreshOptions} refreshPaymentTerms={refreshPaymentTerms} title="Customer Context" editing={editing} onChange={onChange} fields={[
      { label: 'Customer Group Name', key: 'customerGroup', value: project.customerGroup, displayValue: nameFromDisplayValue(project.customerGroup), options: options(masterData?.customerGroups) },
      { label: 'Customer', key: 'customerCode', value: project.customerCode, displayValue: nameFromDisplayValue(project.customer), readOnly: true },
      { label: 'Customer Code', key: 'customerCode', value: project.customerCode, readOnly: true },
    ]} />}
    <DetailsSection canEdit={canEdit} refreshOptions={refreshOptions} refreshPaymentTerms={refreshPaymentTerms} title="Organization and Costing" editing={editing} onChange={onChange} fields={[
      { label: 'Contracting Company Code', key: 'contractingCompanyCode', value: project.contractingCompanyCode, displayValue: nameFromDisplayValue(project.contractingCompanyCode), options: options(masterData?.companyCodes) },
      { label: 'BU Name', key: 'buName', value: project.buName, displayValue: nameFromDisplayValue(project.buName), readOnly: true },
      { label: 'SBU Name', key: 'profitCenter', value: project.profitCenter, displayValue: nameFromDisplayValue(project.profitCenter), readOnly: true },
      { label: 'Cost Center', key: 'costCenter', value: project.costCenter, displayValue: nameFromDisplayValue(project.costCenter), readOnly: true },
      { label: 'Project Currency', key: 'currency', value: project.currency, options: options(masterData?.currencies) },
    ]} />
    <DetailsSection canEdit={canEdit} refreshOptions={refreshOptions} refreshPaymentTerms={refreshPaymentTerms} title="Project Foundation" editing={editing} onChange={onChange} fields={
      internal ? foundationFields.filter(field => internalFoundationKeys.includes(field.key)) : foundationFields
    } />
  </>
}

function ProjectDetails({ data, plannedSummary, soldRevenueOverride, hideRevenue, summaryPending }: { summaryPending: boolean; hideRevenue: boolean; data: ProjectWorkspaceResponse; plannedSummary?: { effort: number; cost: number; revenue: number }; soldRevenueOverride?: number; editing: boolean; onChange: (key: keyof ProjectWorkspaceResponse['project'], value: string) => void }) {
  const project = data.project
  const sapEffort = Number(project.plannedEffort)
  const sapCost = Number(project.plannedCost)
  const sapRevenue = Number(project.plannedRevenue)
  const sapRevenueSold = Number(project.revenueSold)
  const plannedEffort = plannedSummary?.effort ?? (Number.isFinite(sapEffort) && sapEffort > 0 ? sapEffort : 0)
  const plannedCost = plannedSummary?.cost ?? (Number.isFinite(sapCost) && sapCost > 0 ? sapCost : 0)
  const plannedRevenue = plannedSummary?.revenue ?? (Number.isFinite(sapRevenue) && sapRevenue > 0 ? sapRevenue : 0)
  const revenueSold = soldRevenueOverride ?? (Number.isFinite(sapRevenueSold) && sapRevenueSold > 0 ? sapRevenueSold : 0)
  const sapMarginSold = Number(project.marginSold)
  const marginSold = Number.isFinite(sapMarginSold) && sapMarginSold > 0
    ? (sapMarginSold <= 1 ? sapMarginSold * 100 : sapMarginSold)
    : revenueSold > 0 ? ((revenueSold - plannedCost) / revenueSold) * 100 : 0
  const margin = plannedRevenue > 0 ? ((plannedRevenue - plannedCost) / plannedRevenue) * 100 : 0
  const currency = codeFromDisplayValue(project.currency)
  const summaryGroups = [
    [...(hideRevenue ? [] : [['Customer', project.customer || project.customerCode || '-']]), ['Duration', `${project.startDate || '-'} - ${project.endDate || '-'}`], ['Project Manager', project.manager || project.projectManagerExternalId || '-']],
    [['Effort (Planned)', `${plannedEffort.toLocaleString()} h`], ['Cost (Planned)', compactBudgetMoney(plannedCost, currency)], ...(hideRevenue ? [] : [['Revenue (Planned)', compactBudgetMoney(plannedRevenue, currency)]])],
    [...(hideRevenue ? [] : [['Revenue (Sold)', compactBudgetMoney(revenueSold, currency)], ['Margin (Sold)', formatMargin(marginSold)]]), ['Stage', projectStageName(project.status || project.stage)]],
  ]

  return <div className="sap-project-details">
    <div className="sap-project-header-panel">
      <div className="sap-project-headline-row">
        <h1 className="sap-project-title">{project.name || 'Project Details'} ({project.id || '-'})</h1>
        {!hideRevenue && <div className={`sap-planned-margin ${margin < 0 ? 'negative' : ''}`}><strong title={summaryPending ? undefined : formatMargin(margin, 2)}>{summaryPending ? '—' : formatMargin(margin, 2)}</strong><span>Margin (Planned)</span></div>}
      </div>
      <div className="sap-summary-groups">
        {summaryGroups.map((group, groupIndex) => <div className="sap-summary-group" key={groupIndex}>{group.map(([label, value]) => { const pending = summaryPending && label.endsWith('(Planned)'); const fullValue = label === 'Cost (Planned)' ? billingMoney(plannedCost, currency) : label === 'Revenue (Planned)' ? billingMoney(plannedRevenue, currency) : label === 'Revenue (Sold)' ? billingMoney(revenueSold, currency) : label === 'Margin (Sold)' ? formatMargin(marginSold, 2) : undefined; return <div className="sap-summary-line" key={label}><span>{label}:</span> <strong title={pending ? undefined : fullValue} className={label === 'Customer' || label === 'Project Manager' ? 'sap-summary-link' : ''}>{pending ? '—' : value}</strong></div> })}</div>)}
      </div>
    </div>

  </div>
}

function ProjectDescription({ value, editing, onChange }: { value: string; editing: boolean; onChange: (value: string) => void }) {
  return <section className="card project-description-card"><div className="card-header"><h2>Description</h2></div><textarea readOnly={!editing} className={editing ? 'project-editable-input' : ''} value={value} placeholder="Project description" onChange={event => onChange(event.target.value)} /></section>
}

const STANDARD_PROJECT_RESPONSIBILITY_ROLES = [
  { roleId: '0SAP_RL_007', roleName: 'BU Head' },
  { roleId: '0SAP_RL_006', roleName: 'SBU Head' },
  { roleId: '0SAP_RL_005', roleName: 'Delivery Manager' },
  { roleId: 'YP_RL_0001', roleName: 'Project Manager' },
  { roleId: 'ZSAP_RL_003', roleName: 'Project Accountant' },
  { roleId: 'ZSAP_RL_002', roleName: 'Sales Head' },
  { roleId: 'ZSAP_RL_001', roleName: 'PMO' },
]

const removablePlanningRoles = new Set(['0SAP_RL_005', 'ZSAP_RL_003', 'ZSAP_RL_002', 'ZSAP_RL_001'])
const isRemovablePlanningRole = (roleId: string) => removablePlanningRoles.has(roleId.trim().toUpperCase())

function isPlanningResponsibilityLocked(roleId: string) {
  return ['0SAP_RL_007', '0SAP_RL_006', 'YP_RL_0001'].includes(roleId.trim().toUpperCase())
}

function ProjectResponsibilities({ items, refreshOptions, editing = false, locked = false, planning, roles = [], partners = [], workforce, onPartnerChange, onRemove }: { refreshOptions: () => void; items: ProjectWorkspaceResponse['responsibilities']; editing?: boolean; locked?: boolean; planning: boolean; roles?: Array<{ code: string; name: string }>; partners?: BusinessPartnerOption[]; workforce: WorkforcePerson[]; onPartnerChange?: (roleId: string, workerId: string) => void; onRemove?: (roleId: string) => void }) {
  const [pickerRoleId, setPickerRoleId] = useState<string | null>(null)
  const [newRoleId, setNewRoleId] = useState<string | null>(null)
  const existingByRole = new Map(items.map(item => [item.roleId.trim().toLowerCase(), item]))
  const visibleItems = [
    ...STANDARD_PROJECT_RESPONSIBILITY_ROLES.map(role => existingByRole.get(role.roleId.toLowerCase()) || {
      roleId: role.roleId,
      roleName: role.roleName,
      workerId: '',
      workerName: '',
      email: '',
    }),
    ...items.filter(item => !STANDARD_PROJECT_RESPONSIBILITY_ROLES.some(role => role.roleId.toLowerCase() === item.roleId.trim().toLowerCase())),
  ].filter(item => !planning || item.workerId?.trim())
  const assignedRoleIds = new Set(visibleItems.map(item => item.roleId.trim().toUpperCase()))
  const availableRoles = new Map(STANDARD_PROJECT_RESPONSIBILITY_ROLES.map(role => [role.roleId, role.roleName]))
  for (const role of roles) availableRoles.set(role.code.trim().toUpperCase(), role.name)
  const missingRoles = [...availableRoles].filter(([roleId]) =>
    roleId && !assignedRoleIds.has(roleId) && !isPlanningResponsibilityLocked(roleId),
  )
  const canAddRole = planning && editing && !locked && missingRoles.length > 0
  const workforceIds = new Set(workforce.map(person => person.person))
  const partnerChoices = [
    ...workforce.filter(person => person.person),
    ...partners.filter(partner => partner.id && !workforceIds.has(partner.id)).map(partner => ({
      person: partner.id,
      personFullName: partner.name,
      personExternalId: '',
      defaultEmailAddress: '',
    })),
  ]

  return (
    <section className="card project-responsibilities">
      <div className="card-header"><h2>Responsibilities ({visibleItems.length})</h2></div>
      <div className="project-responsibility-fields">
        <div className="project-responsibility-headings"><span>Role</span><span>Business Partner</span></div>
        {visibleItems.map((item, index) => {
          const roleName = item.roleName || item.roleId || '-'
          const workerName = item.workerName || item.workerId
          const rowLocked = locked || (planning && isPlanningResponsibilityLocked(item.roleId))
          const canRemove = editing && planning && !rowLocked && Boolean(onRemove) && isRemovablePlanningRole(item.roleId)
          return (
            <div className={`project-responsibility-row${item.workerId ? '' : ' unassigned'}${canRemove ? ' has-remove' : ''}`} key={`${item.roleId}-${index}`}>
              <input readOnly disabled={rowLocked} value={roleName} />
              {editing && !rowLocked ? (
                <button
                  type="button"
                  className="business-partner-trigger"
                  aria-haspopup="dialog"
                  aria-label={`Select Business Partner for ${roleName}${workerName ? `, currently ${workerName}` : ''}`}
                  onClick={() => { setPickerRoleId(item.roleId); refreshOptions() }}
                >
                  <span>{workerName || 'Select Business Partner'}</span>
                </button>
              ) : <input readOnly disabled={rowLocked} value={workerName || 'Unassigned'} />}
              {canRemove && <button type="button" className="responsibility-remove-icon" aria-label={`Remove ${roleName}`} onClick={() => onRemove?.(item.roleId)}>×</button>}
            </div>
          )
        })}
        {canAddRole && newRoleId !== null && (
          <div className="project-responsibility-row">
            <select aria-label="Role to add" value={newRoleId} onChange={event => setNewRoleId(event.target.value)}>
              <option value="">Select Role</option>
              {missingRoles.map(([roleId, roleName]) => <option key={roleId} value={roleId}>{roleName}</option>)}
            </select>
            <button type="button" className="business-partner-trigger" aria-haspopup="dialog" disabled={!newRoleId} onClick={() => { setPickerRoleId(newRoleId); refreshOptions() }}>
              Select Business Partner
            </button>
          </div>
        )}
      </div>
      {canAddRole && newRoleId === null && (
        <button type="button" className="secondary" onClick={() => setNewRoleId('')}>+ Add Role</button>
      )}
      {editing && !locked && pickerRoleId !== null && (
        <WorkforcePicker
          workforce={partnerChoices}
          onClose={() => setPickerRoleId(null)}
          onSelect={person => {
            onPartnerChange?.(pickerRoleId, person.person)
            if (pickerRoleId === newRoleId) setNewRoleId(null)
            setPickerRoleId(null)
          }}
        />
      )}
    </section>
  )
}


type BudgetColumnKey = 'name' | 'description' | 'id' | 'duration' | 'workItem' | 'staffingStatus' | 'type' | 'service' | 'quantity' | 'effort' | 'staffedEffort' | 'cost' | 'revenue' | 'information' | 'margin'
const budgetColumns: Array<{ key: BudgetColumnKey; label: string }> = [
  { key: 'name', label: 'Name' }, { key: 'description', label: 'Description' }, { key: 'id', label: 'ID' }, { key: 'duration', label: 'Duration' }, { key: 'workItem', label: 'Work Item' },
  { key: 'staffingStatus', label: 'Staffing Status' }, { key: 'service', label: 'Service' }, { key: 'type', label: 'Type' }, { key: 'quantity', label: 'Quantity' }, { key: 'effort', label: 'Effort' },
  { key: 'cost', label: 'Cost' }, { key: 'revenue', label: 'Revenue' }, { key: 'margin', label: 'Margin (Planned)' }, { key: 'staffedEffort', label: 'Effort (Staffed)' }, { key: 'information', label: 'Information' },
]
const numericBudgetColumns = new Set<BudgetColumnKey>(['quantity', 'effort', 'staffedEffort', 'cost', 'revenue', 'margin'])
const defaultBudgetColumns = budgetColumns.filter(column => column.key !== 'type' && column.key !== 'staffedEffort').map(column => column.key)
const budgetColumnWidths: Record<BudgetColumnKey, number> = { name: 10, description: 10, id: 8, duration: 14, workItem: 7, staffingStatus: 5, type: 7, service: 7, quantity: 11, effort: 6, staffedEffort: 6, cost: 12, revenue: 12, margin: 8, information: 3 }
type DemandBulkRow = { sourceRow: number; demandId?: string; action?: 'create' | 'update'; isStaffed?: boolean; hasAmbiguousSapKey?: boolean; originalLiveDemand?: GroupedSapDemand; changeSummary?: string[]; changedFieldKeys?: DemandRowComparisonResult['changedFieldKeys']; costRateChanged?: boolean; revenueRateChanged?: boolean; needsLiveCostLookup?: boolean; needsLiveRevenueLookup?: boolean; demandType: string; businessUnit?: string; workPackageId: string; workPackageName: string; workPackageType: string; workPackageStartDate?: string; workPackageEndDate?: string; wbsElementExternalID?: string; type: 'team' | 'additional' | 'expense'; resourceId: string; resourceName?: string; deliveryServiceOrg: string; deliveryServiceOrgName?: string; workItem: string; workItemName?: string; plannedEffort: string; billingControlCategory: string; quantity: string; expenseCost: string; expenseRevenue: string; costCurrency?: string; revenueCurrency?: string; costOverride?: boolean; revenueOverride?: boolean; status?: string; reason?: string; error?: string; errors?: string[] }

function useSelectableRowNavigation() {
  const interactiveSelector = 'input, select, textarea, button, a, [contenteditable], .billing-work-package-trigger, .billing-amount-edit'
  const pointerStart = useRef<{ x: number; y: number; blocked: boolean } | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => {
    const cancelPending = () => window.clearTimeout(timer.current)
    const cancelOnSelection = () => {
      if (window.getSelection()?.isCollapsed === false) cancelPending()
    }
    const cancelOnClipboardShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && ['a', 'c', 'v', 'x'].includes(event.key.toLowerCase())) cancelPending()
    }
    const startPointer = (event: PointerEvent) => {
      cancelPending()
      pointerStart.current = {
        x: event.clientX,
        y: event.clientY,
        blocked: event.target instanceof Element && Boolean(event.target.closest(interactiveSelector)),
      }
    }
    const trackDrag = (event: PointerEvent) => {
      const start = pointerStart.current
      if (start && event.buttons && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) start.blocked = true
    }
    const interactions = ['contextmenu', 'copy', 'cut', 'paste']
    document.addEventListener('pointerdown', startPointer, true)
    document.addEventListener('pointermove', trackDrag, true)
    interactions.forEach(type => document.addEventListener(type, cancelPending, true))
    document.addEventListener('selectionchange', cancelOnSelection)
    document.addEventListener('keydown', cancelOnClipboardShortcut, true)
    return () => {
      cancelPending()
      document.removeEventListener('pointerdown', startPointer, true)
      document.removeEventListener('pointermove', trackDrag, true)
      interactions.forEach(type => document.removeEventListener(type, cancelPending, true))
      document.removeEventListener('selectionchange', cancelOnSelection)
      document.removeEventListener('keydown', cancelOnClipboardShortcut, true)
    }
  }, [])

  const cancel = () => window.clearTimeout(timer.current)
  const schedule = (event: React.MouseEvent<HTMLTableRowElement>, open: () => void) => {
    cancel()
    const target = event.target
    if ((event.detail > 0 && pointerStart.current?.blocked) || event.detail > 1 || !(target instanceof Element) || !event.currentTarget.contains(target)
      || target.closest(interactiveSelector)) return
    if (window.getSelection()?.isCollapsed === false) return
    // Give double-click text selection time to cancel the first click.
    timer.current = window.setTimeout(() => {
      if (window.getSelection()?.isCollapsed !== false) open()
    }, 500)
  }
  return { cancel, schedule }
}

function buildBulkResultFilename(projectName: string | undefined, projectId: string, failed: number): string {
  const safeName = (projectName || '').trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ')
  const safeId = (projectId || 'Project').trim().replace(/[^A-Za-z0-9._-]+/g, '_')
  const prefix = safeName ? `${safeName}_${safeId}` : safeId
  return failed === 0 ? `${prefix}_all_passed.xlsx` : `${prefix}_${failed}_failed.xlsx`
}

function countBulkFailed(statuses: Array<string | undefined>): number {
  let failed = 0
  for (const raw of statuses) {
    const status = (raw || '').trim().toLowerCase()
    if (status === 'failed' || status === 'unknown' || status === 'not attempted') {
      failed += 1
    }
  }
  return failed
}

type BulkWorkPackageRow = {
  sourceRow: number
  action: 'create' | 'update'
  isExisting: boolean
  workPackageId: string
  originalName: string
  originalDescription: string
  originalStartDate: string
  originalEndDate: string
  originalUnitQuantity: string
  workItem: string
  name: string
  description: string
  type: 'resource' | 'service' | ''
  rawType?: string
  startDate: string
  endDate: string
  service: string
  unitId: string
  unitQuantity: string
  status?: string
  reason?: string
  error?: string
  errors?: string[]
}

function WorkPackages({ internalProject, onOpen, onMessage, existing, created, setCreated, projectId, projectCurrency, projectCompanyCode, projectCostCenter, projectContext, serviceUnits, masterData, onMasterDataChange, budgetSummaries, onBudgetSummariesChange, onWorkPackagesChange, editingMode }: { internalProject: boolean; onOpen: (workPackage: SelectedWorkPackage) => void; onMessage: (state: DialogState) => void; existing: ProjectWorkspaceResponse['workPackages']; created: CreatedWorkPackage[]; setCreated: Dispatch<SetStateAction<CreatedWorkPackage[]>>; projectId: string; projectCurrency: string; projectCompanyCode: string; projectCostCenter: string; projectContext: Pick<ProjectWorkspaceResponse['project'], 'name' | 'customer' | 'manager' | 'status' | 'stage' | 'startDate' | 'endDate' | 'blockedFunctions' | 'customerCode'>; serviceUnits: Option[]; masterData: ProjectMasterData | null; onMasterDataChange?: (data: ProjectMasterData) => void; budgetSummaries: Record<string, WorkPackageBudgetSummary>; onBudgetSummariesChange: Dispatch<SetStateAction<Record<string, WorkPackageBudgetSummary>>>; onWorkPackagesChange: (items: ProjectWorkspaceResponse['workPackages']) => void; editingMode: boolean }) {
  const rowNavigation = useSelectableRowNavigation()
  const [openedWorkItems, setOpenedWorkItems] = useState<WorkPackageDemandDetailsResponse['workItems'] | null>(null)
  const [openedWorkPackageId, setOpenedWorkPackageId] = useState<string | null>(null)
  const [workItemTarget, setWorkItemTarget] = useState<{ id: string; name: string } | null>(null)
  const [workItemDrafts, setWorkItemDrafts] = useState<Record<string, WorkPackageDemandDetailsResponse['workItems']>>({})
  const [workItemSelection, setWorkItemSelection] = useState<string[]>([])
  const [savingWorkItemAssignment, setSavingWorkItemAssignment] = useState(false)
  const [workItemSearch, setWorkItemSearch] = useState('')
  const [workItemPopupPosition, setWorkItemPopupPosition] = useState({ top: 12, left: 12 })
  const [createOpen, setCreateOpen] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)
  const [copying, setCopying] = useState(false)
  const [deletingWorkPackage, setDeletingWorkPackage] = useState(false)
  const [selectedCopyId, setSelectedCopyId] = useState('')
  const [copyForm, setCopyForm] = useState({ name: '', description: '', startDate: '', endDate: '' })
  const [copyOptions, setCopyOptions] = useState<WorkPackageCopyOptions>(defaultWorkPackageCopyOptions)
  const [form, setForm] = useState<WorkPackageFormState>(blankWorkPackage)
  const [submitting, setSubmitting] = useState(false)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkRows, setBulkRows] = useState<BulkWorkPackageRow[]>([])
  const [bulkSkippedUnchanged, setBulkSkippedUnchanged] = useState(0)
  const [bulkSkippedSuccess, setBulkSkippedSuccess] = useState(0)
  const bulkPreservedRows = useRef<Array<WorkPackageResultExportRow & { workItem?: string }>>([])
  const bulkTemplateMetaRef = useRef<WorkPackageTemplateInput | null>(null)
  const [downloadingWorkPackageTemplate, setDownloadingWorkPackageTemplate] = useState(false)
  const [bulkWorking, setBulkWorking] = useState(false)
  const [bulkValidating, setBulkValidating] = useState(false)
  const [bulkProgress, setBulkProgress] = useState(0)
  const [bulkProgressLabel, setBulkProgressLabel] = useState('Posting work packages to SAP')
  const [demandBulkOpen, setDemandBulkOpen] = useState(false)
  const [demandBulkRows, setDemandBulkRows] = useState<DemandBulkRow[]>([])
  const [demandSkippedUnchanged, setDemandSkippedUnchanged] = useState(0)
  const [demandSkippedSuccess, setDemandSkippedSuccess] = useState(0)
  const [demandBulkWorking, setDemandBulkWorking] = useState(false)
  const [demandBulkValidating, setDemandBulkValidating] = useState(false)
  const [demandBulkProgress, setDemandBulkProgress] = useState(0)
  const [demandBulkProgressLabel, setDemandBulkProgressLabel] = useState('Posting demand records')
  const demandPreservedRows = useRef<DemandBulkRow[]>([])
  const demandMasterDataRef = useRef<ProjectMasterData | null>(null)
  const [downloadingDemandTemplate, setDownloadingDemandTemplate] = useState(false)
  const [editing, setEditing] = useState(false)
  const [savingEdits, setSavingEdits] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, { name: string; description: string; startDate: string; endDate: string; unitQuantity: string }>>({})
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [columnSearch, setColumnSearch] = useState('')
  const [visibleColumns, setVisibleColumns] = useState<BudgetColumnKey[]>(() => [...defaultBudgetColumns])
  const [columnOrder, setColumnOrder] = useState<BudgetColumnKey[]>(() => budgetColumns.map(column => column.key))
  const [draggedColumn, setDraggedColumn] = useState<BudgetColumnKey | null>(null)
  const settingsSnapshot = useRef<{ visible: BudgetColumnKey[]; order: BudgetColumnKey[] } | null>(null)

  const update = <K extends keyof WorkPackageFormState>(key: K, value: WorkPackageFormState[K]) => setForm(current => ({ ...current, [key]: value }))
  const projectStartDate = dateInputValue(projectContext.startDate)
  const projectEndDate = dateInputValue(projectContext.endDate)
  const openCreate = () => { setForm({ ...blankWorkPackage(), type: internalProject ? 'resource' : '', projectId, startDate: projectStartDate, endDate: projectEndDate }); setCreateOpen(true) }
  const resolveServiceUnitName = (rawCodeOrName: string, options: Option[]) => {
    const clean = (rawCodeOrName || '').trim()
    if (!clean) return ''
    const match = options.find(opt =>
      opt.code.trim().toLowerCase() === clean.toLowerCase() ||
      opt.name.trim().toLowerCase() === clean.toLowerCase() ||
      `${opt.code} - ${opt.name}`.trim().toLowerCase() === clean.toLowerCase(),
    )
    return match ? (match.name.trim() || match.code.trim()) : clean
  }
  const formatLiveCustomerLabel = (customerName?: string, customerCode?: string) => {
    const name = (customerName || '').trim()
    const code = (customerCode || '').trim()
    if (name && code && !name.includes(code)) return `${name} - ${code}`
    return name || code
  }
  const buildLiveWorkPackageTemplateInput = async (fetchFresh: boolean): Promise<WorkPackageTemplateInput> => {
    const [liveWorkspace, liveMaster] = await Promise.all([
      fetchFresh ? projectService.getWorkspace(projectId).catch(() => null) : Promise.resolve(null),
      fetchFresh
        ? projectService.getMasterData().catch(() => null)
        : (serviceUnits.length ? Promise.resolve(null) : projectService.getMasterData().catch(() => null)),
    ])
    if (liveMaster) {
      demandMasterDataRef.current = liveMaster
      onMasterDataChange?.(liveMaster)
    }
    const liveServiceOptions = liveMaster?.serviceUnits?.length
      ? liveMaster.serviceUnits
      : (serviceUnits.length ? serviceUnits : (masterData?.serviceUnits || []))
    if (liveWorkspace?.workPackages) {
      onWorkPackagesChange(liveWorkspace.workPackages)
    }
    const sourcePackages = liveWorkspace?.workPackages
      ? liveWorkspace.workPackages.map(item => ({ ...item, type: item.type === 'U' || item.type === 'service' ? 'service' : 'resource' }))
      : all
    const sortedPackages = [...sourcePackages].sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true, sensitivity: 'base' }))
    const serviceDetailMap = new Map<string, { service: string; quantity: string }>()
    const servicePackagesNeedingDetails = fetchFresh
      ? sortedPackages.filter(item => item.type === 'service' && (!item.unitId || !item.unitQuantity || Number(item.unitQuantity) <= 0))
      : []
    if (servicePackagesNeedingDetails.length) {
      const detailResults = await mapBudgetPackages(projectId, servicePackagesNeedingDetails, async (wp, loaded) => {
          const details = loaded ?? await projectService.getWorkPackageDemandDetails({ projectId, id: wp.id, name: wp.name, type: 'service' }).catch(() => null)
          return [wp.id, details?.serviceDetails || null] as const
        })
      for (const [wpId, sd] of detailResults) {
        if (sd) {
          serviceDetailMap.set(wpId, {
            service: String(sd.service || '').trim(),
            quantity: sd.quantity != null ? String(sd.quantity).trim() : '',
          })
        }
      }
    }
    const existingRows: WorkPackageTemplateExistingRow[] = sortedPackages.map(wp => {
      const isService = wp.type === 'service' || wp.type === 'U'
      const summarySd = budgetSummaries[wp.id]?.serviceDetails
      const fetchedSd = serviceDetailMap.get(wp.id)
      const rawService = (wp.unitId || '').trim() || fetchedSd?.service || String(summarySd?.service || '').trim()
      const rawQty = (wp.unitQuantity && Number(wp.unitQuantity) > 0 ? String(wp.unitQuantity) : '')
        || fetchedSd?.quantity
        || (summarySd?.quantity != null ? String(summarySd.quantity) : '')
        || String(wp.unitQuantity || '')
      return {
        id: wp.id,
        name: wp.name || '',
        description: wp.description || '',
        type: isService ? 'service' : 'resource',
        startDate: dateInputValue(wp.startDate || ''),
        endDate: dateInputValue(wp.endDate || ''),
        serviceName: isService ? resolveServiceUnitName(rawService, liveServiceOptions) : '',
        unitQuantity: isService ? rawQty.trim() : '',
      }
    })
    const liveProj = liveWorkspace?.project
    const meta: WorkPackageTemplateInput = {
      projectId,
      projectName: liveProj?.name || projectContext.name || projectId,
      customer: formatLiveCustomerLabel(liveProj?.customer || projectContext.customer, liveProj?.customerCode || projectContext.customerCode),
      manager: liveProj?.manager || projectContext.manager || '',
      projectStartDate: dateInputValue(liveProj?.startDate || projectContext.startDate),
      projectEndDate: dateInputValue(liveProj?.endDate || projectContext.endDate),
      existingWorkPackages: existingRows,
      serviceOptions: liveServiceOptions.map(opt => ({ code: opt.code, name: opt.name })),
    }
    bulkTemplateMetaRef.current = meta
    return meta
  }
  const downloadWorkPackageSampleTemplate = async () => {
    if (downloadingWorkPackageTemplate) return
    setDownloadingWorkPackageTemplate(true)
    try {
      const meta = await buildLiveWorkPackageTemplateInput(true)
      const bytes = buildWorkPackageTemplateWorkbook(meta)
      const safeProjectId = (projectId || 'Project').replace(/[^A-Za-z0-9._-]+/g, '_')
      const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes).buffer as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `Workpackage_Upload_Template_${safeProjectId}.xlsx`
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      onMessage({ type: 'error', title: 'Template download failed', message: error instanceof Error ? error.message : 'Unable to generate the live work package sample Excel template.' })
    } finally {
      setDownloadingWorkPackageTemplate(false)
    }
  }
const downloadInternalWorkPackageTemplate = async () => {
  try {
    const XLSX = await loadXlsx()
    const sheet = XLSX.utils.aoa_to_sheet([
      ['Name', 'Description', 'Duration Start Date', 'Duration End Date', 'Work Item'],
      ['Example work package', '', projectStartDate, projectEndDate, ''],
    ])
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, sheet, 'Upload Data')
    XLSX.writeFile(workbook, 'Internal_Work_Package_Upload.xlsx')
  } catch (error) {
    onMessage({ type: 'error', title: 'Template download failed', message: error instanceof Error ? error.message : 'Unable to generate the work package template.' })
  }
}
const downloadBulkResult = async (rows = bulkRows) => {
    if (!rows.length && !bulkPreservedRows.current.length) {
      onMessage({ type: 'error', title: 'Result download failed', message: 'Upload the work package workbook again to download results.' })
      return
    }
    try {
      const meta: WorkPackageTemplateInput = bulkTemplateMetaRef.current || {
        projectId,
        projectName: projectContext.name || projectId,
        customer: formatLiveCustomerLabel(projectContext.customer, projectContext.customerCode),
        manager: projectContext.manager || '',
        projectStartDate,
        projectEndDate,
        existingWorkPackages: [],
        serviceOptions: serviceUnits.map(opt => ({ code: opt.code, name: opt.name })),
      }
      const exportRows: Array<WorkPackageResultExportRow & { workItem?: string }> = [
        ...bulkPreservedRows.current,
        ...rows.map(row => ({
          workPackageId: row.workPackageId || '',
          type: row.type,
          rawType: row.rawType,
          name: row.name,
          description: row.description,
          startDate: row.startDate,
          endDate: row.endDate,
          service: row.service,
          workItem: row.workItem,
          unitQuantity: row.unitQuantity,
          status: row.status || (row.error ? 'Failed' : 'Pending'),
          reason: row.reason || row.error || '',
          isExisting: row.isExisting,
        })),
      ]
      const failed = countBulkFailed(exportRows.map(row => row.status))
      if (internalProject) {
        const XLSX = await loadXlsx()
        const sheet = XLSX.utils.aoa_to_sheet([
          ['Work Package ID', 'Name', 'Description', 'Duration Start Date', 'Duration End Date', 'Work Item', 'Status', 'Reason'],
          ...exportRows.map(row => [row.workPackageId, row.name, row.description, row.startDate, row.endDate, row.workItem || '', row.status, row.reason]),
        ])
        const workbook = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(workbook, sheet, 'Upload Data')
        XLSX.writeFile(workbook, buildBulkResultFilename(meta.projectName || projectContext.name, projectId, failed))
        return
      }
      const out = buildWorkPackageResultWorkbook(meta, exportRows)
      const url = URL.createObjectURL(new Blob([Uint8Array.from(out).buffer as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = buildBulkResultFilename(meta.projectName || projectContext.name, projectId, failed)
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      onMessage({ type: 'error', title: 'Result download failed', message: error instanceof Error ? error.message : 'Unable to create the result workbook.' })
    }
  }
  const formatDemandReasonWithNames = (rawReason: string, row: DemandBulkRow) => {
    const text = (rawReason || '').trim()
    if (!text) return ''
    const codeToName = new Map<string, string>()
    const addMapping = (code?: string, name?: string) => {
      const cleanCode = (code || '').trim()
      const cleanName = (name || '').trim()
      if (!cleanCode || !cleanName || cleanCode.toLowerCase() === cleanName.toLowerCase()) return
      const key = cleanCode.toLowerCase()
      if (!codeToName.has(key)) codeToName.set(key, cleanName)
    }
    addMapping(row.workPackageId, row.workPackageName)
    addMapping(row.resourceId, row.resourceName)
    addMapping(row.deliveryServiceOrg, row.deliveryServiceOrgName)
    addMapping(row.workItem, row.workItemName)
    const activeMasterData = masterData || demandMasterDataRef.current
    all.forEach(item => addMapping(item.id, item.name))
    ;(activeMasterData?.teamRoles || []).forEach(opt => addMapping(opt.code, opt.name))
    ;(activeMasterData?.additionalResourceTypes || []).forEach(opt => addMapping(opt.code, opt.name))
    ;(activeMasterData?.expenseTypes || []).forEach(opt => addMapping(opt.code, opt.name))
    ;(activeMasterData?.deliveryOrganizationDivisions || []).forEach(opt => addMapping(opt.code, opt.name))
    ;(activeMasterData?.orgIds || []).forEach(opt => addMapping(opt.code, opt.name))
    Object.values(workItemDrafts).flat().forEach(item => addMapping(item.workItem, item.workItemName))
    Object.values(budgetSummaries).forEach(summary => {
      ;(summary.workItems || []).forEach(item => addMapping(item.workItem, item.workItemName))
      ;(summary.availableWorkItems || []).forEach(item => addMapping(item.workItem, item.workItemName))
    })
    let formatted = text
    const entries = [...codeToName.entries()].sort((a, b) => b[0].length - a[0].length)
    for (const [codeLower, name] of entries) {
      const escaped = codeLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      formatted = formatted.replace(new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?![A-Za-z0-9_-])(?!\\.[A-Za-z0-9])`, 'gi'), () => name)
    }
    return formatted
  }
  const downloadDemandBulkResult = (rows = demandBulkRows) => {
    if (!rows.length && !demandPreservedRows.current.length) {
      onMessage({ type: 'error', title: 'Result download failed', message: 'Upload the demand workbook again to download its results.' })
      return
    }
    try {
      const liveWorkItems: WorkPackageDemandDetailsResponse['workItems'] = [
        ...Object.values(workItemDrafts).flat(),
        ...Object.values(budgetSummaries).flatMap(summary => [...(summary.workItems || []), ...(summary.availableWorkItems || [])]),
      ]
      const exportRows = [...demandPreservedRows.current, ...rows]
        .sort((a, b) => a.sourceRow - b.sourceRow)
        .map(row => {
          const effectiveStatus = row.status || (row.error ? 'Failed' : 'Pending')
          const rawReason = row.reason || row.error || ''
          return {
            ...row,
            status: effectiveStatus,
            reason: rawReason ? formatDemandReasonWithNames(rawReason, row) : '',
          }
        })
      const output = createDemandResultWorkbook({
        projectId,
        projectStage: projectContext.status || projectContext.stage,
        workPackages: all.map(item => ({ id: item.id, name: item.name, type: item.type })),
        masterData: masterData || demandMasterDataRef.current,
        workItems: liveWorkItems,
      }, exportRows)
      const failed = countBulkFailed(exportRows.map(row => row.status))
      const url = URL.createObjectURL(new Blob([Uint8Array.from(output).buffer as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = buildBulkResultFilename(projectContext.name, projectId, failed); anchor.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      onMessage({ type: 'error', title: 'Result download failed', message: error instanceof Error ? error.message : 'Unable to create the demand result workbook.' })
    }
  }
  const openDemandBulkUpload = () => { demandPreservedRows.current = []; setDemandSkippedUnchanged(0); setDemandSkippedSuccess(0); setDemandBulkRows([]); setDemandBulkProgress(0); setDemandBulkOpen(true) }
  const closeDemandBulkUpload = () => { if (demandBulkWorking) return; setDemandBulkOpen(false) }
  useEffect(() => {
    const onOpenDemandBulkFromWorkPackage = () => {
      openDemandBulkUpload()
    }
    window.addEventListener('open-demand-set-bulk-upload', onOpenDemandBulkFromWorkPackage)
    return () => window.removeEventListener('open-demand-set-bulk-upload', onOpenDemandBulkFromWorkPackage)
  }, [])
  const downloadDemandSampleTemplate = async () => {
    if (downloadingDemandTemplate) return
    setDownloadingDemandTemplate(true)
    try {
      const [freshMasterData, freshWorkspace] = await Promise.all([
        projectService.getMasterData().catch(() => null),
        projectService.getWorkspace(projectId).catch(() => null),
      ])
      const liveMasterData = freshMasterData || masterData || demandMasterDataRef.current
      if (freshMasterData) {
        demandMasterDataRef.current = freshMasterData
        onMasterDataChange?.(freshMasterData)
      }
      if (freshWorkspace?.workPackages) {
        onWorkPackagesChange(freshWorkspace.workPackages)
      }
      const livePackages = freshWorkspace?.workPackages?.length
        ? freshWorkspace.workPackages.map(item => ({ id: item.id, name: item.name, type: item.type }))
        : all.map(item => ({ id: item.id, name: item.name, type: item.type }))
      const liveProjectStage = freshWorkspace?.project?.status || freshWorkspace?.project?.stage || projectContext.status || projectContext.stage
      const existingWorkItems: WorkPackageDemandDetailsResponse['workItems'] = [
        ...Object.values(workItemDrafts).flat(),
        ...Object.values(budgetSummaries).flatMap(summary => [...(summary.workItems || []), ...(summary.availableWorkItems || [])]),
      ]
      const fetchedDetailsEntries = await mapBudgetPackages(projectId, livePackages, async (pkg, loaded) => {
          const details = loaded ?? await projectService.getWorkPackageDemandDetails({
            projectId,
            id: pkg.id,
            name: pkg.name,
            type: pkg.type,
          }).catch(() => null)
          return { pkg, details }
        })
      const fetchedWorkItems: WorkPackageDemandDetailsResponse['workItems'] = []
      for (const { details } of fetchedDetailsEntries) {
        if (details) {
          fetchedWorkItems.push(...(details.workItems || []), ...(details.availableWorkItems || []))
        }
      }
      const liveWorkItems = fetchedWorkItems.length ? [...fetchedWorkItems, ...existingWorkItems] : existingWorkItems
      const deliveryOrgOptions: Option[] = [...(liveMasterData?.deliveryOrganizationDivisions || []), ...(liveMasterData?.orgIds || [])]
      const existingDemands: DemandTemplateExistingRow[] = []
      for (const { pkg, details } of fetchedDetailsEntries) {
        // Group SAP monthly plan lines into logical demands matching WorkPackageDetail.tsx
        const grouped = groupSapDemandsForBulk(projectId, pkg.id, pkg.name, details?.team)
        for (const item of grouped) {
          const resOptions = item.type === 'team'
            ? liveMasterData?.teamRoles
            : item.type === 'additional'
              ? liveMasterData?.additionalResourceTypes
              : liveMasterData?.expenseTypes
          const resName = resolveOptionName(item.resourceId || '', resOptions) || item.roleName || item.resourceId || ''
          const orgCode = (item.type === 'team' || item.type === 'additional') ? item.deliveryServiceOrg : ''
          const orgName = orgCode
            ? (resolveOptionName(orgCode, deliveryOrgOptions) || item.deliveryServiceOrgName || orgCode)
            : ''
          const wiCode = (item.type === 'team' || item.type === 'additional') ? item.workItem : ''
          const wiName = wiCode ? resolveWorkItemName(wiCode, pkg.id, liveWorkItems) : ''
          const isServiceWp = isServiceWorkPackageType(pkg.type, pkg.name)
          const isNonBillable = item.billingControlCategory === 'Non-Billable'
          existingDemands.push({
            demandId: item.demandId,
            demandType: item.demandType,
            type: item.type,
            workPackageId: pkg.id,
            workPackageName: pkg.name,
            resourceId: item.resourceId,
            resourceName: resName,
            deliveryServiceOrg: orgCode,
            deliveryServiceOrgName: orgName,
            workItem: wiCode,
            workItemName: wiName,
            plannedEffort: item.type === 'team' ? String(item.effort) : '',
            billingControlCategory: isServiceWp ? '' : item.billingControlCategory,
            quantity: item.type === 'additional' ? String(item.effort) : '',
            expenseCost: String(item.type === 'expense' ? item.totalCost : item.costRate),
            expenseRevenue: isServiceWp
              ? ''
              : item.type === 'expense'
                ? (item.totalRevenue > 0 ? String(item.totalRevenue) : '')
                : (isNonBillable ? '0' : String(item.revenueRate)),
            isStaffed: item.isStaffed,
            hasAmbiguousSapKey: item.hasAmbiguousSapKey,
          })
        }
      }
      const workbookBytes = createDemandTemplateWorkbook({
        projectId,
        projectStage: liveProjectStage,
        workPackages: livePackages,
        masterData: liveMasterData,
        workItems: liveWorkItems,
        existingDemands,
      })
      const safeProjectId = (projectId || 'Project').replace(/[^A-Za-z0-9._-]+/g, '_')
      const url = URL.createObjectURL(new Blob([Uint8Array.from(workbookBytes).buffer as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = `Customer_Project_Demand_Upload_Template_${safeProjectId}.xlsx`; anchor.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      onMessage({ type: 'error', title: 'Template download failed', message: error instanceof Error ? error.message : 'Unable to generate the demand sample Excel template.' })
    } finally {
      setDownloadingDemandTemplate(false)
    }
  }
  const resolveOptionCode = (rawValue: string, options: Option[] | undefined) => {
    const text = rawValue.trim()
    if (!text) return ''
    const normalized = text.toLowerCase()
    const prefixCode = text.split(/\s*-\s*/)[0]?.trim() || ''
    const match = (options || []).find(option =>
      option.code.trim().toLowerCase() === normalized ||
      option.name.trim().toLowerCase() === normalized ||
      `${option.code} - ${option.name}`.trim().toLowerCase() === normalized ||
      (prefixCode && option.code.trim().toLowerCase() === prefixCode.toLowerCase()),
    )
    return match ? match.code.trim() : text
  }
  const resolveOptionName = (codeOrRaw: string, options: Option[] | undefined) => {
    const text = codeOrRaw.trim()
    if (!text) return ''
    const normalized = text.toLowerCase()
    const match = (options || []).find(option =>
      option.code.trim().toLowerCase() === normalized ||
      option.name.trim().toLowerCase() === normalized ||
      `${option.code} - ${option.name}`.trim().toLowerCase() === normalized,
    )
    return match ? (match.name.trim() || match.code.trim()) : text
  }
  const resolveWorkItemCode = (rawValue: string, workPackageId: string, extraWorkItems: WorkPackageDemandDetailsResponse['workItems'] = []) => {
    const text = rawValue.trim()
    if (!text || text.toLowerCase() === 'unassigned') return ''
    const normalized = text.toLowerCase()
    const prefixCode = text.split(/\s*-\s*/)[0]?.trim() || ''
    const summary = budgetSummaries[workPackageId]
    const candidates = [
      ...(workItemDrafts[workPackageId] || []),
      ...(summary?.workItems || []),
      ...(summary?.availableWorkItems || []),
      ...Object.values(budgetSummaries).flatMap(item => [...(item.workItems || []), ...(item.availableWorkItems || [])]),
      ...extraWorkItems,
    ]
    const match = candidates.find(item =>
      item.workItem.trim().toLowerCase() === normalized ||
      item.workItemName.trim().toLowerCase() === normalized ||
      `${item.workItem} - ${item.workItemName}`.trim().toLowerCase() === normalized ||
      (prefixCode && item.workItem.trim().toLowerCase() === prefixCode.toLowerCase()),
    )
    return match ? match.workItem.trim() : text
  }
  const resolveWorkItemName = (codeOrRaw: string, workPackageId: string, extraWorkItems: WorkPackageDemandDetailsResponse['workItems'] = []) => {
    const text = codeOrRaw.trim()
    if (!text || text.toLowerCase() === 'unassigned') return ''
    const normalized = text.toLowerCase()
    const summary = budgetSummaries[workPackageId]
    const candidates = [
      ...(workItemDrafts[workPackageId] || []),
      ...(summary?.workItems || []),
      ...(summary?.availableWorkItems || []),
      ...Object.values(budgetSummaries).flatMap(item => [...(item.workItems || []), ...(item.availableWorkItems || [])]),
      ...extraWorkItems,
    ]
    const match = candidates.find(item =>
      item.workItem.trim().toLowerCase() === normalized ||
      item.workItemName.trim().toLowerCase() === normalized ||
      `${item.workItem} - ${item.workItemName}`.trim().toLowerCase() === normalized,
    )
    return match ? (match.workItemName.trim() || match.workItem.trim()) : text
  }
  const parseDemandBulkFile = async (file?: File) => {
    if (!file) return
    try {
    const XLSX = await loadXlsx()
      const buffer = await file.arrayBuffer()
      const book = XLSX.read(buffer, { type: 'array', cellDates: true, cellStyles: true })
      const sheet = book.Sheets['Upload Data']
      if (!sheet) throw new Error('Use the provided template and keep the sheet named “Upload Data”.')

      // Verify Legend sheet Project ID banner so another project's template cannot be uploaded here
      const legendSheetName = book.SheetNames.find(name => name.trim().toLowerCase() === 'legend')
      if (legendSheetName) {
        const legendRows = XLSX.utils.sheet_to_json<Array<string | number>>(book.Sheets[legendSheetName], { header: 1, defval: '' })
        let templateProjectId = ''
        for (const lRow of legendRows.slice(0, 10)) {
          const firstCell = String(lRow?.[0] ?? '').trim()
          const secondCell = String(lRow?.[1] ?? '').trim()
          if (firstCell.toLowerCase() === 'project id' && secondCell && secondCell !== '—') {
            templateProjectId = secondCell
            break
          }
          const bannerMatch = firstCell.match(/Project:\s*([A-Za-z0-9._-]+)/i)
          if (bannerMatch && bannerMatch[1] && bannerMatch[1].toLowerCase() !== 'current') {
            templateProjectId = bannerMatch[1]
            break
          }
        }
        if (templateProjectId && templateProjectId.toUpperCase() !== projectId.trim().toUpperCase()) {
          throw new Error(`This Excel template was downloaded for project "${templateProjectId}", not "${projectId}". Please download and use the Demand template for project ${projectId}.`)
        }
      }

      const values = XLSX.utils.sheet_to_json<Array<string | number | Date>>(sheet, { header: 1, defval: '' })
      const headers = (values[0] || []).map(value => String(value).trim().toLowerCase().replace(/\s*\*\s*$/, ''))
      const column = (label: string) => headers.indexOf(label.toLowerCase())
      const value = (source: Array<string | number | Date>, label: string) => { const index = column(label); return index < 0 ? '' : String(source[index] ?? '').trim() }
      const statusColIdx = column('status')
      const reasonColIdx = column('reason')
      const demandTypeColIdx = column('demand type')
      const demandIdColIdx = column('demand id')
      const hasDemandIdColumn = false
      const hasResults = statusColIdx >= 0
      const rawNonEmptyRows = values
        .slice(1)
        .map((source, index) => ({ source, sourceRow: index + 2 }))
        .filter(({ source }) => source.some((cell, idx) => idx !== statusColIdx && idx !== reasonColIdx && idx !== demandTypeColIdx && idx !== demandIdColIdx && String(cell).trim()))
      if (!rawNonEmptyRows.length) throw new Error('The Upload Data sheet has no demand rows. Fill in a resource/type and demand data for each row.')

      const isCompletedStatus = (status?: string) => {
        const s = (status || '').trim().toLowerCase()
        return s === 'success' || s === 'updated'
      }
      const isRowNonBillable = (billingCategory: string) =>
        billingCategory.trim().toLowerCase().includes('non')
      const buildDemandRows = (
        packagesSource: Array<{ id: string; name: string; type: string; startDate?: string; endDate?: string; wbsElementExternalID?: string }>,
        activeMasterData: ProjectMasterData | null | undefined,
        extraWorkItems: WorkPackageDemandDetailsResponse['workItems'],
        runValidation: boolean,
        liveDemandsByWp?: Map<string, WorkPackageDemandDetailsResponse['team']>,
        liveByDemandId?: Map<string, GroupedSapDemand>,
        liveProjectStage?: string,
      ) => {
        const deliveryOrgOptions: Option[] = [...(activeMasterData?.deliveryOrganizationDivisions || []), ...(activeMasterData?.orgIds || [])]
        const resolveResLabelForDiff = (code: string, dType: 'team' | 'additional' | 'expense') => {
          const opts = dType === 'team'
            ? activeMasterData?.teamRoles
            : dType === 'additional'
              ? activeMasterData?.additionalResourceTypes
              : activeMasterData?.expenseTypes
          return resolveOptionName(code, opts) || code
        }
        const resolveOrgLabelForDiff = (code: string) => resolveOptionName(code, deliveryOrgOptions) || code
        const resolveWiLabelForDiff = (code: string, wpId: string) => resolveWorkItemName(code, wpId, extraWorkItems) || code

        return rawNonEmptyRows.map(({ source, sourceRow }) => {
          const rawDemandId = hasDemandIdColumn ? value(source, 'Demand ID') : ''
          const demandType = value(source, 'Demand Type').toLowerCase()
          const validDemandType = ['role', 'additional resource', 'expense'].includes(demandType)
          const type: DemandBulkRow['type'] = demandType === 'role' ? 'team' : demandType === 'additional resource' ? 'additional' : 'expense'
          const rawWorkPackageId = (value(source, 'Work Package') || value(source, 'Work Package ID')).trim()
          const rawWpUpper = rawWorkPackageId.toUpperCase()
          // Strict Work Package resolution: exact match on ID, Name, "ID - Name", or "Name (ID)"
          const workPackage = packagesSource.find(item => {
            const idU = item.id.trim().toUpperCase()
            const nameU = item.name.trim().toUpperCase()
            return (
              idU === rawWpUpper ||
              nameU === rawWpUpper ||
              `${idU} - ${nameU}` === rawWpUpper ||
              `${nameU} (${idU})` === rawWpUpper
            )
          })
          let workPackageMismatchError = ''
          if (!workPackage && rawWorkPackageId) {
            const dashMatch = rawWorkPackageId.match(/^([A-Za-z0-9._]+)\s*-\s*(.+)$/)
            const parenMatch = rawWorkPackageId.match(/^(.+?)\s*\(([^()]+)\)$/)
            if (dashMatch) {
              const candidateId = dashMatch[1].trim()
              const candidate = packagesSource.find(item => item.id.trim().toUpperCase() === candidateId.toUpperCase())
              if (candidate) {
                workPackageMismatchError = `Work Package label "${rawWorkPackageId}" does not match SAP Work Package "${candidate.id} - ${candidate.name}".`
              }
            } else if (parenMatch) {
              const candidateId = parenMatch[2].trim()
              const candidate = packagesSource.find(item => item.id.trim().toUpperCase() === candidateId.toUpperCase())
              if (candidate) {
                workPackageMismatchError = `Work Package label "${rawWorkPackageId}" does not match SAP Work Package "${candidate.name} (${candidate.id})".`
              }
            }
          }
          const workPackageId = workPackage?.id || rawWorkPackageId
          const businessUnit = (type === 'team' || type === 'additional') ? value(source, 'Business Unit') : ''
          const resourceOptions = type === 'team'
            ? activeMasterData?.teamRoles
            : type === 'additional'
              ? activeMasterData?.additionalResourceTypes
              : activeMasterData?.expenseTypes
          const rawCombinedTypeColumn = value(source, 'Resource Type / Additional Resource Type / Expense Type')
          const rawResourceType = value(source, 'Resource/Service/Expense Type')
          const rawRoleColumn = value(source, 'Role')
          const rawResourceInput = rawCombinedTypeColumn || rawRoleColumn || rawResourceType
          const resourceId = resolveOptionCode(rawResourceInput, resourceOptions)
          const resourceName = resolveOptionName(resourceId || rawResourceInput, resourceOptions)
          const rawDeliveryOrg = value(source, 'Delivery Organization')
          const deliveryServiceOrg = (type === 'team' || type === 'additional') && rawDeliveryOrg !== NO_MAPPED_DELIVERY_ORG_LABEL
            ? resolveOptionCode(rawDeliveryOrg, deliveryOrgOptions)
            : (type === 'expense' ? rawDeliveryOrg : '')
          const deliveryServiceOrgName = (type === 'team' || type === 'additional') && deliveryServiceOrg
            ? resolveOptionName(deliveryServiceOrg, deliveryOrgOptions)
            : ''
          const rawWorkItem = value(source, 'Work Item')
          const workItem = (type === 'team' || type === 'additional')
            ? resolveWorkItemCode(rawWorkItem, workPackageId, extraWorkItems)
            : (type === 'expense' ? rawWorkItem : '')
          const workItemName = (type === 'team' || type === 'additional') && workItem
            ? resolveWorkItemName(workItem, workPackageId, extraWorkItems)
            : ''
          const rawBillingCategory = value(source, 'Billing Control Category')
          const billingKey = rawBillingCategory.toLowerCase().replace(/[\s_-]+/g, '')
          const normalizedBillingCategory = billingKey === 'billable'
            ? 'Billable'
            : billingKey === 'nonbillable' || billingKey === 'nonbill'
              ? 'Non-Billable'
              : ''
          const rawPlannedEffort = value(source, 'Effort (Planned)').replace(/,/g, '')
          const rawQuantity = value(source, 'Quantity').replace(/,/g, '')
          const rawExpenseCost = value(source, 'Cost').replace(/,/g, '')
          const rawExpenseRevenue = value(source, 'Revenue').replace(/,/g, '')
          const rawStatus = hasResults ? value(source, 'Status') : ''
          const statusLower = rawStatus.trim().toLowerCase()

          // Verify "Success" / "Updated" rows against live SAP demands when runValidation is true
          let isVerifiedCompleted = hasResults && isCompletedStatus(rawStatus)
          let fakeSuccessError = ''
          if (runValidation && isVerifiedCompleted) {
            const matchedById = rawDemandId && liveByDemandId ? liveByDemandId.get(rawDemandId.trim().toUpperCase()) : undefined
            const wpDemands = workPackage ? liveDemandsByWp?.get(workPackage.id) : undefined
            const foundInSap = Boolean(matchedById) || Boolean(workPackage && wpDemands && wpDemands.some(d => {
              if (d.type !== type) return false
              if (d.resourceId.trim().toUpperCase() !== resourceId.trim().toUpperCase()) return false
              const dBilling = d.billingControlCategory?.toLowerCase().includes('non') ? 'Non-Billable' : 'Billable'
              if (normalizedBillingCategory && dBilling !== normalizedBillingCategory) return false
              if ((type === 'team' || type === 'additional') && deliveryServiceOrg && d.deliveryServiceOrg && d.deliveryServiceOrg.trim().toUpperCase() !== deliveryServiceOrg.trim().toUpperCase()) {
                return false
              }
              return true
            }))
            if (!foundInSap) {
              isVerifiedCompleted = false
              fakeSuccessError = 'Not found in SAP'
            }
          }

          const effectiveWorkPackageType = workPackage?.type || ''
          const isServiceWp = Boolean(workPackage && isServiceWorkPackageType(workPackage.type, workPackage.name))
          const effectiveBillingCategory = isServiceWp ? rawBillingCategory : (normalizedBillingCategory || rawBillingCategory)
          const nonBillableRateRow = !isServiceWp && (type === 'team' || type === 'additional') && isRowNonBillable(effectiveBillingCategory)
          const row: DemandBulkRow = {
            sourceRow,
            demandId: rawDemandId || undefined,
            action: rawDemandId ? 'update' : 'create',
            demandType: value(source, 'Demand Type'), businessUnit, workPackageId, workPackageName: workPackage?.name || '', workPackageType: effectiveWorkPackageType,
            workPackageStartDate: dateInputValue(workPackage?.startDate || ''),
            workPackageEndDate: dateInputValue(workPackage?.endDate || ''),
            wbsElementExternalID: workPackage?.wbsElementExternalID || '',
            type,
            resourceId, resourceName,
            deliveryServiceOrg, deliveryServiceOrgName, workItem, workItemName,
            plannedEffort: rawPlannedEffort,
            billingControlCategory: effectiveBillingCategory,
            quantity: rawQuantity,
            expenseCost: rawExpenseCost,
            expenseRevenue: isServiceWp
              ? rawExpenseRevenue
              : (type === 'expense' ? rawExpenseRevenue : (rawExpenseRevenue || (nonBillableRateRow ? '0' : ''))),
            costOverride: (type === 'team' || type === 'additional') && rawExpenseCost !== '',
            revenueOverride: !isServiceWp && (type === 'team' || type === 'additional') && !nonBillableRateRow && rawExpenseRevenue !== '',
            needsLiveCostLookup: (type === 'team' || type === 'additional') && rawExpenseCost === '',
            needsLiveRevenueLookup: !isServiceWp && (type === 'team' || type === 'additional') && !nonBillableRateRow && rawExpenseRevenue === '',
            status: isVerifiedCompleted ? (statusLower === 'updated' ? 'Updated' : 'Success') : (hasResults ? rawStatus : ''),
            reason: hasResults ? value(source, 'Reason') : '',
          }

          if (runValidation && !isVerifiedCompleted) {
            const errors: string[] = []
            const quantity = Number(rawQuantity)
            const plannedEffort = Number(rawPlannedEffort)
            const expenseCost = Number(rawExpenseCost)
            const expenseRevenue = Number(rawExpenseRevenue)
            const matchedBu = businessUnit
              ? DEMAND_BUSINESS_UNITS.find(bu => bu.label.toLowerCase() === businessUnit.toLowerCase() || bu.code === businessUnit)
              : undefined
            const orgDivisions = activeMasterData?.deliveryOrganizationDivisions || []
            const validResourceMatch = !resourceOptions?.length || resourceOptions.some(opt => opt.code.trim().toUpperCase() === row.resourceId.trim().toUpperCase())

            if (fakeSuccessError) {
              errors.push(fakeSuccessError)
            } else if (hasResults && statusLower === 'unknown') {
              errors.push('Verify in SAP')
            } else {
              if (!demandType) errors.push('* Demand Type required')
              else if (!validDemandType) errors.push('Invalid Demand Type')

              if (!rawWorkPackageId) errors.push('* Work Package required')
              else if (workPackageMismatchError || !workPackage) errors.push('Invalid Work Package')

              if (validDemandType) {
                const resLabel = type === 'team' ? 'Role' : type === 'additional' ? 'Resource Type' : 'Expense Type'
                if (!rawResourceInput) errors.push(`* ${resLabel} required`)
                else if (!row.resourceId || !validResourceMatch) errors.push(`Invalid ${resLabel}`)

                if (type === 'team' || type === 'additional') {
                  if (!row.deliveryServiceOrg) errors.push('* Delivery Org required')
                  else if (businessUnit && !matchedBu) errors.push('Invalid Business Unit')
                  else if (matchedBu && orgDivisions.length && !orgDivisions.some(org => org.division === matchedBu.code && org.code.trim().toUpperCase() === row.deliveryServiceOrg.trim().toUpperCase())) errors.push('Org-BU mismatch')
                } else {
                  if (rawDeliveryOrg) errors.push('Remove Delivery Org')
                  if (rawWorkItem) errors.push('Remove Work Item')
                }

                if (type === 'team') {
                  if (!rawPlannedEffort) errors.push('* Effort required')
                  else if (!Number.isFinite(plannedEffort) || plannedEffort <= 0) errors.push('Invalid Effort (>0)')
                  else if (row.resourceId.trim().toUpperCase() === 'T002' && !Number.isInteger(plannedEffort)) errors.push('Whole hours only')
                  else if (!/^\d+(?:\.\d{1,2})?$/.test(rawPlannedEffort)) errors.push('Effort max 2 decimals')
                } else if (rawPlannedEffort) {
                  errors.push('Remove Effort')
                }
              }

              if (isServiceWp) {
                if (rawBillingCategory) errors.push('Remove Billing Category')
              } else {
                if (!rawBillingCategory) errors.push('* Billing Category required')
                else if (!normalizedBillingCategory) errors.push('Invalid Billing Category')
              }

              if (validDemandType) {
                if (type === 'additional') {
                  if (!rawQuantity) errors.push('* Quantity required')
                  else if (!Number.isFinite(quantity) || quantity <= 0) errors.push('Invalid Quantity (>0)')
                  else if (!/^\d+(?:\.\d{1,3})?$/.test(rawQuantity)) errors.push('Qty max 3 decimals')
                } else if (rawQuantity) {
                  errors.push('Remove Quantity')
                }

                if (type === 'expense') {
                  if (!rawExpenseCost) errors.push('* Cost required')
                  else if (!Number.isFinite(expenseCost) || expenseCost <= 0) errors.push('Invalid Cost (>0)')
                  else if (!/^\d+(?:\.\d{1,2})?$/.test(rawExpenseCost)) errors.push('Cost max 2 decimals')
                } else if (rawExpenseCost) {
                  if (!Number.isFinite(expenseCost) || expenseCost < 0) errors.push('Invalid Cost (>=0)')
                  else if (!/^\d+(?:\.\d{1,2})?$/.test(rawExpenseCost)) errors.push('Cost max 2 decimals')
                }

                if (isServiceWp) {
                  if (rawExpenseRevenue) errors.push('Remove Revenue')
                } else if (rawExpenseRevenue) {
                  if (!Number.isFinite(expenseRevenue) || expenseRevenue < 0) errors.push('Invalid Revenue (>=0)')
                  else if (!/^\d+(?:\.\d{1,2})?$/.test(rawExpenseRevenue)) errors.push('Revenue max 2 decimals')
                  else if ((type === 'team' || type === 'additional') && nonBillableRateRow && expenseRevenue > 0) errors.push('Revenue must be 0')
                }
              }

              // Zero-Snapshot Direct Live SAP Comparison & Safety Guards (when Demand ID is present)
              if (rawDemandId && liveByDemandId) {
                const cmp = evaluateDemandAgainstLiveSap({
                  demandId: rawDemandId,
                  type,
                  validDemandType,
                  workPackageId,
                  isServiceWorkPackage: isServiceWp,
                  resourceId: row.resourceId,
                  resourceName: row.resourceName || row.resourceId,
                  deliveryServiceOrg: row.deliveryServiceOrg,
                  deliveryServiceOrgName: row.deliveryServiceOrgName || row.deliveryServiceOrg,
                  workItem: row.workItem,
                  workItemName: row.workItemName || row.workItem,
                  billingControlCategory: effectiveBillingCategory,
                  rawPlannedEffort,
                  rawQuantity,
                  rawExpenseCost,
                  rawExpenseRevenue,
                  resolveResourceLabel: resolveResLabelForDiff,
                  resolveOrgLabel: resolveOrgLabelForDiff,
                  resolveWorkItemLabel: resolveWiLabelForDiff,
                }, liveByDemandId, liveProjectStage)

                row.originalLiveDemand = cmp.matchedLive
                row.isStaffed = cmp.matchedLive?.isStaffed
                row.hasAmbiguousSapKey = cmp.matchedLive?.hasAmbiguousSapKey
                row.changeSummary = cmp.changeSummary
                row.changedFieldKeys = cmp.changedFieldKeys
                row.costRateChanged = cmp.costRateChanged
                row.revenueRateChanged = cmp.revenueRateChanged
                row.needsLiveCostLookup = cmp.needsLiveCostLookup
                row.needsLiveRevenueLookup = cmp.needsLiveRevenueLookup
                row.expenseCost = cmp.effectiveCost
                row.expenseRevenue = cmp.effectiveRevenue
                row.costOverride = cmp.costRateChanged
                row.revenueOverride = cmp.revenueRateChanged
                if (cmp.matchedLive?.costCurrency) row.costCurrency = cmp.matchedLive.costCurrency
                if (cmp.matchedLive?.revenueCurrency) row.revenueCurrency = cmp.matchedLive.revenueCurrency
                if (cmp.guardErrors.length) {
                  errors.push(...cmp.guardErrors)
                }
                if (cmp.action === 'unchanged' && !errors.length) {
                  // Mark temporarily for unchanged skip below
                  row.action = undefined
                } else {
                  row.action = 'update'
                }
              }
            }

            if (errors.length) {
              row.errors = errors
              row.error = errors.join('\n')
            }
          }
          return row
        })
      }

      // Phase 1: Instant preview before live SAP network requests finish
      const initialPackages = all.map(item => ({
        id: item.id,
        name: item.name,
        type: item.type,
        startDate: item.startDate,
        endDate: item.endDate,
        wbsElementExternalID: 'wbsElementExternalID' in item ? item.wbsElementExternalID : '',
      }))
      const initialRows = buildDemandRows(initialPackages, masterData || demandMasterDataRef.current, [], false)
      const initialPreserved = hasResults ? initialRows.filter(row => isCompletedStatus(row.status)) : []
      const initialSelected = hasResults
        ? initialRows.filter(row => !isCompletedStatus(row.status)).map(row => ({ ...row, status: '', reason: '' }))
        : initialRows
      demandPreservedRows.current = initialPreserved
      setDemandSkippedUnchanged(0)
      setDemandSkippedSuccess(initialPreserved.length)
      setDemandBulkValidating(true)
      setDemandBulkRows(initialSelected.length ? initialSelected : initialRows)
      setDemandBulkProgress(0)
      await new Promise<void>(resolve => window.setTimeout(resolve, 40))

      // Phase 2: Live SAP fetch + full Zero-Snapshot live comparison + validation + live Cost/Revenue rate lookup
      const [freshMasterData, freshWorkspace] = await Promise.all([
        projectService.getMasterData().catch(() => null),
        projectService.getWorkspace(projectId).catch(() => null),
      ])
      const liveMasterData = freshMasterData || masterData || demandMasterDataRef.current
      if (freshMasterData) {
        demandMasterDataRef.current = freshMasterData
        onMasterDataChange?.(freshMasterData)
      }
      if (freshWorkspace?.workPackages) {
        onWorkPackagesChange(freshWorkspace.workPackages)
      }
      const livePackages = freshWorkspace?.workPackages?.length
        ? freshWorkspace.workPackages.map(item => ({
          id: item.id,
          name: item.name,
          type: item.type === 'U' || item.type === 'service' ? 'service' : 'resource',
          startDate: item.startDate,
          endDate: item.endDate,
          wbsElementExternalID: item.wbsElementExternalID || '',
        }))
        : initialPackages
      const liveProjectStage = freshWorkspace?.project?.status || freshWorkspace?.project?.stage || projectContext.status || projectContext.stage
      const extraWorkItems: WorkPackageDemandDetailsResponse['workItems'] = []
      const liveDemandsByWp = new Map<string, WorkPackageDemandDetailsResponse['team']>()
      const allLiveGroupedDemands: GroupedSapDemand[] = []

      const failedDemandFetchWpIds: string[] = []
      // Fetch ALL work packages in this project so every existing Demand ID (across any WP) is verified live against SAP
      await limitedMap(livePackages, async pkg => {
        const details = await projectService.getWorkPackageDemandDetails({
          projectId,
          id: pkg.id,
          name: pkg.name,
          type: pkg.type,
        }).catch(() => null)
        if (!details) {
          failedDemandFetchWpIds.push(pkg.id)
          return
        }
        liveDemandsByWp.set(pkg.id, details.team || [])
        allLiveGroupedDemands.push(...groupSapDemandsForBulk(projectId, pkg.id, pkg.name, details.team))
        extraWorkItems.push(...(details.workItems || []), ...(details.availableWorkItems || []))
      })
      if (failedDemandFetchWpIds.length) {
        throw new Error(`Could not load live SAP demands for work package${failedDemandFetchWpIds.length === 1 ? '' : 's'} ${failedDemandFetchWpIds.join(', ')}. Please try uploading again so existing demands are not duplicated.`)
      }

      const liveByDemandId = buildDemandLiveLookup(allLiveGroupedDemands)
      const rows = buildDemandRows(livePackages, liveMasterData, extraWorkItems, true, liveDemandsByWp, liveByDemandId, liveProjectStage)

      // Guard 1: Detect Duplicate Demand ID within the uploaded Excel file (non-completed rows)
      const demandIdOccurrences = new Map<string, DemandBulkRow[]>()
      for (const row of rows) {
        if (isCompletedStatus(row.status)) continue
        const key = (row.demandId || '').trim().toUpperCase()
        if (!key) continue
        const list = demandIdOccurrences.get(key) || []
        list.push(row)
        demandIdOccurrences.set(key, list)
      }
      for (const dupRows of demandIdOccurrences.values()) {
        if (dupRows.length > 1) {
          for (const row of dupRows) {
            const msg = 'Duplicate Demand ID in Excel'
            row.action = 'update'
            row.errors = [...(row.errors || []), msg]
            row.error = row.errors.join('\n')
          }
        }
      }

      const canonicalNumStr = (raw: string | number | undefined) => {
        const text = String(raw ?? '').trim()
        if (!text) return ''
        const parsed = Number(text)
        return Number.isFinite(parsed) ? String(Number(parsed.toFixed(4))) : text.toUpperCase()
      }
      const wpTypeById = new Map(livePackages.map(pkg => [pkg.id.trim().toUpperCase(), { type: pkg.type, name: pkg.name }]))
      const buildLiveSapExact10ColKey = (item: GroupedSapDemand) => {
        const wpInfo = wpTypeById.get(item.workPackageId.trim().toUpperCase())
        const isServiceWp = isServiceWorkPackageType(wpInfo?.type, wpInfo?.name || item.workPackageName)
        const isNonBill = item.billingControlCategory === 'Non-Billable'
        const costVal = item.type === 'expense' ? item.totalCost : item.costRate
        const revVal = isServiceWp
          ? ''
          : item.type === 'expense'
            ? (item.totalRevenue > 0 ? String(item.totalRevenue) : '')
            : (isNonBill ? '0' : String(item.revenueRate))
        return JSON.stringify([
          item.type,
          item.workPackageId.trim().toUpperCase(),
          item.resourceId.trim().toUpperCase(),
          item.type === 'expense' ? '' : item.deliveryServiceOrg.trim().toUpperCase(),
          item.type === 'expense' ? '' : (item.workItem || '').trim().toUpperCase(),
          item.type === 'team' ? canonicalNumStr(item.effort) : '',
          isServiceWp ? '' : (isNonBill ? 'NON-BILLABLE' : 'BILLABLE'),
          item.type === 'additional' ? canonicalNumStr(item.effort) : '',
          canonicalNumStr(costVal),
          canonicalNumStr(revVal),
        ])
      }
      const buildRowExact10ColKey = (row: DemandBulkRow) => {
        const isServiceRow = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
        const billingNorm = isServiceRow
          ? ''
          : row.billingControlCategory.trim()
            ? (row.billingControlCategory.trim().toLowerCase().includes('non') ? 'NON-BILLABLE' : 'BILLABLE')
            : ''
        return JSON.stringify([
          row.type,
          (row.workPackageId || row.workPackageName || '').trim().toUpperCase(),
          (row.resourceId || row.resourceName || '').trim().toUpperCase(),
          row.type === 'expense' ? '' : (row.deliveryServiceOrg || row.deliveryServiceOrgName || '').trim().toUpperCase(),
          row.type === 'expense' ? '' : (row.workItem || row.workItemName || '').trim().toUpperCase(),
          row.type === 'team' ? canonicalNumStr(row.plannedEffort) : '',
          billingNorm,
          row.type === 'additional' ? canonicalNumStr(row.quantity) : '',
          canonicalNumStr(row.expenseCost),
          isServiceRow ? '' : canonicalNumStr(row.expenseRevenue),
        ])
      }
      const markDuplicateRow = (row: DemandBulkRow) => {
        const msg = 'Duplicate row'
        if (!row.errors?.includes(msg)) {
          row.errors = [...(row.errors || []), msg]
          row.error = row.errors.join('\n')
        }
      }
      const liveSapExact10ColKeys = new Set(allLiveGroupedDemands.map(buildLiveSapExact10ColKey))

      let skippedUnchangedDemands = 0
      let workingRows: DemandBulkRow[] = []
      if (!hasResults) {
        // Without hidden Demand ID:
        // Pass 1: Skip untouched pre-loaded existing SAP rows (exact match on all fields)
        // Duplicate Guard: Flag remaining rows whose ALL 10 columns (A-J) identically match an existing SAP row or another uploaded row
        // Pass 2: For remaining valid rows matching an unclaimed SAP demand key (WP + Type + Resource + Org + WorkItem + Billing),
        //         treat edited Effort / Quantity / Cost / Revenue as an Update on that existing SAP demand.
        const existingPoolByWp = new Map<string, GroupedSapDemand[]>()
        for (const grouped of allLiveGroupedDemands) {
          const key = grouped.workPackageId.trim().toUpperCase()
          const list = existingPoolByWp.get(key) || []
          list.push(grouped)
          existingPoolByWp.set(key, list)
        }
        const nearlyEq = (a: number, b: number, tol = 0.05) => Math.abs(a - b) <= tol
        const remainingAfterSkip: DemandBulkRow[] = []
        for (const row of rows) {
          if (row.error) {
            remainingAfterSkip.push(row)
            continue
          }
          const pool = row.workPackageId ? existingPoolByWp.get(row.workPackageId.trim().toUpperCase()) : undefined
          if (!pool?.length) {
            remainingAfterSkip.push(row)
            continue
          }
          const isServiceRow = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
          const rowBilling = row.billingControlCategory.trim().toLowerCase().includes('non') ? 'Non-Billable' : 'Billable'
          const rowEff = row.type === 'team' ? numeric(row.plannedEffort) : row.type === 'additional' ? numeric(row.quantity) : 0
          const rowCost = numeric(row.expenseCost)
          const rowRev = numeric(row.expenseRevenue)
          const exactIdx = pool.findIndex(item => {
            if (item.type !== row.type) return false
            if (item.resourceId.toUpperCase() !== row.resourceId.trim().toUpperCase()) return false
            if (!isServiceRow && item.billingControlCategory !== rowBilling) return false
            if (item.type === 'team' || item.type === 'additional') {
              if (item.deliveryServiceOrg.toUpperCase() !== row.deliveryServiceOrg.trim().toUpperCase()) return false
              if (item.workItem.toUpperCase() !== (row.workItem || '').trim().toUpperCase()) return false
              if (!nearlyEq(rowEff, item.effort, 0.01)) return false
              if (row.expenseCost.trim() !== '' && !nearlyEq(rowCost, item.costRate) && !nearlyEq(rowCost, item.totalCost)) return false
              if (!isServiceRow && row.expenseRevenue.trim() !== '' && !nearlyEq(rowRev, item.revenueRate) && !nearlyEq(rowRev, item.totalRevenue)) return false
              return true
            }
            if (!nearlyEq(rowCost, item.totalCost)) return false
            if (!isServiceRow && row.expenseRevenue.trim() !== '' && !nearlyEq(rowRev, item.totalRevenue)) return false
            if (!isServiceRow && row.expenseRevenue.trim() === '' && item.totalRevenue > 0.01) return false
            return true
          })
          if (exactIdx >= 0) {
            pool.splice(exactIdx, 1)
            skippedUnchangedDemands += 1
            continue
          }
          remainingAfterSkip.push(row)
        }

        // Exact 10-column duplicate detection on remaining rows (even 1 column difference is treated as distinct)
        const remainingExactGroups = new Map<string, DemandBulkRow[]>()
        for (const row of remainingAfterSkip) {
          if (isCompletedStatus(row.status)) continue
          const exactKey = buildRowExact10ColKey(row)
          if (liveSapExact10ColKeys.has(exactKey)) {
            markDuplicateRow(row)
          }
          const list = remainingExactGroups.get(exactKey) || []
          list.push(row)
          remainingExactGroups.set(exactKey, list)
        }
        for (const dupGroup of remainingExactGroups.values()) {
          if (dupGroup.length > 1) {
            for (const row of dupGroup) markDuplicateRow(row)
          }
        }

        const deliveryOrgOptionsForDiff: Option[] = [...(liveMasterData?.deliveryOrganizationDivisions || []), ...(liveMasterData?.orgIds || [])]
        const resolveResLabel = (code: string, dType: 'team' | 'additional' | 'expense') => {
          const opts = dType === 'team'
            ? liveMasterData?.teamRoles
            : dType === 'additional'
              ? liveMasterData?.additionalResourceTypes
              : liveMasterData?.expenseTypes
          return resolveOptionName(code, opts) || code
        }
        const resolveOrgLabel = (code: string) => resolveOptionName(code, deliveryOrgOptionsForDiff) || code
        const resolveWiLabel = (code: string, wpId: string) => resolveWorkItemName(code, wpId, extraWorkItems) || code

        for (const row of remainingAfterSkip) {
          if (!row.error && row.workPackageId) {
            const pool = existingPoolByWp.get(row.workPackageId.trim().toUpperCase())
            if (pool?.length) {
              const isServiceRow = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
              const rowBilling = row.billingControlCategory.trim().toLowerCase().includes('non') ? 'Non-Billable' : 'Billable'
              const keyIdx = pool.findIndex(item => {
                if (item.hasAmbiguousSapKey) return false
                if (item.type !== row.type) return false
                if (item.resourceId.toUpperCase() !== row.resourceId.trim().toUpperCase()) return false
                if (!isServiceRow && item.billingControlCategory !== rowBilling) return false
                if (item.type === 'team' || item.type === 'additional') {
                  if (item.deliveryServiceOrg.toUpperCase() !== row.deliveryServiceOrg.trim().toUpperCase()) return false
                  if (item.workItem.toUpperCase() !== (row.workItem || '').trim().toUpperCase()) return false
                }
                return true
              })
              if (keyIdx >= 0) {
                const matchedExisting = pool.splice(keyIdx, 1)[0]
                const cmp = evaluateDemandAgainstLiveSap({
                  demandId: matchedExisting.demandId,
                  type: row.type,
                  validDemandType: true,
                  workPackageId: row.workPackageId,
                  isServiceWorkPackage: isServiceRow,
                  resourceId: row.resourceId,
                  resourceName: row.resourceName || row.resourceId,
                  deliveryServiceOrg: row.deliveryServiceOrg,
                  deliveryServiceOrgName: row.deliveryServiceOrgName || row.deliveryServiceOrg,
                  workItem: row.workItem,
                  workItemName: row.workItemName || row.workItem,
                  billingControlCategory: isServiceRow ? 'Non-Billable' : rowBilling,
                  rawPlannedEffort: row.plannedEffort,
                  rawQuantity: row.quantity,
                  rawExpenseCost: row.expenseCost,
                  rawExpenseRevenue: isServiceRow ? '' : row.expenseRevenue,
                  resolveResourceLabel: resolveResLabel,
                  resolveOrgLabel,
                  resolveWorkItemLabel: resolveWiLabel,
                }, liveByDemandId, liveProjectStage)
                if (cmp.action === 'unchanged' && !cmp.guardErrors.length) {
                  skippedUnchangedDemands += 1
                  continue
                }
                row.demandId = matchedExisting.demandId
                row.originalLiveDemand = cmp.matchedLive
                row.isStaffed = cmp.matchedLive?.isStaffed
                row.hasAmbiguousSapKey = cmp.matchedLive?.hasAmbiguousSapKey
                row.changeSummary = cmp.changeSummary
                row.changedFieldKeys = cmp.changedFieldKeys
                row.costRateChanged = cmp.costRateChanged
                row.revenueRateChanged = cmp.revenueRateChanged
                row.needsLiveCostLookup = cmp.needsLiveCostLookup
                row.needsLiveRevenueLookup = cmp.needsLiveRevenueLookup
                row.expenseCost = cmp.effectiveCost
                row.expenseRevenue = cmp.effectiveRevenue
                row.costOverride = cmp.costRateChanged
                row.revenueOverride = cmp.revenueRateChanged
                if (cmp.matchedLive?.costCurrency) row.costCurrency = cmp.matchedLive.costCurrency
                if (cmp.matchedLive?.revenueCurrency) row.revenueCurrency = cmp.matchedLive.revenueCurrency
                row.action = 'update'
                if (cmp.guardErrors.length) {
                  row.errors = [...(row.errors || []), ...cmp.guardErrors]
                  row.error = row.errors.join('\n')
                }
              }
            }
          }
          workingRows.push(row)
        }
      } else {
        workingRows = rows
        const reuploadPoolByWp = new Map<string, GroupedSapDemand[]>()
        for (const grouped of allLiveGroupedDemands) {
          const key = grouped.workPackageId.trim().toUpperCase()
          const list = reuploadPoolByWp.get(key) || []
          list.push(grouped)
          reuploadPoolByWp.set(key, list)
        }
        const reuploadDeliveryOrgs: Option[] = [...(liveMasterData?.deliveryOrganizationDivisions || []), ...(liveMasterData?.orgIds || [])]
        const resolveReuploadResLabel = (code: string, dType: 'team' | 'additional' | 'expense') => {
          const opts = dType === 'team'
            ? liveMasterData?.teamRoles
            : dType === 'additional'
              ? liveMasterData?.additionalResourceTypes
              : liveMasterData?.expenseTypes
          return resolveOptionName(code, opts) || code
        }
        const resolveReuploadOrgLabel = (code: string) => resolveOptionName(code, reuploadDeliveryOrgs) || code
        const resolveReuploadWiLabel = (code: string, wpId: string) => resolveWorkItemName(code, wpId, extraWorkItems) || code

        // Match failed/retried Result rows back to existing SAP demands by unique business key
        // so edited existing demands remain updates instead of turning into duplicate creates.
        for (const row of workingRows) {
          if (isCompletedStatus(row.status) || row.action === 'update' || row.error || !row.workPackageId) continue
          const pool = reuploadPoolByWp.get(row.workPackageId.trim().toUpperCase())
          if (!pool?.length) continue
          const isServiceRow = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
          const rowBilling = row.billingControlCategory.trim().toLowerCase().includes('non') ? 'Non-Billable' : 'Billable'
          const matchingIndices = pool
            .map((item, idx) => {
              if (item.hasAmbiguousSapKey) return -1
              if (item.type !== row.type) return -1
              if (item.resourceId.toUpperCase() !== row.resourceId.trim().toUpperCase()) return -1
              if (!isServiceRow && item.billingControlCategory !== rowBilling) return -1
              if (item.type === 'team' || item.type === 'additional') {
                if (item.deliveryServiceOrg.toUpperCase() !== row.deliveryServiceOrg.trim().toUpperCase()) return -1
                if (item.workItem.toUpperCase() !== (row.workItem || '').trim().toUpperCase()) return -1
              }
              return idx
            })
            .filter(idx => idx >= 0)
          if (matchingIndices.length === 1) {
            const matchedExisting = pool.splice(matchingIndices[0], 1)[0]
            const cmp = evaluateDemandAgainstLiveSap({
              demandId: matchedExisting.demandId,
              type: row.type,
              validDemandType: true,
              workPackageId: row.workPackageId,
              isServiceWorkPackage: isServiceRow,
              resourceId: row.resourceId,
              resourceName: row.resourceName || row.resourceId,
              deliveryServiceOrg: row.deliveryServiceOrg,
              deliveryServiceOrgName: row.deliveryServiceOrgName || row.deliveryServiceOrg,
              workItem: row.workItem,
              workItemName: row.workItemName || row.workItem,
              billingControlCategory: isServiceRow ? 'Non-Billable' : rowBilling,
              rawPlannedEffort: row.plannedEffort,
              rawQuantity: row.quantity,
              rawExpenseCost: row.expenseCost,
              rawExpenseRevenue: isServiceRow ? '' : row.expenseRevenue,
              resolveResourceLabel: resolveReuploadResLabel,
              resolveOrgLabel: resolveReuploadOrgLabel,
              resolveWorkItemLabel: resolveReuploadWiLabel,
            }, liveByDemandId, liveProjectStage)
            if (cmp.action !== 'unchanged' || cmp.guardErrors.length) {
              row.demandId = matchedExisting.demandId
              row.originalLiveDemand = cmp.matchedLive
              row.isStaffed = cmp.matchedLive?.isStaffed
              row.hasAmbiguousSapKey = cmp.matchedLive?.hasAmbiguousSapKey
              row.changeSummary = cmp.changeSummary
              row.changedFieldKeys = cmp.changedFieldKeys
              row.costRateChanged = cmp.costRateChanged
              row.revenueRateChanged = cmp.revenueRateChanged
              row.needsLiveCostLookup = cmp.needsLiveCostLookup
              row.needsLiveRevenueLookup = cmp.needsLiveRevenueLookup
              row.expenseCost = cmp.effectiveCost
              row.expenseRevenue = cmp.effectiveRevenue
              row.costOverride = cmp.costRateChanged
              row.revenueOverride = cmp.revenueRateChanged
              if (cmp.matchedLive?.costCurrency) row.costCurrency = cmp.matchedLive.costCurrency
              if (cmp.matchedLive?.revenueCurrency) row.revenueCurrency = cmp.matchedLive.revenueCurrency
              row.action = 'update'
              if (cmp.guardErrors.length) {
                row.errors = [...(row.errors || []), ...cmp.guardErrors]
                row.error = row.errors.join('\n')
              }
            }
          }
        }

        const reuploadExactGroups = new Map<string, DemandBulkRow[]>()
        for (const row of workingRows) {
          if (isCompletedStatus(row.status)) continue
          const exactKey = buildRowExact10ColKey(row)
          if (row.action !== 'update' && liveSapExact10ColKeys.has(exactKey)) {
            markDuplicateRow(row)
          }
          const list = reuploadExactGroups.get(exactKey) || []
          list.push(row)
          reuploadExactGroups.set(exactKey, list)
        }
        for (const dupGroup of reuploadExactGroups.values()) {
          if (dupGroup.length > 1) {
            for (const row of dupGroup) markDuplicateRow(row)
          }
        }
      }

      // Guard 4: Block creating new demands on Closed / Completed projects (matching Manual & SAP)
      if (classifyDemandProjectStage(liveProjectStage).isClosedOrCompleted) {
        for (const row of workingRows) {
          if (isCompletedStatus(row.status) || row.action === 'update') continue
          const stageMsg = `Project is ${liveProjectStage || 'Closed/Completed'} (read-only)`
          if (!row.errors?.includes(stageMsg)) {
            row.errors = [...(row.errors || []), stageMsg]
            row.error = row.errors.join('\n')
          }
        }
      }

      // Guard 5: Detect conflicting Cost / Revenue rate overrides targeting the exact same SAP condition key in one upload
      const activeNonCompleted = workingRows.filter(row => !isCompletedStatus(row.status) && !row.error && (row.type === 'team' || row.type === 'additional'))
      const costRateGroups = new Map<string, Array<{ row: DemandBulkRow; rate: number }>>()
      const revRateGroups = new Map<string, Array<{ row: DemandBulkRow; rate: number }>>()
      for (const row of activeNonCompleted) {
        if (row.costOverride && row.expenseCost.trim() !== '' && Number.isFinite(Number(row.expenseCost))) {
          const cKey = JSON.stringify([row.workPackageId.toUpperCase(), row.resourceId.toUpperCase(), row.deliveryServiceOrg.toUpperCase(), (row.workItem || '').toUpperCase()])
          const list = costRateGroups.get(cKey) || []
          list.push({ row, rate: Number(row.expenseCost) })
          costRateGroups.set(cKey, list)
        }
        if (row.revenueOverride && !isRowNonBillable(row.billingControlCategory) && row.expenseRevenue.trim() !== '' && Number.isFinite(Number(row.expenseRevenue))) {
          const rKey = JSON.stringify([row.workPackageId.toUpperCase(), row.resourceId.toUpperCase(), row.deliveryServiceOrg.toUpperCase()])
          const list = revRateGroups.get(rKey) || []
          list.push({ row, rate: Number(row.expenseRevenue) })
          revRateGroups.set(rKey, list)
        }
      }
      for (const entries of costRateGroups.values()) {
        if (entries.length > 1 && entries.some(e => Math.abs(e.rate - entries[0].rate) > 0.01)) {
          for (const { row } of entries) {
            row.errors = [...(row.errors || []), 'Conflicting Cost rate for same Role/Org']
            row.error = row.errors.join('\n')
          }
        }
      }
      for (const entries of revRateGroups.values()) {
        if (entries.length > 1 && entries.some(e => Math.abs(e.rate - entries[0].rate) > 0.01)) {
          for (const { row } of entries) {
            row.errors = [...(row.errors || []), 'Conflicting Revenue rate for same Role/Org']
            row.error = row.errors.join('\n')
          }
        }
      }

      const liveCompanyCode = codeFromDisplayValue(freshWorkspace?.project?.contractingCompanyCode || '') || projectCompanyCode
      const liveCustomerCode = (freshWorkspace?.project?.customerCode || projectContext.customerCode || '').trim()
      const liveCurrency = codeFromDisplayValue(freshWorkspace?.project?.currency || '') || projectCurrency || 'USD'

      // Fetch live SAP Cost & Revenue rates independently for Role / Additional Resource rows needing lookup
      const rateTargetRows = workingRows.filter(row =>
        !row.error &&
        !isCompletedStatus(row.status) &&
        (row.type === 'team' || row.type === 'additional') &&
        row.resourceId &&
        row.deliveryServiceOrg &&
        (row.needsLiveCostLookup || row.needsLiveRevenueLookup),
      )
      workingRows.forEach(row => {
        if (!row.costCurrency) row.costCurrency = liveCurrency
        if (!row.revenueCurrency) row.revenueCurrency = liveCurrency
      })
      if (rateTargetRows.length) {
        const costLookupMap = new Map<string, DemandBulkRow>()
        const revenueTargetRows: DemandBulkRow[] = []
        for (const row of rateTargetRows) {
          if (row.needsLiveCostLookup) {
            const costKey = JSON.stringify([row.workPackageId, row.resourceId, row.deliveryServiceOrg, row.workItem || ''])
            if (!costLookupMap.has(costKey)) costLookupMap.set(costKey, row)
          }
          if (row.needsLiveRevenueLookup) {
            if (isRowNonBillable(row.billingControlCategory)) {
              row.expenseRevenue = '0'
              row.revenueCurrency = liveCurrency
            } else {
              revenueTargetRows.push(row)
            }
          }
        }
        const costResults = new Map<string, { rate: string; currency: string }>()
        const costEntries = [...costLookupMap.entries()]
        const costPromise = limitedMap(costEntries, async ([key, sampleRow]) => {
          const result = await projectService.getDemandCostRate({
            includeStandardCost: true,
            projectId,
            workPackageId: sampleRow.workPackageId,
            workPackageStartDate: sampleRow.workPackageStartDate || undefined,
            workPackageEndDate: sampleRow.workPackageEndDate || undefined,
            wbsElementExternalID: sampleRow.wbsElementExternalID || undefined,
            workItem: sampleRow.workItem || undefined,
            activityType: sampleRow.resourceId,
            deliveryServiceOrg: sampleRow.deliveryServiceOrg,
            companyCode: liveCompanyCode || undefined,
          }).catch(() => null)
          const rawRate = result?.costPerHour ?? result?.standardCost?.costPerHour ?? null
          const numericRate = rawRate != null && Number.isFinite(Number(rawRate)) ? Number(rawRate) : 0
          costResults.set(key, {
            rate: String(Math.round(numericRate * 100) / 100),
            currency: result?.currency || liveCurrency,
          })
        })
        const revenuePromise = revenueTargetRows.length
          ? projectService.recalculateDemandRevenueRates({
            projectId,
            customer: liveCustomerCode,
            salesOrganization: liveCompanyCode || undefined,
            rows: revenueTargetRows.map(row => ({
              type: row.type,
              material: row.resourceId,
              deliveryServiceOrg: row.deliveryServiceOrg,
              workItem: row.workItem || '',
              workPackage: row.workPackageId,
              workPackageStartDate: row.workPackageStartDate || undefined,
              workPackageEndDate: row.workPackageEndDate || undefined,
              billable: true,
            })),
          }).catch(() => null)
          : Promise.resolve(null)
        const [, revenueResponse] = await Promise.all([costPromise, revenuePromise])
        for (const row of rateTargetRows) {
          if (row.needsLiveCostLookup) {
            const costKey = JSON.stringify([row.workPackageId, row.resourceId, row.deliveryServiceOrg, row.workItem || ''])
            const fetchedCost = costResults.get(costKey)
            row.expenseCost = fetchedCost?.rate ?? '0'
            row.costCurrency = fetchedCost?.currency || liveCurrency
          }
        }
        revenueTargetRows.forEach((row, idx) => {
          const fetchedRev = revenueResponse?.rates?.[idx]
          const numericRev = fetchedRev?.rate != null && Number.isFinite(Number(fetchedRev.rate)) ? Number(fetchedRev.rate) : 0
          row.expenseRevenue = String(Math.round(numericRev * 100) / 100)
          row.revenueCurrency = fetchedRev?.currency || liveCurrency
        })
      }

      demandPreservedRows.current = hasResults
        ? workingRows.filter(row => isCompletedStatus(row.status))
        : []
      const selectedRows = hasResults
        ? workingRows.filter(row => !isCompletedStatus(row.status)).map(row => ({ ...row, status: '', reason: '' }))
        : workingRows
      if (!selectedRows.length) {
        setDemandSkippedUnchanged(skippedUnchangedDemands)
        setDemandBulkRows([])
        throw new Error(
          skippedUnchangedDemands > 0
            ? `No new or modified demand rows found (${skippedUnchangedDemands} existing SAP demand${skippedUnchangedDemands === 1 ? '' : 's'} unchanged). Edit an existing row or add a new row before uploading.`
            : 'All rows in this result workbook already succeeded in SAP. Nothing left to upload.',
        )
      }
      setDemandSkippedUnchanged(skippedUnchangedDemands)
      setDemandSkippedSuccess(demandPreservedRows.current.length)
      setDemandBulkRows(selectedRows)
      setDemandBulkProgress(0)
    } catch (error) {
      onMessage({ type: 'error', title: 'Unable to read demand workbook', message: error instanceof Error ? error.message : 'Check the demand upload workbook and try again.' })
    } finally {
      setDemandBulkValidating(false)
    }
  }
  const executeDemandBulkRows = async (
    initialRows: DemandBulkRow[],
    targetIndices: number[],
    progressLabel = 'Posting demand records',
    keepWorkingOpen = false,
  ) => {
    if (!targetIndices.length) return
    const targetIndexSet = new Set(targetIndices)
    const rows = initialRows.map((row, index) => {
      const isServiceWp = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
      const normalizedCost = row.expenseCost.trim() || '0'
      const normalizedRevenue = isServiceWp ? '' : (row.type === 'expense' ? row.expenseRevenue.trim() : (row.expenseRevenue.trim() || '0'))
      if (targetIndexSet.has(index)) return { ...row, expenseCost: normalizedCost, expenseRevenue: normalizedRevenue, status: '', reason: '' }
      if (row.error && !row.status) return { ...row, status: 'Failed', reason: row.error }
      return { ...row }
    })
    const batchSize = 20
    setDemandBulkProgressLabel(progressLabel)
    setDemandBulkWorking(true); setDemandBulkProgress(keepWorkingOpen ? 25 : 0)
    const affectedWorkPackageIds = new Set<string>()
    const refreshAffectedSummaries = async () => {
      if (!affectedWorkPackageIds.size) return
      const targetPackages = all.filter(item => affectedWorkPackageIds.has(item.id))
      const refreshedEntries = await limitedMap(targetPackages, async item => [
        item.id,
        await fetchWorkPackageBudgetSummary(projectId, { id: item.id, name: item.name, type: item.type }, projectCurrency),
      ] as const)
      onBudgetSummariesChange(current => ({ ...current, ...Object.fromEntries(refreshedEntries) }))
      window.dispatchEvent(new CustomEvent('demand-set-bulk-updated', { detail: { projectId, workPackageIds: [...affectedWorkPackageIds] } }))
    }
    try {
      // Step 1: Save custom/edited Cost & Revenue condition rates in SAP BEFORE updating/creating demands
      const costRateChanges = new Map<string, Parameters<typeof projectService.saveDemandCostRate>[0]>()
      const revenueRateChanges = new Map<string, Parameters<typeof projectService.saveDemandRevenueRate>[0]>()
      const rateSaveWarnings = new Map<number, string[]>()
      const customerCode = (projectContext.customerCode || '').trim()
      const defaultCurrency = projectCurrency || 'USD'
      targetIndices.forEach(index => {
        const row = rows[index]
        if (row.type !== 'team' && row.type !== 'additional') return
        if (!row.resourceId || !row.deliveryServiceOrg) return
        const shouldSaveCost = row.action === 'update' ? Boolean(row.costRateChanged) : Boolean(row.costOverride)
        if (shouldSaveCost && Number.isFinite(Number(row.expenseCost)) && Number(row.expenseCost) >= 0) {
          const costKey = JSON.stringify([row.workPackageId, row.resourceId, row.deliveryServiceOrg, row.workItem || ''])
          costRateChanges.set(costKey, {
            projectId,
            workPackageId: row.workPackageId,
            workPackageStartDate: row.workPackageStartDate || undefined,
            workPackageEndDate: row.workPackageEndDate || undefined,
            wbsElementExternalID: row.wbsElementExternalID || undefined,
            workItem: row.workItem || undefined,
            activityType: row.resourceId,
            deliveryServiceOrg: row.deliveryServiceOrg,
            companyCode: projectCompanyCode || undefined,
            rate: row.expenseCost,
            currency: row.costCurrency || defaultCurrency,
            unit: row.type === 'additional'
              ? (() => {
                const rawUnit = row.originalLiveDemand?.unitOfMeasure?.trim() || ''
                return rawUnit && !/^activity unit$/i.test(rawUnit) ? rawUnit : 'AU'
              })()
              : 'H',
          })
        }
        const isServiceWp = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
        const isNonBillable = row.billingControlCategory.trim().toLowerCase().includes('non')
        const shouldSaveRev = !isServiceWp && (row.action === 'update' ? Boolean(row.revenueRateChanged) : Boolean(row.revenueOverride))
        if (shouldSaveRev && !isNonBillable && customerCode && Number.isFinite(Number(row.expenseRevenue)) && Number(row.expenseRevenue) >= 0) {
          const revKey = JSON.stringify([row.workPackageId, row.resourceId, row.deliveryServiceOrg])
          revenueRateChanges.set(revKey, {
            material: row.resourceId,
            deliveryServiceOrg: row.deliveryServiceOrg,
            customer: customerCode,
            workPackage: row.workPackageId,
            workPackageStartDate: row.workPackageStartDate || undefined,
            workPackageEndDate: row.workPackageEndDate || undefined,
            rate: row.expenseRevenue,
            currency: row.revenueCurrency || defaultCurrency,
            unit: row.type === 'team' ? 'H' : (row.originalLiveDemand?.unitOfMeasure || undefined),
          })
        }
      })
      for (const [key, change] of revenueRateChanges) {
        try {
          await projectService.saveDemandRevenueRate(change)
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to save custom revenue rate in SAP.'
          targetIndices.forEach(idx => {
            const r = rows[idx]
            if (JSON.stringify([r.workPackageId, r.resourceId, r.deliveryServiceOrg]) === key) {
              rateSaveWarnings.set(idx, [...(rateSaveWarnings.get(idx) || []), `Revenue rate not saved: ${msg}`])
            }
          })
        }
      }
      for (const [key, change] of costRateChanges) {
        try {
          await projectService.saveDemandCostRate(change)
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to save custom cost rate in SAP.'
          targetIndices.forEach(idx => {
            const r = rows[idx]
            if (JSON.stringify([r.workPackageId, r.resourceId, r.deliveryServiceOrg, r.workItem || '']) === key) {
              rateSaveWarnings.set(idx, [...(rateSaveWarnings.get(idx) || []), `Cost rate not saved: ${msg}`])
            }
          })
        }
      }

      const updateIndices = targetIndices.filter(index => rows[index].action === 'update')
      const createIndices = targetIndices.filter(index => rows[index].action !== 'update')
      let processed = 0

      // Step 2: Update existing SAP demands sequentially (exact WorkPackageDetail.tsx Manual Edit parity)
      for (const rowIdx of updateIndices) {
        const row = rows[rowIdx]
        const live = row.originalLiveDemand
        if (!live) {
          row.status = 'Failed'
          row.reason = 'Original SAP demand reference missing. Re-upload workbook to refresh.'
          processed += 1
          setDemandBulkRows([...rows]); setDemandBulkProgress(Math.round(processed / targetIndices.length * 100))
          continue
        }
        const warnings = rateSaveWarnings.get(rowIdx) || []
        if (warnings.length) {
          row.status = 'Failed'
          row.reason = formatDemandReasonWithNames(warnings.join(' '), row)
          processed += 1
          setDemandBulkRows([...rows]); setDemandBulkProgress(Math.round(processed / targetIndices.length * 100))
          continue
        }
        const keys = new Set(row.changedFieldKeys || [])
        const isServiceWp = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
        const targetEffortStr = row.type === 'team' ? row.plannedEffort : row.type === 'additional' ? row.quantity : ''
        const targetEffortNum = numeric(targetEffortStr)
        const isNonBillable = isServiceWp || row.billingControlCategory.trim().toLowerCase().includes('non')
        const patchFields: Partial<CreateDemandRequest> = {}
        if (keys.has('resourceId')) patchFields.resourceId = row.resourceId
        if (keys.has('deliveryServiceOrg')) patchFields.deliveryServiceOrg = row.deliveryServiceOrg
        if (keys.has('workitem')) patchFields.workitem = row.workItem
        if (keys.has('effort') || (row.type === 'team' && row.resourceId.trim().toUpperCase() === 'T002')) {
          patchFields.effort = targetEffortStr
        }
        if (!isServiceWp && keys.has('billingControlCategory')) patchFields.billingControlCategory = row.billingControlCategory
        if (row.type === 'expense') {
          if (keys.has('expenseCost')) patchFields.expenseCost = row.expenseCost || '0'
          if (!isServiceWp && keys.has('expenseRevenue')) patchFields.expenseRevenue = row.expenseRevenue || '0'
        } else {
          // Recalculate planned totals when Cost/Revenue rate, Effort/Qty, or Billing Category changes
          if (keys.has('expenseCost') || keys.has('effort') || keys.has('resourceId') || keys.has('deliveryServiceOrg')) {
            const costRate = numeric(row.expenseCost)
            if (costRate > 0 || keys.has('expenseCost')) {
              patchFields.expenseCost = String(Math.round(costRate * targetEffortNum * 100) / 100)
            }
          }
          if (!isServiceWp && (keys.has('expenseRevenue') || keys.has('effort') || keys.has('billingControlCategory') || keys.has('resourceId') || keys.has('deliveryServiceOrg'))) {
            const revRate = isNonBillable ? 0 : numeric(row.expenseRevenue)
            patchFields.expenseRevenue = isNonBillable
              ? '0'
              : String(Math.round(revRate * targetEffortNum * 100) / 100)
          }
        }
        const originalPayload: CreateDemandRequest = {
          projectId: live.sapKey.projectId,
          workPackageId: live.sapKey.workPackageId,
          workPackageName: live.sapKey.workPackageName,
          type: live.type,
          resourceId: live.sapKey.resourceId,
          roleName: live.roleName,
          deliveryServiceOrg: live.sapKey.deliveryServiceOrg,
          workitem: live.sapKey.workitem,
          effort: String(live.effort),
          billingControlCategory: live.billingControlCategory,
          expenseCost: String(live.totalCost),
          expenseRevenue: String(live.totalRevenue),
          sapDeleteKeys: [live.sapKey],
        }
        try {
          await projectService.updateDemand({
            type: live.type,
            original: originalPayload,
            fields: patchFields,
          })
          row.status = 'Updated'
          const changeText = row.changeSummary?.length ? `Updated: ${row.changeSummary.join('; ')}` : 'Updated in SAP'
          row.reason = formatDemandReasonWithNames([changeText, ...warnings].filter(Boolean).join(' '), row)
          affectedWorkPackageIds.add(row.workPackageId)
        } catch (error) {
          const reason = error instanceof ApiError ? error.message : 'SAP did not confirm the demand update. Click Verify & Retry to check live SAP safely.'
          const unknown = !(error instanceof ApiError) || error.status >= 500
          row.status = unknown ? 'Unknown' : 'Failed'
          row.reason = formatDemandReasonWithNames([reason, ...warnings].filter(Boolean).join(' '), row)
        }
        processed += 1
        setDemandBulkRows([...rows]); setDemandBulkProgress(Math.round(processed / targetIndices.length * 100))
      }

      // Step 3: Create new SAP demands in batches of 20 (stays well under SAP's 90s batch timeout)
      const safeCreateIndices = createIndices.filter(index => {
        const warnings = rateSaveWarnings.get(index) || []
        if (warnings.length) {
          const row = rows[index]
          row.status = 'Failed'
          row.reason = formatDemandReasonWithNames(warnings.join(' '), row)
          processed += 1
          return false
        }
        return true
      })
      if (safeCreateIndices.length !== createIndices.length) {
        setDemandBulkRows([...rows]); setDemandBulkProgress(Math.round(processed / targetIndices.length * 100))
      }
      for (let offset = 0; offset < safeCreateIndices.length; offset += batchSize) {
        const batchIndices = safeCreateIndices.slice(offset, offset + batchSize)
        const batch = batchIndices.map(index => rows[index])
        try {
          const response = await projectService.createDemandsBatch({
            projectId,
            demands: batch.map(row => {
              const isServiceWp = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
              const effort = row.type === 'team' ? row.plannedEffort : row.type === 'additional' ? row.quantity : ''
              const isNonBillable = isServiceWp || row.billingControlCategory.trim().toLowerCase().includes('non')
              const computedCost = row.type === 'expense'
                ? (row.expenseCost || '0')
                : String(Math.round(Number(row.expenseCost || 0) * Number(effort || 0) * 100) / 100)
              const computedRevenue = isServiceWp
                ? '0'
                : row.type === 'expense'
                  ? (row.expenseRevenue || '0')
                  : (isNonBillable ? '0' : String(Math.round(Number(row.expenseRevenue || 0) * Number(effort || 0) * 100) / 100))
              return {
                workPackageId: row.workPackageId, workPackageName: row.workPackageName, workPackageType: row.workPackageType,
                type: row.type, resourceId: row.resourceId, deliveryServiceOrg: row.deliveryServiceOrg,
                workitem: row.workItem, effort,
                billingControlCategory: isServiceWp ? 'Non-Billable' : row.billingControlCategory,
                expenseCost: computedCost,
                expenseRevenue: computedRevenue,
              }
            }),
          })
          batch.forEach((row, index) => {
            const outcome = response.results[index]
            row.status = outcome?.status === 'success' ? 'Success' : outcome?.status === 'failed' ? 'Failed' : outcome?.status === 'notAttempted' ? 'Not attempted' : 'Unknown'
            row.reason = formatDemandReasonWithNames(outcome?.reason || '', row)
            if (row.status === 'Success') affectedWorkPackageIds.add(row.workPackageId)
          })
        } catch (error) {
          const reason = error instanceof ApiError ? error.message : 'SAP did not return a confirmed result for this batch. Click Verify & Retry to check live SAP safely.'
          const unknown = !(error instanceof ApiError) || error.status >= 500
          batch.forEach(row => { row.status = unknown ? 'Unknown' : 'Failed'; row.reason = formatDemandReasonWithNames(reason, row) })
          safeCreateIndices.slice(offset + batch.length).forEach(index => { rows[index].status = 'Not attempted'; rows[index].reason = 'This row was not sent because the previous SAP batch could not be verified.' })
          processed = targetIndices.length
          setDemandBulkRows([...rows]); setDemandBulkProgress(100); downloadDemandBulkResult(rows)
          await refreshAffectedSummaries()
          return
        }
        processed += batch.length
        if (batch.some(row => row.status === 'Unknown' || row.status === 'Not attempted')) {
          safeCreateIndices.slice(offset + batch.length).forEach(index => { rows[index].status = 'Not attempted'; rows[index].reason = 'This row was not sent because the previous SAP batch could not be verified.' })
          setDemandBulkRows([...rows]); setDemandBulkProgress(Math.round(processed / targetIndices.length * 100)); downloadDemandBulkResult(rows)
          await refreshAffectedSummaries()
          return
        }
        setDemandBulkRows([...rows]); setDemandBulkProgress(Math.round(processed / targetIndices.length * 100))
      }
      setDemandBulkRows([...rows]); setDemandBulkProgress(100); downloadDemandBulkResult(rows)
      await refreshAffectedSummaries()
    } finally { setDemandBulkWorking(false) }
  }
  const submitDemandBulk = async () => {
    if (demandBulkWorking || demandBulkValidating || !demandBulkRows.length) return
    const isRetry = demandBulkRows.some(row => row.status)
    const targetIndices = isRetry
      ? demandBulkRows.map((row, index) => (!row.error && (row.status === 'Failed' || row.status === 'Not attempted') ? index : -1)).filter(index => index >= 0)
      : demandBulkRows.map((row, index) => (!row.error ? index : -1)).filter(index => index >= 0)
    if (!targetIndices.length) return
    await executeDemandBulkRows(demandBulkRows, targetIndices, 'Posting demand records')
  }
  const verifyAndRetryDemandBulk = async () => {
    if (demandBulkWorking || demandBulkValidating || !demandBulkRows.length) return
    const isVerifyCandidate = (row: DemandBulkRow) =>
      (!row.error && (row.status === 'Unknown' || row.status === 'Not attempted')) || row.error === 'Verify in SAP'
    const candidateIndices = demandBulkRows
      .map((row, index) => (isVerifyCandidate(row) ? index : -1))
      .filter(index => index >= 0)
    if (!candidateIndices.length) return

    setDemandBulkProgressLabel('Verifying timed-out demands against live SAP...')
    setDemandBulkWorking(true)
    setDemandBulkProgress(10)

    try {
      const affectedWpIds = [...new Set(candidateIndices.map(idx => demandBulkRows[idx].workPackageId).filter(Boolean))]
      const liveGroupedByWp = new Map<string, GroupedSapDemand[]>()
      const allLiveGrouped: GroupedSapDemand[] = []

      await limitedMap(affectedWpIds, async wpId => {
        const pkg = all.find(item => item.id.trim().toUpperCase() === wpId.trim().toUpperCase())
        const sampleRow = demandBulkRows.find(r => r.workPackageId.trim().toUpperCase() === wpId.trim().toUpperCase())
        const details = await projectService.getWorkPackageDemandDetails({
          projectId,
          id: pkg?.id || wpId,
          name: pkg?.name || sampleRow?.workPackageName || '',
          type: pkg?.type || sampleRow?.workPackageType,
        }).catch(() => null)
        if (details) {
          const grouped = groupSapDemandsForBulk(projectId, pkg?.id || wpId, pkg?.name || sampleRow?.workPackageName || '', details.team)
          liveGroupedByWp.set(wpId.trim().toUpperCase(), grouped)
          allLiveGrouped.push(...grouped)
        }
      })

      const liveByDemandId = buildDemandLiveLookup(allLiveGrouped)
      const normBill = (value: string) => (value.trim().toLowerCase().includes('non') ? 'NON_BILL' : 'BILL')
      const consumedLiveIds = new Set<string>()
      const reconciledRows = demandBulkRows.map(row => ({ ...row }))
      const stillPendingIndices: number[] = []
      let verifiedAlreadySaved = 0

      for (const idx of candidateIndices) {
        const row = reconciledRows[idx]
        if (row.error === 'Verify in SAP') {
          row.error = undefined
          row.errors = undefined
        }
        const isServiceWp = isServiceWorkPackageType(row.workPackageType, row.workPackageName)
        if (row.action === 'update') {
          const live = row.demandId ? liveByDemandId.get(row.demandId.trim().toUpperCase()) : undefined
          if (live) {
            const targetEffort = numeric(row.type === 'team' ? row.plannedEffort : row.type === 'additional' ? row.quantity : '')
            const effortMatches = row.type === 'expense' || Math.abs(live.effort - targetEffort) < 1e-4
            const expenseCostMatches = row.type !== 'expense' || Math.abs(live.totalCost - numeric(row.expenseCost)) < 0.01
            const allMatch = live.sapKey.resourceId.trim().toUpperCase() === row.resourceId.trim().toUpperCase()
              && (row.type === 'expense' || live.sapKey.deliveryServiceOrg.trim().toUpperCase() === row.deliveryServiceOrg.trim().toUpperCase())
              && (row.type === 'expense' || live.sapKey.workitem.trim().toUpperCase() === (row.workItem || '').trim().toUpperCase())
              && (isServiceWp || normBill(live.billingControlCategory) === normBill(row.billingControlCategory))
              && effortMatches
              && expenseCostMatches
            if (allMatch) {
              row.status = 'Updated'
              row.reason = 'Verified in SAP (already updated)'
              row.originalLiveDemand = live
              verifiedAlreadySaved += 1
            } else {
              row.originalLiveDemand = live
              stillPendingIndices.push(idx)
            }
          } else {
            stillPendingIndices.push(idx)
          }
        } else {
          const wpDemands = liveGroupedByWp.get(row.workPackageId.trim().toUpperCase()) || []
          const targetEffort = numeric(row.type === 'team' ? row.plannedEffort : row.type === 'additional' ? row.quantity : '')
          const expectedBilling = isServiceWp ? 'NON_BILL' : normBill(row.billingControlCategory)
          const matched = wpDemands.find(live => {
            if (consumedLiveIds.has(live.demandId)) return false
            if (live.type !== row.type) return false
            if (live.sapKey.resourceId.trim().toUpperCase() !== row.resourceId.trim().toUpperCase()) return false
            if (row.type !== 'expense' && live.sapKey.deliveryServiceOrg.trim().toUpperCase() !== row.deliveryServiceOrg.trim().toUpperCase()) return false
            if (row.type !== 'expense' && live.sapKey.workitem.trim().toUpperCase() !== (row.workItem || '').trim().toUpperCase()) return false
            if (normBill(live.billingControlCategory) !== expectedBilling) return false
            if (row.type === 'expense') return Math.abs(live.totalCost - numeric(row.expenseCost)) < 0.01
            return Math.abs(live.effort - targetEffort) < 1e-4
          })
          if (matched) {
            consumedLiveIds.add(matched.demandId)
            row.status = 'Success'
            row.demandId = matched.demandId
            row.reason = 'Verified in SAP (already created)'
            verifiedAlreadySaved += 1
          } else {
            stillPendingIndices.push(idx)
          }
        }
      }

      setDemandBulkRows([...reconciledRows])

      if (!stillPendingIndices.length) {
        setDemandBulkProgress(100)
        const targetPackages = all.filter(item => affectedWpIds.some(id => id.trim().toUpperCase() === item.id.trim().toUpperCase()))
        if (targetPackages.length) {
          const refreshedEntries = await limitedMap(targetPackages, async item => [
            item.id,
            await fetchWorkPackageBudgetSummary(projectId, { id: item.id, name: item.name, type: item.type }, projectCurrency),
          ] as const)
          onBudgetSummariesChange(current => ({ ...current, ...Object.fromEntries(refreshedEntries) }))
          window.dispatchEvent(new CustomEvent('demand-set-bulk-updated', { detail: { projectId, workPackageIds: affectedWpIds } }))
        }
        downloadDemandBulkResult(reconciledRows)
        setDemandBulkWorking(false)
        onMessage({
          type: 'success',
          title: 'All timed-out demands verified in SAP',
          message: `${verifiedAlreadySaved} demand record${verifiedAlreadySaved === 1 ? '' : 's'} had already completed in SAP. No duplicate upload was needed.`,
        })
        return
      }

      await executeDemandBulkRows(
        reconciledRows,
        stillPendingIndices,
        verifiedAlreadySaved > 0
          ? `Verified ${verifiedAlreadySaved} in SAP · Retrying ${stillPendingIndices.length} pending demand${stillPendingIndices.length === 1 ? '' : 's'}`
          : `Retrying ${stillPendingIndices.length} pending demand${stillPendingIndices.length === 1 ? '' : 's'} in SAP`,
        true,
      )
    } catch (error) {
      setDemandBulkWorking(false)
      onMessage({
        type: 'error',
        title: 'Live SAP verification failed',
        message: error instanceof ApiError ? error.message : 'Unable to verify existing demands in SAP right now. Try again in a moment.',
      })
    }
  }
  const parseBulkFile = async (file?: File) => {
    if (!file) return
    try {
    const XLSX = await loadXlsx()
      const buffer = await file.arrayBuffer()
      const workbook = XLSX.read(buffer, { type: 'array', cellDates: false, cellNF: true })
      const sheet = workbook.Sheets['Upload Data']
      if (!sheet) throw new Error('Use the provided template and keep the sheet named “Upload Data”.')

      // Verify Legend sheet Project ID so another project's template (even with only new rows) is rejected
      const legendName = workbook.SheetNames.find(name => name.trim().toLowerCase() === 'legend')
      if (legendName) {
        const legendRows = XLSX.utils.sheet_to_json<Array<string | number>>(workbook.Sheets[legendName], { header: 1, defval: '' })
        let templateProjectId = ''
        for (const lRow of legendRows.slice(0, 12)) {
          const firstCell = String(lRow?.[0] ?? '').trim()
          const secondCell = String(lRow?.[1] ?? '').trim()
          if (firstCell.toLowerCase() === 'project id' && secondCell && secondCell !== '—') {
            templateProjectId = secondCell
            break
          }
          const bannerMatch = firstCell.match(/Project:\s*([A-Za-z0-9._-]+)/i)
          if (bannerMatch && bannerMatch[1] && bannerMatch[1].toLowerCase() !== 'current') {
            templateProjectId = bannerMatch[1]
            break
          }
        }
        if (templateProjectId && templateProjectId.toUpperCase() !== projectId.trim().toUpperCase()) {
          throw new Error(`This Excel template was downloaded for project "${templateProjectId}", not "${projectId}". Please download and use the Work Package template for project ${projectId}.`)
        }
      }

      const values = XLSX.utils.sheet_to_json<Array<string | number | Date>>(sheet, { header: 1, defval: '' })
      const headers = (values[0] || []).map(value => String(value).trim().toLowerCase().replace(/\s*\*\s*$/, ''))
      const col = (name: string) => headers.indexOf(name.toLowerCase())
      const pick = (row: Array<string | number | Date>, name: string) => { const index = col(name); return index < 0 ? '' : row[index] ?? '' }
      const statusCol = col('status')
      const reasonCol = col('reason')
      const typeColumn = col('work package type')
      const workItemCol = col('work item')
      const startCol = col('duration start date')
      const endCol = col('duration end date')
      const resume = statusCol >= 0

      const parseStrictWpDateCell = (rawVal: string | number | Date, rowNumber1Based: number, colIdx: number): { iso: string; plainNumber?: boolean } => {
        if (rawVal === '' || rawVal == null) return { iso: '' }
        const cellAddr = colIdx >= 0 ? XLSX.utils.encode_cell({ r: rowNumber1Based - 1, c: colIdx }) : ''
        const cellObj = cellAddr ? (sheet[cellAddr] as CellObject | undefined) : undefined
        if (typeof rawVal === 'number') {
          if (rawVal < 36526 || rawVal > 109574) {
            return { iso: '', plainNumber: true }
          }
          if (cellObj?.w && /^\d+(?:\.\d+)?$/.test(cellObj.w.trim())) {
            return { iso: '', plainNumber: true }
          }
          return { iso: excelDateValue(rawVal) }
        }
        if (typeof rawVal === 'string') {
          const trimmed = rawVal.trim()
          if (!trimmed) return { iso: '' }
          if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
            return { iso: '', plainNumber: true }
          }
          return { iso: excelDateValue(trimmed) }
        }
        return { iso: excelDateValue(rawVal) }
      }

      const isFooterInstructionRow = (row: Array<string | number | Date>) => {
        const first = String(row[0] ?? '').trim().toLowerCase()
        return first.includes('highlighted light blue') || first.includes('generated after upload')
      }

      const rawCandidates = values.slice(1)
        .map((source, rowIndex) => ({ source, sourceRow: rowIndex + 2 }))
        .filter(({ source }) => {
          if (isFooterInstructionRow(source)) return false
          return source.some((cell, idx) => {
            if (idx === statusCol || idx === reasonCol || idx === workItemCol) return false
            const text = String(cell ?? '').trim()
            if (!text) return false
            if (idx === typeColumn) {
              // Ignore blank template rows where only Work Package Type was selected and no other field was filled
              return source.some((other, otherIdx) => otherIdx !== typeColumn && otherIdx !== statusCol && otherIdx !== reasonCol && otherIdx !== workItemCol && String(other ?? '').trim() !== '')
            }
            return true
          })
        })

      const normalizeBulkWorkPackageType = (raw: string): 'resource' | 'service' | null => {
        const clean = raw.trim().replace(/\s+/g, ' ').toLowerCase()
        if (clean === 'resource based (time)' || clean === 'resource based' || clean === 'resource') return 'resource'
        if (clean === 'service based (unit)' || clean === 'service based' || clean === 'service') return 'service'
        return null
      }

      const parseStrictQuantity = (raw: string): { valid: boolean; normalized: string } => {
        const cleaned = raw.trim().replace(/,/g, '')
        if (!cleaned) return { valid: false, normalized: '' }
        if (!/^\d+(?:\.\d{1,3})?$/.test(cleaned)) return { valid: false, normalized: '' }
        const numeric = Number(cleaned)
        if (!Number.isFinite(numeric) || numeric <= 0) return { valid: false, normalized: '' }
        return { valid: true, normalized: String(numeric) }
      }

      const evaluateWorkPackageRows = (meta: WorkPackageTemplateInput, runValidation: boolean) => {
        const liveServiceOptions = meta.serviceOptions.length ? meta.serviceOptions : serviceUnits
        const effectiveProjectStart = meta.projectStartDate || projectStartDate
        const effectiveProjectEnd = meta.projectEndDate || projectEndDate
        const existingById = new Map<string, WorkPackageTemplateExistingRow>()
        meta.existingWorkPackages.forEach(item => existingById.set(item.id.trim().toUpperCase(), item))

        const preserved: Array<WorkPackageResultExportRow & { workItem?: string }> = []
        const parsed: BulkWorkPackageRow[] = []
        const seenExistingIds = new Set<string>()
        const seenNewNames = new Set<string>()
        let unchangedCount = 0

        for (const { source, sourceRow } of rawCandidates) {
          const rawType = String(pick(source, 'Work Package Type')).trim()
          const parsedType = internalProject ? 'resource' : normalizeBulkWorkPackageType(rawType)
          const type: 'resource' | 'service' | '' = parsedType || ''
          const workPackageId = String(pick(source, 'Work Package ID')).trim()
          const name = String(pick(source, 'Name')).trim()
          const description = String(pick(source, 'Description')).trim()
          const rawStartCell = pick(source, 'Duration Start Date')
          const rawEndCell = pick(source, 'Duration End Date')
          const rawStartText = String(rawStartCell ?? '').trim()
          const rawEndText = String(rawEndCell ?? '').trim()
          const startParsed = parseStrictWpDateCell(rawStartCell, sourceRow, startCol)
          const endParsed = parseStrictWpDateCell(rawEndCell, sourceRow, endCol)
          const startDate = startParsed.iso
          const endDate = endParsed.iso
          const workItem = String(pick(source, 'Work Item')).trim()
          const service = String(pick(source, 'Service')).trim()
          const quantityRaw = String(pick(source, 'Quantity')).trim()
          const status = resume ? String(pick(source, 'Status')).trim() : ''
          const statusLower = status.toLowerCase()
          const reason = resume ? String(pick(source, 'Reason')).trim() : ''

          const matchedExisting = workPackageId ? existingById.get(workPackageId.toUpperCase()) : undefined
          let statusError = ''
          if (resume && ['success', 'updated', 'unchanged'].includes(statusLower)) {
            if (!runValidation) {
              preserved.push({
                workPackageId,
                type,
                name,
                description,
                startDate,
                endDate,
                workItem,
                service,
                unitQuantity: quantityRaw,
                status,
                reason,
                isExisting: Boolean(workPackageId),
              })
              continue
            }
            if (statusLower === 'success') {
              const verifiedSuccessInSap = Boolean(
                matchedExisting ||
                (name && meta.existingWorkPackages.some(wp =>
                  wp.name.trim().toLowerCase() === name.toLowerCase() &&
                  wp.type === type &&
                  (!startDate || wp.startDate === startDate) &&
                  (!endDate || wp.endDate === endDate)
                )),
              )
              if (verifiedSuccessInSap) {
                preserved.push({
                  workPackageId,
                  type,
                  name,
                  description,
                  startDate,
                  endDate,
                  workItem,
                  service,
                  unitQuantity: quantityRaw,
                  status,
                  reason,
                  isExisting: Boolean(workPackageId),
                })
                continue
              }
              statusError = 'Not found in SAP'
            } else if (statusLower === 'updated') {
              const origQtyNum = Number(String(matchedExisting?.unitQuantity || '').trim())
              const currQtyNum = Number(String(quantityRaw || '').trim())
              const sameExistingQty = !matchedExisting || matchedExisting.type !== 'service'
                || (Number.isFinite(origQtyNum) && Number.isFinite(currQtyNum) ? Math.abs(origQtyNum - currQtyNum) < 1e-9 : String(matchedExisting.unitQuantity || '').trim() === quantityRaw)
              const verifiedUpdatedInSap = Boolean(
                matchedExisting &&
                name === matchedExisting.name.trim() &&
                description === (matchedExisting.description || '').trim() &&
                startDate === matchedExisting.startDate &&
                endDate === matchedExisting.endDate &&
                sameExistingQty,
              )
              if (verifiedUpdatedInSap) {
                preserved.push({
                  workPackageId,
                  type,
                  name,
                  description,
                  startDate,
                  endDate,
                  workItem,
                  service,
                  unitQuantity: quantityRaw,
                  status,
                  reason,
                  isExisting: true,
                })
                continue
              }
              statusError = 'Changes not found'
            } else if (statusLower === 'unchanged' && !matchedExisting) {
              statusError = 'Not found in SAP'
            }
          } else if (runValidation && resume && statusLower === 'unknown') {
            statusError = 'Verify in SAP'
          }

          const unit = liveServiceOptions.find(option =>
            option.code.trim().toLowerCase() === service.toLowerCase() ||
            option.name.trim().toLowerCase() === service.toLowerCase() ||
            `${option.code} - ${option.name}`.trim().toLowerCase() === service.toLowerCase(),
          )

          const errors: string[] = []
          let normalizedQty = quantityRaw
          if (runValidation) {
            if (statusError) {
              errors.push(statusError)
            } else {
              if (workPackageId) {
                const idKey = workPackageId.toUpperCase()
                if (seenExistingIds.has(idKey)) {
                  errors.push('Duplicate WP ID')
                } else {
                  seenExistingIds.add(idKey)
                }
                if (!matchedExisting) {
                  errors.push('Invalid WP ID')
                } else {
                  if (rawType && parsedType !== matchedExisting.type) {
                    errors.push('Type locked')
                  }
                  if (matchedExisting.type === 'service') {
                    const origSvcNorm = matchedExisting.serviceName.trim().toLowerCase()
                    const currSvcNorm = (unit ? (unit.name || unit.code) : service).trim().toLowerCase()
                    const parsedQty = parseStrictQuantity(quantityRaw)
                    if (origSvcNorm && currSvcNorm && origSvcNorm !== currSvcNorm) {
                      errors.push('Service locked')
                    }
                    if (!quantityRaw) {
                      errors.push('* Quantity required')
                    } else if (!parsedQty.valid) {
                      errors.push('Invalid Quantity (>0)')
                    } else {
                      normalizedQty = parsedQty.normalized
                    }
                  } else {
                    if (service) errors.push('Service not allowed')
                    if (quantityRaw) errors.push('Quantity not allowed')
                  }
                }
              } else {
                if (!internalProject && !rawType) errors.push('* Type required')
                else if (!parsedType) errors.push('Invalid Type')

                if (parsedType === 'service') {
                  const parsedQty = parseStrictQuantity(quantityRaw)
                  if (!service) errors.push('* Service required')
                  else if (!unit) errors.push('Invalid Service')
                  if (!quantityRaw) errors.push('* Quantity required')
                  else if (!parsedQty.valid) errors.push('Invalid Quantity (>0)')
                  else normalizedQty = parsedQty.normalized
                } else if (parsedType === 'resource') {
                  if (service) errors.push('Service not allowed')
                  if (quantityRaw) errors.push('Quantity not allowed')
                }
              }

              if (!name) {
                errors.push('* Name required')
              } else {
                const nameKey = name.toLowerCase()
                if (!workPackageId) {
                  const existingSameName = meta.existingWorkPackages.find(wp => wp.name.trim().toLowerCase() === nameKey)
                  if (existingSameName) {
                    errors.push('Name exists')
                  } else if (seenNewNames.has(nameKey)) {
                    errors.push('Duplicate Name')
                  } else {
                    seenNewNames.add(nameKey)
                  }
                } else if (matchedExisting && nameKey !== matchedExisting.name.trim().toLowerCase()) {
                  const otherSameName = meta.existingWorkPackages.find(wp => wp.id.trim().toUpperCase() !== matchedExisting.id.trim().toUpperCase() && wp.name.trim().toLowerCase() === nameKey)
                  if (otherSameName) {
                    errors.push('Name exists')
                  } else if (seenNewNames.has(nameKey)) {
                    errors.push('Duplicate Name')
                  } else {
                    seenNewNames.add(nameKey)
                  }
                }
              }

              if (!rawStartText) errors.push('* Start Date required')
              else if (startParsed.plainNumber || !startDate) errors.push('Invalid Start Date')

              if (!rawEndText) errors.push('* End Date required')
              else if (endParsed.plainNumber || !endDate) errors.push('Invalid End Date')

              if (startDate && endDate && endDate < startDate) {
                errors.push('End before Start')
              }
              if (effectiveProjectStart && ((startDate && startDate < effectiveProjectStart) || (endDate && endDate < effectiveProjectStart))) {
                errors.push('Before project start')
              }
              if (effectiveProjectEnd && ((startDate && startDate > effectiveProjectEnd) || (endDate && endDate > effectiveProjectEnd))) {
                errors.push('After project end')
              }
            }
          }

          const error = errors.length ? errors.join('\n') : undefined

          if (matchedExisting && !error) {
            const sameName = name === matchedExisting.name.trim()
            const sameDesc = description === (matchedExisting.description || '').trim()
            const sameStart = startDate === matchedExisting.startDate
            const sameEnd = endDate === matchedExisting.endDate
            const origQtyNum = Number(String(matchedExisting.unitQuantity || '').trim())
            const currQtyNum = Number(String(normalizedQty || '').trim())
            const sameQty = matchedExisting.type !== 'service'
              || (Number.isFinite(origQtyNum) && Number.isFinite(currQtyNum) ? Math.abs(origQtyNum - currQtyNum) < 1e-9 : String(matchedExisting.unitQuantity || '').trim() === normalizedQty)
            if (sameName && sameDesc && sameStart && sameEnd && sameQty) {
              unchangedCount += 1
              preserved.push({
                workPackageId: matchedExisting.id,
                type: matchedExisting.type,
                name: matchedExisting.name,
                description: matchedExisting.description,
                startDate: matchedExisting.startDate,
                endDate: matchedExisting.endDate,
                workItem,
                service: matchedExisting.serviceName,
                unitQuantity: matchedExisting.unitQuantity,
                status: 'Unchanged',
                reason: 'No changes detected — skipped.',
                isExisting: true,
              })
              continue
            }
          }

          parsed.push({
            sourceRow,
            action: matchedExisting ? 'update' : 'create',
            isExisting: Boolean(matchedExisting),
            workPackageId: matchedExisting ? matchedExisting.id : workPackageId,
            originalName: matchedExisting?.name || '',
            originalDescription: matchedExisting?.description || '',
            originalStartDate: matchedExisting?.startDate || '',
            originalEndDate: matchedExisting?.endDate || '',
            originalUnitQuantity: matchedExisting?.unitQuantity || '',
            name,
            description,
            type: matchedExisting ? matchedExisting.type : type,
            rawType: matchedExisting ? '' : rawType,
            startDate,
            endDate,
            workItem,
            service: matchedExisting ? (matchedExisting.type === 'service' ? matchedExisting.serviceName : service) : (unit ? (unit.name || unit.code) : service),
            unitId: unit?.code || '',
            unitQuantity: matchedExisting ? (matchedExisting.type === 'service' ? normalizedQty : quantityRaw) : normalizedQty,
            status: '',
            reason: '',
            error,
            errors: errors.length ? errors : undefined,
          })
        }
        return { preserved, parsed, unchangedCount }
      }

      // Phase 1: Instant preview using cached/local workspace state before live SAP requests finish
      const instantMeta: WorkPackageTemplateInput = bulkTemplateMetaRef.current || await buildLiveWorkPackageTemplateInput(false)
      const instantEval = evaluateWorkPackageRows(instantMeta, false)
      bulkPreservedRows.current = instantEval.preserved
      setBulkSkippedUnchanged(instantEval.unchangedCount)
      setBulkSkippedSuccess(instantEval.preserved.filter(item => ['success', 'updated'].includes((item.status || '').trim().toLowerCase())).length)
      setBulkValidating(true)
      if (instantEval.parsed.length) {
        setBulkRows(instantEval.parsed)
      }
      setBulkProgress(0)
      await new Promise<void>(resolve => window.setTimeout(resolve, 40))

      // Phase 2: Live SAP fetch + full validation
      const liveMeta = await buildLiveWorkPackageTemplateInput(true)
      const liveEval = evaluateWorkPackageRows(liveMeta, true)
      if (!liveEval.parsed.length) {
        setBulkRows([])
        if (liveEval.unchangedCount > 0) {
          throw new Error(`All ${liveEval.unchangedCount} existing work package row${liveEval.unchangedCount === 1 ? '' : 's'} had no changes and no new rows were added.`)
        }
        if (resume && liveEval.preserved.length > 0) {
          throw new Error('All rows in this result workbook already succeeded. Nothing left to retry.')
        }
        throw new Error('The Upload Data sheet has no new or modified work package rows.')
      }

      bulkPreservedRows.current = liveEval.preserved
      setBulkSkippedUnchanged(liveEval.unchangedCount)
      setBulkSkippedSuccess(liveEval.preserved.filter(item => ['success', 'updated'].includes((item.status || '').trim().toLowerCase())).length)
      setBulkRows(liveEval.parsed)
      setBulkProgress(0)
    } catch (error) {
      onMessage({ type: 'error', title: 'Unable to read workbook', message: error instanceof Error ? error.message : 'Check the Excel file and try again.' })
    } finally {
      setBulkValidating(false)
    }
  }
  const executeBulkRows = async (
    initialRows: BulkWorkPackageRow[],
    targetIndices: number[],
    progressLabel = 'Posting work packages to SAP',
    keepWorkingOpen = false,
  ) => {
    if (!targetIndices.length) return
    const targetIndexSet = new Set(targetIndices)
    const rows = initialRows.map((row, idx) => {
      if (targetIndexSet.has(idx)) return { ...row, status: '', reason: '' }
      if (row.error && !row.status) return { ...row, status: 'Failed', reason: row.error }
      return { ...row }
    })
    const totalToProcess = targetIndices.length
    let processed = 0
    const createdPackages: Array<{ id: string; name: string; description: string; type: string; startDate: string; endDate: string; unitId: string; unitQuantity: string }> = []
    setBulkProgressLabel(progressLabel)
    setBulkWorking(true)
    setBulkProgress(keepWorkingOpen ? 25 : 0)

    const refreshLiveWorkspace = async () => {
      const refreshed = await projectService.getWorkspace(projectId).catch(() => null)
      if (refreshed?.workPackages) {
        onWorkPackagesChange(refreshed.workPackages)
        setCreated([])
        setDrafts(Object.fromEntries(refreshed.workPackages.map(item => [item.id, { name: item.name, description: item.description || '', startDate: dateInputValue(item.startDate || ''), endDate: dateInputValue(item.endDate || ''), unitQuantity: item.unitQuantity || '' }])))
      } else if (createdPackages.length) {
        setCreated(current => [...current, ...createdPackages])
      }
    }

    try {
      // 1. Update modified existing work packages via SAP $batch PATCH (chunked at 20 to avoid 90s SAP timeouts)
      const updateIndices = targetIndices.filter(idx => rows[idx].action === 'update')
      const updateBatchSize = 20
      let fallbackToSinglePatch = false
      for (let offset = 0; offset < updateIndices.length; offset += updateBatchSize) {
        const batchIdx = updateIndices.slice(offset, offset + updateBatchSize)
        const batch = batchIdx.map(idx => rows[idx])
        const buildUpdatePayload = (row: BulkWorkPackageRow) => {
          const payload: { workPackageId: string; workPackageName: string; name?: string; description?: string; startDate?: string; endDate?: string; unitQuantity?: string } = {
            workPackageId: row.workPackageId,
            workPackageName: row.originalName,
          }
          if (row.name !== row.originalName) payload.name = row.name
          if (row.description !== row.originalDescription) payload.description = row.description
          if (row.startDate !== row.originalStartDate) payload.startDate = row.startDate
          if (row.endDate !== row.originalEndDate) payload.endDate = row.endDate
          if (row.type === 'service') {
            const origQtyNum = Number(String(row.originalUnitQuantity || '').trim())
            const currQtyNum = Number(String(row.unitQuantity || '').trim())
            const qtyChanged = Number.isFinite(origQtyNum) && Number.isFinite(currQtyNum)
              ? Math.abs(origQtyNum - currQtyNum) >= 1e-9
              : String(row.originalUnitQuantity || '').trim() !== String(row.unitQuantity || '').trim()
            if (qtyChanged && row.unitQuantity) payload.unitQuantity = row.unitQuantity
          }
          return payload
        }
        if (!fallbackToSinglePatch && batch.length > 1) {
          try {
            const batchResult = await projectService.updateWorkPackagesBatch({
              projectId,
              updates: batch.map(buildUpdatePayload),
            })
            batch.forEach((row, index) => {
              const outcome = batchResult.results[index]
              if (outcome?.status === 'success') {
                row.status = 'Updated'
                row.reason = ''
                row.originalName = row.name
                row.originalDescription = row.description
                row.originalStartDate = row.startDate
                row.originalEndDate = row.endDate
                if (row.type === 'service') row.originalUnitQuantity = row.unitQuantity
              } else {
                row.status = outcome?.status === 'notAttempted' ? 'Not attempted' : outcome?.status === 'unknown' ? 'Unknown' : 'Failed'
                row.reason = outcome?.reason || 'Unable to update this work package in SAP.'
              }
            })
            processed += batch.length
            setBulkRows([...rows])
            setBulkProgress(Math.round((processed / totalToProcess) * 100))
            continue
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) {
              fallbackToSinglePatch = true
            } else {
              const message = error instanceof ApiError ? error.message : 'Unable to update this batch of work packages in SAP.'
              batch.forEach(row => { row.status = 'Unknown'; row.reason = message })
              processed += batch.length
              setBulkRows([...rows])
              setBulkProgress(Math.round((processed / totalToProcess) * 100))
              continue
            }
          }
        }
        for (const row of batch) {
          const { workPackageId: wpId, ...payload } = buildUpdatePayload(row)
          try {
            await projectService.updateWorkPackage(projectId, wpId, payload)
            row.status = 'Updated'
            row.reason = ''
            row.originalName = row.name
            row.originalDescription = row.description
            row.originalStartDate = row.startDate
            row.originalEndDate = row.endDate
            if (row.type === 'service') row.originalUnitQuantity = row.unitQuantity
          } catch (error) {
            const isUnknown = !(error instanceof ApiError) || error.status >= 500
            row.status = isUnknown ? 'Unknown' : 'Failed'
            row.reason = error instanceof ApiError ? error.message : 'Unable to update this work package in SAP. Click Verify & Retry to check live SAP safely.'
          }
          processed += 1
          setBulkRows([...rows])
          setBulkProgress(Math.round((processed / totalToProcess) * 100))
        }
      }

      // 2. Create new work packages via SAP $batch (chunked at 15 so even 500+ WP projects stay safely under SAP's 90s timeout)
      const createIndices = targetIndices.filter(idx => rows[idx].action === 'create')
      const batchSize = 15
      for (let offset = 0; offset < createIndices.length; offset += batchSize) {
        const batchIdx = createIndices.slice(offset, offset + batchSize)
        const batch = batchIdx.map(idx => rows[idx])
        try {
          const result = await projectService.createWorkPackagesBatch({
            projectId,
            assignAllWorkItems: true,
            workPackages: batch.map(({ name, description, type, startDate, endDate, unitId, unitQuantity }) => ({
              workPackageName: name,
              description,
              type: type === 'service' ? 'service' : 'resource',
              startDate,
              endDate,
              ...(type === 'service' ? { unitId, unitQuantity } : {}),
            })),
          })
          batch.forEach((row, index) => {
            const outcome = result.results[index]
            row.status = outcome?.status === 'success' ? 'Success' : outcome?.status === 'failed' ? 'Failed' : outcome?.status === 'notAttempted' ? 'Not attempted' : 'Unknown'
            row.reason = outcome?.reason
              || (row.status === 'Success' && outcome?.failedWorkItems?.length
                ? `Created in SAP, but work items not assigned: ${outcome.failedWorkItems.join(', ')}.`
                : row.status === 'Unknown'
                  ? 'SAP did not return a result for this row. Click Verify & Retry to check live SAP safely.'
                  : '')
            if (row.status === 'Success') {
              row.workPackageId = outcome?.workPackageId || row.workPackageId
              createdPackages.push({ id: row.workPackageId, name: row.name, description: row.description, type: row.type === 'service' ? 'service' : 'resource', startDate: row.startDate, endDate: row.endDate, unitId: row.unitId, unitQuantity: row.unitQuantity })
            }
          })
        } catch (error) {
          const message = error instanceof ApiError ? error.message : 'SAP did not return a row result. Click Verify & Retry to check live SAP before retrying.'
          batch.forEach(row => { row.status = 'Unknown'; row.reason = message })
          createIndices.slice(offset + batchSize).forEach(idx => {
            rows[idx].status = 'Not attempted'
            rows[idx].reason = 'This row was not sent because the previous batch did not return a confirmed result.'
          })
          setBulkRows([...rows])
          setBulkProgress(100)
          await refreshLiveWorkspace()
          downloadBulkResult(rows)
          return
        }
        processed += batch.length
        if (batch.some(row => row.status === 'Unknown' || row.status === 'Not attempted')) {
          createIndices.slice(offset + batchSize).forEach(idx => {
            rows[idx].status = 'Not attempted'
            rows[idx].reason = 'This row was not sent because the previous batch could not be verified.'
          })
          setBulkRows([...rows])
          setBulkProgress(Math.round((processed / totalToProcess) * 100))
          await refreshLiveWorkspace()
          downloadBulkResult(rows)
          return
        }
        setBulkRows([...rows])
        setBulkProgress(Math.round((processed / totalToProcess) * 100))
      }

      setBulkRows([...rows])
      setBulkProgress(100)
      await refreshLiveWorkspace()
      downloadBulkResult(rows)
    } catch (error) {
      const message = error instanceof ApiError ? error.message : 'SAP did not return a row result. Click Verify & Retry to check live SAP safely.'
      const failed = rows.map(row => row.status ? row : ({ ...row, status: 'Unknown', reason: message }))
      setBulkRows(failed)
      setBulkProgress(100)
      await refreshLiveWorkspace()
      downloadBulkResult(failed)
    } finally {
      setBulkWorking(false)
    }
  }
  const submitBulk = async () => {
    if (!bulkRows.length || bulkWorking || bulkValidating) return
    const isRetry = bulkRows.some(row => row.status)
    const targetIndices = isRetry
      ? bulkRows.map((row, idx) => (!row.error && (row.status === 'Failed' || row.status === 'Not attempted') ? idx : -1)).filter(idx => idx >= 0)
      : bulkRows.map((row, idx) => (!row.error ? idx : -1)).filter(idx => idx >= 0)
    if (!targetIndices.length) return
    await executeBulkRows(bulkRows, targetIndices, 'Posting work packages to SAP')
  }
  const verifyAndRetryBulk = async () => {
    if (!bulkRows.length || bulkWorking || bulkValidating) return
    const isVerifyCandidate = (row: BulkWorkPackageRow) =>
      (!row.error && (row.status === 'Unknown' || row.status === 'Not attempted')) || row.error === 'Verify in SAP'
    const candidateIndices = bulkRows
      .map((row, idx) => (isVerifyCandidate(row) ? idx : -1))
      .filter(idx => idx >= 0)
    if (!candidateIndices.length) return

    setBulkProgressLabel('Verifying timed-out rows against live SAP...')
    setBulkWorking(true)
    setBulkProgress(10)

    try {
      const refreshed = await projectService.getWorkspace(projectId)
      const liveWps = refreshed?.workPackages || []
      onWorkPackagesChange(liveWps)
      setCreated([])
      setDrafts(Object.fromEntries(liveWps.map(item => [item.id, { name: item.name, description: item.description || '', startDate: dateInputValue(item.startDate || ''), endDate: dateInputValue(item.endDate || ''), unitQuantity: item.unitQuantity || '' }])))

      const liveById = new Map(liveWps.map(wp => [wp.id.trim().toUpperCase(), wp]))
      const liveByName = new Map(liveWps.map(wp => [wp.name.trim().toLowerCase(), wp]))

      const reconciledRows = bulkRows.map(row => ({ ...row }))
      const stillPendingIndices: number[] = []
      let verifiedAlreadySaved = 0

      for (const idx of candidateIndices) {
        const row = reconciledRows[idx]
        if (row.error === 'Verify in SAP') {
          row.error = undefined
          row.errors = undefined
        }
        if (row.action === 'create') {
          const matched = (row.workPackageId ? liveById.get(row.workPackageId.trim().toUpperCase()) : undefined)
            || liveByName.get(row.name.trim().toLowerCase())
          if (matched) {
            row.status = 'Success'
            row.workPackageId = matched.id
            row.reason = 'Verified in SAP (already created)'
            verifiedAlreadySaved += 1
          } else {
            stillPendingIndices.push(idx)
          }
        } else {
          const matched = row.workPackageId ? liveById.get(row.workPackageId.trim().toUpperCase()) : undefined
          if (matched) {
            const liveStart = dateInputValue(matched.startDate || '')
            const liveEnd = dateInputValue(matched.endDate || '')
            const liveDesc = matched.description || ''
            const qtyMatches = row.type !== 'service' || (() => {
              const a = Number(String(matched.unitQuantity || '').trim())
              const b = Number(String(row.unitQuantity || '').trim())
              return Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) < 1e-9 : String(matched.unitQuantity || '').trim() === String(row.unitQuantity || '').trim()
            })()
            const allMatch = matched.name.trim() === row.name.trim()
              && liveDesc.trim() === (row.description || '').trim()
              && liveStart === row.startDate
              && liveEnd === row.endDate
              && qtyMatches
            if (allMatch) {
              row.status = 'Updated'
              row.reason = 'Verified in SAP (already updated)'
              row.originalName = matched.name
              row.originalDescription = liveDesc
              row.originalStartDate = liveStart
              row.originalEndDate = liveEnd
              if (row.type === 'service') row.originalUnitQuantity = matched.unitQuantity || ''
              verifiedAlreadySaved += 1
            } else {
              row.originalName = matched.name
              stillPendingIndices.push(idx)
            }
          } else {
            stillPendingIndices.push(idx)
          }
        }
      }

      setBulkRows([...reconciledRows])

      if (!stillPendingIndices.length) {
        setBulkProgress(100)
        downloadBulkResult(reconciledRows)
        setBulkWorking(false)
        onMessage({
          type: 'success',
          title: 'All timed-out rows verified in SAP',
          message: `${verifiedAlreadySaved} work package${verifiedAlreadySaved === 1 ? '' : 's'} had already completed in SAP. No duplicate upload was needed.`,
        })
        return
      }

      await executeBulkRows(
        reconciledRows,
        stillPendingIndices,
        verifiedAlreadySaved > 0
          ? `Verified ${verifiedAlreadySaved} in SAP · Retrying ${stillPendingIndices.length} pending row${stillPendingIndices.length === 1 ? '' : 's'}`
          : `Retrying ${stillPendingIndices.length} pending work package${stillPendingIndices.length === 1 ? '' : 's'} in SAP`,
        true,
      )
    } catch (error) {
      setBulkWorking(false)
      onMessage({
        type: 'error',
        title: 'Live SAP verification failed',
        message: error instanceof ApiError ? error.message : 'Unable to verify existing work packages in SAP right now. Try again in a moment.',
      })
    }
  }
  const submit = async () => {
    if (!form.type) { onMessage({ type: 'error', title: 'Work package type required', message: 'Select a work package type before creating the work package.' }); return }
    const startDate = form.startDate
    const endDate = form.endDate || ''
    if (!startDate || !endDate || (projectStartDate && startDate < projectStartDate) || (projectEndDate && startDate > projectEndDate) || (projectStartDate && endDate < projectStartDate) || (projectEndDate && endDate > projectEndDate) || endDate < startDate) {
      onMessage({ type: 'error', title: 'Invalid work package dates', message: 'Choose start and end dates within the project duration, with the end date on or after the start date.' })
      return
    }
    setSubmitting(true)
    try {
      const payload: CreateWorkPackageRequest = { ...form, type: form.type, assignAllWorkItems: true }
      const result = await projectService.createWorkPackage(payload)
      setCreated(current => [...current, { id: result.workPackageId, name: form.workPackageName, description: form.description, type: form.type, startDate: form.startDate, endDate: form.endDate || '', unitId: form.unitId || '', unitQuantity: form.unitQuantity || '' }])
      setDrafts(current => ({ ...current, [result.workPackageId]: { name: form.workPackageName, description: form.description, startDate: form.startDate, endDate: form.endDate || '', unitQuantity: form.unitQuantity || '' } }))
      setCreateOpen(false)
      onMessage(result.failedWorkItems?.length
        ? { type: 'warning', title: 'Work package created with incomplete assignments', message: `Work package ${result.workPackageId} was created. Check these work item assignments: ${result.failedWorkItems.join(', ')}.` }
        : { type: 'success', title: 'Work package created', message: `Work Package ID: ${result.workPackageId}` })
    } catch (error) {
      onMessage({ type: 'error', title: 'Work package creation failed', message: error instanceof ApiError ? error.message : 'Unable to create the work package in SAP.' })
    } finally { setSubmitting(false) }
  }
  // Newly created packages are kept locally until the workspace refresh returns
  // them from SAP. Merge matching IDs so they render once while retaining the
  // values entered in the create form if the refreshed response omits them.
  const packagesById = new Map<string, (typeof existing)[number] | (typeof created)[number]>()
  existing.forEach(item => packagesById.set(item.id.trim().toUpperCase(), { ...item, type: item.type === 'U' ? 'service' : 'resource' }))
  created.forEach(item => {
    const key = item.id.trim().toUpperCase()
    packagesById.set(key, packagesById.has(key) ? { ...packagesById.get(key), ...item } : item)
  })
  const all = [...packagesById.values()]
    .sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true, sensitivity: 'base' }))
  const selectedCopySource = all.find(item => item.id === selectedCopyId)
  const deleteSelectedWorkPackage = async () => {
    if (!selectedCopySource || deletingWorkPackage) return
    const target = selectedCopySource
    setDeletingWorkPackage(true)
    try {
      await projectService.deleteWorkPackage(projectId, target.id, target.name)
      onWorkPackagesChange(existing.filter(item => item.id !== target.id))
      setCreated(current => current.filter(item => item.id !== target.id))
      onBudgetSummariesChange(current => {
        const next = { ...current }
        delete next[target.id]
        return next
      })
      setDrafts(current => {
        const next = { ...current }
        delete next[target.id]
        return next
      })
      setWorkItemDrafts(current => {
        const next = { ...current }
        delete next[target.id]
        return next
      })
      setSelectedCopyId('')
      onMessage({ type: 'success', title: 'Work package deleted', message: `Work package ${target.id} was deleted.` })
    } catch (error) {
      onMessage({ type: 'error', title: 'Work package deletion failed', message: error instanceof ApiError ? error.message : 'Unable to delete the work package in SAP.' })
    } finally {
      setDeletingWorkPackage(false)
    }
  }
  const confirmDeleteWorkPackage = () => {
    if (!selectedCopySource) return
    onMessage({
      type: 'warning',
      title: 'Delete work package?',
      message: `Delete "${selectedCopySource.name}" (${selectedCopySource.id}) from this project? This action cannot be undone.`,
      confirmLabel: 'Delete',
      onConfirm: () => { void deleteSelectedWorkPackage() },
    })
  }
  const openCopy = () => {
    if (!selectedCopySource) return
    setCopyForm({ name: `${selectedCopySource.name}_Copy`, description: selectedCopySource.description || '', startDate: dateInputValue(selectedCopySource.startDate || ''), endDate: dateInputValue(selectedCopySource.endDate || '') })
    setCopyOptions(defaultWorkPackageCopyOptions)
    setCopyOpen(true)
  }
  const copySelectedWorkPackage = async () => {
    if (!selectedCopySource || !copyForm.name.trim() || !copyForm.startDate || !copyForm.endDate) return
    if ((projectStartDate && copyForm.startDate < projectStartDate) || (projectEndDate && copyForm.endDate > projectEndDate) || copyForm.endDate < copyForm.startDate) {
      onMessage({ type: 'error', title: 'Invalid work package dates', message: 'Choose a duration within the project dates, with the end date on or after the start date.' })
      return
    }
    setCopying(true)
    try {
      const sourceDetails = await projectService.getWorkPackageDemandDetails({ projectId, id: selectedCopySource.id, name: selectedCopySource.name, type: selectedCopySource.type })
      const targetType = !internalProject && selectedCopySource.type === 'service' ? 'service' : 'resource'
      const createdPackage = await projectService.createWorkPackage({
        projectId,
        type: targetType,
        workPackageName: copyForm.name.trim(),
        description: copyForm.description,
        startDate: copyForm.startDate,
        endDate: copyForm.endDate,
        unitId: internalProject ? '' : selectedCopySource.unitId || '',
        unitQuantity: internalProject ? '' : selectedCopySource.unitQuantity || '',
      })
      const failedSections: string[] = []
      if (copyOptions.workItem) {
        for (const workItem of sourceDetails.workItems || []) {
          try { await projectService.createWorkPackageWorkItem({ projectId, workPackageId: createdPackage.workPackageId, workPackageName: copyForm.name.trim(), workItem: workItem.workItem, workItemName: workItem.workItemName }) }
          catch { failedSections.push('Work Item') }
        }
      }
      const demandTypes: Array<{ type: 'team' | 'additional' | 'expense'; enabled: boolean }> = [
        { type: 'team', enabled: copyOptions.team || copyOptions.requestedResources },
        { type: 'additional', enabled: copyOptions.additionalResources },
        { type: 'expense', enabled: copyOptions.expenses },
      ]
      for (const demand of sourceDetails.team || []) {
        const selectedType = demandTypes.find(option => option.type === demand.type)
        if (!selectedType?.enabled) continue
        const requestedWorker = copyOptions.requestedResources ? demand.requestedWorker || '' : ''
        if (!copyOptions.team && demand.type === 'team' && !requestedWorker) continue
        try {
          await projectService.createDemand({
            ...demand,
            projectId,
            workPackageId: createdPackage.workPackageId,
            workPackageName: copyForm.name.trim(),
            workPackageType: targetType,
            copyExisting: true,
            requestedWorker,
            resourceDemandId: undefined,
            staffedResources: [],
            staffedResource: '',
            staffedResourceName: '',
            staffedEffort: '',
          })
        } catch { failedSections.push(demand.type === 'team' ? 'Team / Requested Resources' : demand.type === 'additional' ? 'Additional Resources' : 'Expenses') }
      }
      setCreated(current => [...current, { id: createdPackage.workPackageId, name: copyForm.name.trim(), description: copyForm.description, type: targetType, startDate: copyForm.startDate, endDate: copyForm.endDate, unitId: internalProject ? '' : selectedCopySource.unitId || '', unitQuantity: internalProject ? '' : selectedCopySource.unitQuantity || '' }])
      setDrafts(current => ({ ...current, [createdPackage.workPackageId]: { name: copyForm.name.trim(), description: copyForm.description, startDate: copyForm.startDate, endDate: copyForm.endDate, unitQuantity: internalProject ? '' : selectedCopySource.unitQuantity || '' } }))
      setCopyOpen(false)
      const unsupported = [copyOptions.blockedFunctions ? 'Blocked Functions' : '', copyOptions.attachments ? 'Attachments' : ''].filter(Boolean)
      const incomplete = [...new Set([...failedSections, ...unsupported])]
      onMessage(incomplete.length
        ? { type: 'warning', title: 'Work package copied with omissions', message: `Work package ${createdPackage.workPackageId} was created, but these selected sections were not copied: ${incomplete.join(', ')}.` }
        : { type: 'success', title: 'Work package copied', message: `Work package ${createdPackage.workPackageId} and selected sections were copied.` })
    } catch (error) {
      onMessage({ type: 'error', title: 'Work package copy failed', message: error instanceof ApiError ? error.message : 'Unable to copy the selected work package.' })
    } finally { setCopying(false) }
  }
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void loadBudgetEntries(projectId, created, projectCurrency, signal).then(entries => {
      if (!signal.aborted && entries.length) onBudgetSummariesChange(current => ({ ...current, ...Object.fromEntries(entries) }))
    }).catch(error => { if (!signal.aborted) console.error('New package summary load failed', error) })
    return () => controller.abort()
  }, [existing, created, projectId, projectCurrency, onBudgetSummariesChange])
  const resourcePackages = all.filter(item => item.type === 'resource')
  const servicePackages = all.filter(item => item.type === 'service')
  const availableBudgetColumns = internalProject
    ? budgetColumns.filter(column => !['revenue', 'margin', 'type', 'service', 'quantity'].includes(column.key))
    : budgetColumns
  const orderedColumns = columnOrder.flatMap(key => availableBudgetColumns.filter(column => column.key === key))
  const shownColumns = orderedColumns.filter(column => visibleColumns.includes(column.key))
  // Reserve more space for the two date controls while editing. The default
  // display widths leave the dates too narrow once the selection radio column
  // is added, and can make the remaining columns look uneven.
  const editBudgetColumnWidths: Record<BudgetColumnKey, number> = { ...budgetColumnWidths, duration: 19, type: 8, cost: 9, revenue: 9 }
  const widthForColumn = (key: BudgetColumnKey) => editing ? editBudgetColumnWidths[key] : budgetColumnWidths[key]
  const totalBudgetColumnWidth = shownColumns.reduce((total, column) => total + widthForColumn(column.key), 0)
  const shownBudgetColumnWidths = shownColumns.map(column => `${(widthForColumn(column.key) / totalBudgetColumnWidth) * 100}%`)
  const tableHeaders = [...(editing ? [''] : []), ...shownColumns.map(column => {
    if (column.key === 'staffingStatus') return 'Staffing\nStatus'
    return column.key === 'information' ? '' : column.label
  })]
  const tableHeaderClasses = [...(editing ? [''] : []), ...shownColumns.map(column => column.key === 'staffingStatus' ? 'budget-staffing-heading' : column.key === 'margin' ? 'budget-numeric-heading budget-margin-heading' : numericBudgetColumns.has(column.key) ? 'budget-numeric-heading' : '')]
  const tableColumnWidths = editing ? ['3%', ...shownBudgetColumnWidths.map(width => `${Number.parseFloat(width) * 0.97}%`)] : shownBudgetColumnWidths
  const beginEdit = () => {
    setDrafts(Object.fromEntries(all.map(item => [item.id, { name: item.name, description: item.description || '', startDate: dateInputValue(item.startDate || ''), endDate: dateInputValue(item.endDate || ''), unitQuantity: item.unitQuantity || '' }])))
    setWorkItemDrafts(Object.fromEntries(all.map(item => [item.id, [...(budgetSummaries[item.id]?.workItems || [])]])))
    setSelectedCopyId('')
    setEditing(true)
  }
  useEffect(() => {
    if (editingMode && !editing) beginEdit()
    else if (!editingMode && editing) cancelEdit()
  }, [editingMode])
  const updateDraft = (item: typeof all[number], key: keyof (typeof drafts)[string], value: string) => setDrafts(current => ({ ...current, [item.id]: { ...(current[item.id] || { name: item.name, description: item.description || '', startDate: dateInputValue(item.startDate || ''), endDate: dateInputValue(item.endDate || ''), unitQuantity: item.unitQuantity || '' }), [key]: value } }))
  const cancelEdit = () => { setEditing(false); setDrafts({}); setWorkItemDrafts({}); setWorkItemTarget(null); setOpenedWorkItems(null); setOpenedWorkPackageId(null); setSelectedCopyId(''); setCopyOpen(false) }
  const validateSaveEdits = () => all.some(item => !drafts[item.id]?.name.trim())
    ? { type: 'error' as const, title: 'Work package name required', message: 'Enter a name for every work package before saving.' }
    : null
  const saveEdits = async (): Promise<boolean> => {
    if (savingEdits) return false
    if (validateSaveEdits()) return false
    const changed = all.filter(item => {
      const draft = drafts[item.id]
      return draft && (draft.name.trim() !== item.name || draft.description !== (item.description || '') || draft.startDate !== dateInputValue(item.startDate || '') || draft.endDate !== dateInputValue(item.endDate || ''))
    })
    const changedWorkItems = all.filter(item => {
      const original = budgetSummaries[item.id]?.workItems || []
      const draft = workItemDrafts[item.id] || original
      return JSON.stringify(original.map(value => value.workItem).sort()) !== JSON.stringify(draft.map(value => value.workItem).sort())
    })
    if (!changed.length && !changedWorkItems.length) {
      return false
    }
    setSavingEdits(true)
    const savedIds: string[] = []
    const failures: unknown[] = []
    try {
      for (const item of changed) {
        const draft = drafts[item.id]
        const original = item
        const payload: { workPackageName: string; name?: string; description?: string; startDate?: string; endDate?: string } = { workPackageName: item.name }
        if (draft.name.trim() !== item.name) payload.name = draft.name.trim()
        if (draft.description !== (original.description || '')) payload.description = draft.description
        if (draft.startDate !== dateInputValue(original.startDate || '')) payload.startDate = draft.startDate
        if (draft.endDate !== dateInputValue(original.endDate || '')) payload.endDate = draft.endDate
        try { await projectService.updateWorkPackage(projectId, item.id, payload); savedIds.push(item.id) }
        catch (error) { failures.push(error) }
      }
      for (const item of changedWorkItems) {
        const original = budgetSummaries[item.id]?.workItems || []
        const next = workItemDrafts[item.id] || original
        const originalCodes = new Set(original.map(value => value.workItem))
        const nextCodes = new Set(next.map(value => value.workItem))
        const workPackageName = drafts[item.id]?.name.trim() || item.name
        for (const value of next.filter(value => !originalCodes.has(value.workItem))) {
          try { await projectService.createWorkPackageWorkItem({ projectId, workPackageId: item.id, workPackageName, workItem: value.workItem, workItemName: value.workItemName }) }
          catch (error) { failures.push(error) }
        }
        for (const value of original.filter(value => !nextCodes.has(value.workItem))) {
          try { await projectService.deleteWorkPackageWorkItem({ projectId, workPackageId: item.id, workPackageName: drafts[item.id]?.name.trim() || item.name, workItem: value.workItem }) }
          catch (error) { failures.push(error) }
        }
      }
      const savedDrafts = Object.fromEntries(savedIds.map(id => [id, drafts[id]]))
      if (savedIds.length) onWorkPackagesChange(existing.map(item => {
        const draft = savedDrafts[item.id]
        return draft ? { ...item, name: draft.name.trim(), description: draft.description, startDate: draft.startDate, endDate: draft.endDate } : item
      }))
      if (savedIds.length) setCreated(current => current.map(item => {
        const draft = savedDrafts[item.id]
        return draft ? { ...item, name: draft.name.trim(), description: draft.description, startDate: draft.startDate, endDate: draft.endDate } : item
      }))
      if (failures.length) {
        const firstError = failures[0]
        onMessage({ type: 'error', title: 'Work package update failed', message: firstError instanceof ApiError ? firstError.message : `${failures.length} work package or work item change${failures.length === 1 ? '' : 's'} could not be saved.` })
        throw firstError
      }
      if (changedWorkItems.length) {
        await new Promise(resolve => window.setTimeout(resolve, 1200))
        const refreshed = await limitedMap(changedWorkItems, async item => [item.id, await fetchWorkPackageBudgetSummary(projectId, { ...item, name: drafts[item.id]?.name.trim() || item.name }, projectCurrency)] as const)
        onBudgetSummariesChange(current => ({ ...current, ...Object.fromEntries(refreshed) }))
      }
      return true
    } catch (error) {
      onMessage({ type: 'error', title: 'Work package update failed', message: error instanceof ApiError ? error.message : 'Unable to update the work package in SAP.' })
      throw error
    } finally { setSavingEdits(false) }
  }
  useEffect(() => {
    const onSave = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceSaveRequest>).detail
      if (editing) detail?.register(async () => await saveEdits(), validateSaveEdits)
    }
    window.addEventListener('workspace-save-request', onSave)
    return () => window.removeEventListener('workspace-save-request', onSave)
  }, [editing, saveEdits])
  useEffect(() => {
    const onDirtyCheck = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceDirtyRequest>).detail
      detail?.register(() => all.some(item => {
        const draft = drafts[item.id]
        return Boolean(draft && (draft.name.trim() !== item.name || draft.description !== (item.description || '') || draft.startDate !== dateInputValue(item.startDate || '') || draft.endDate !== dateInputValue(item.endDate || '')))
      }) || all.some(item => JSON.stringify((budgetSummaries[item.id]?.workItems || []).map(value => value.workItem).sort()) !== JSON.stringify((workItemDrafts[item.id] || budgetSummaries[item.id]?.workItems || []).map(value => value.workItem).sort())))
    }
    window.addEventListener('workspace-dirty-request', onDirtyCheck)
    return () => window.removeEventListener('workspace-dirty-request', onDirtyCheck)
  }, [all, budgetSummaries, drafts, workItemDrafts])
  const searchedColumns = orderedColumns.filter(column => column.label.toLowerCase().includes(columnSearch.trim().toLowerCase()))
  const toggleColumn = (key: BudgetColumnKey) => setVisibleColumns(current => current.includes(key) ? current.filter(value => value !== key) : [...current, key])
  const moveColumn = (from: BudgetColumnKey, to: BudgetColumnKey) => setColumnOrder(current => { const next = [...current]; const fromIndex = next.indexOf(from); const toIndex = next.indexOf(to); if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return current; next.splice(fromIndex, 1); next.splice(toIndex, 0, from); return next })
  const openSettings = () => { settingsSnapshot.current = { visible: [...visibleColumns], order: [...columnOrder] }; setColumnSearch(''); setSettingsOpen(true) }
  const cancelSettings = () => { if (settingsSnapshot.current) { setVisibleColumns(settingsSnapshot.current.visible); setColumnOrder(settingsSnapshot.current.order) }; setSettingsOpen(false) }
  const resetSettings = () => { setVisibleColumns([...defaultBudgetColumns]); setColumnOrder(budgetColumns.map(column => column.key)); setColumnSearch('') }
  const showAssignedWorkItems = (item: typeof all[number], workItems: WorkPackageDemandDetailsResponse['workItems'], element: HTMLElement) => {
    const rect = element.getBoundingClientRect()
    setWorkItemPopupPosition({ top: Math.max(12, Math.min(rect.top - 105, window.innerHeight - 280)), left: Math.max(12, Math.min(rect.left + 45, window.innerWidth - 330)) })
    setOpenedWorkPackageId(item.id)
    setOpenedWorkItems(workItems)
  }
  const openWorkItemEditor = (item: typeof all[number]) => {
    const selected = workItemDrafts[item.id] || budgetSummaries[item.id]?.workItems || []
    setWorkItemSelection(selected.map(value => value.workItem))
    setWorkItemSearch('')
    setWorkItemTarget({ id: item.id, name: drafts[item.id]?.name.trim() || item.name })
    setOpenedWorkItems(null)
  }
  const applyWorkItemSelection = async () => {
    if (!workItemTarget || savingWorkItemAssignment) return
    const item = all.find(value => value.id === workItemTarget.id)
    const summary = budgetSummaries[workItemTarget.id]
    const available = summary?.availableWorkItems || summary?.workItems || []
    const currentlySelected = workItemDrafts[workItemTarget.id] || summary?.workItems || []
    const selected = workItemSelection.map(code => available.find(value => value.workItem === code) || currentlySelected.find(value => value.workItem === code)).filter((value): value is WorkPackageDemandDetailsResponse['workItems'][number] => Boolean(value))
    const assignedItems = selected.map(value => ({ ...value, projectId, workPackageId: workItemTarget.id, workPackageName: drafts[workItemTarget.id]?.name.trim() || item?.name || workItemTarget.name }))
    const originalCodes = new Set((summary?.workItems || []).map(value => value.workItem))
    const nextCodes = new Set(assignedItems.map(value => value.workItem))
    setSavingWorkItemAssignment(true)
    try {
      for (const value of assignedItems.filter(value => !originalCodes.has(value.workItem))) {
        await projectService.createWorkPackageWorkItem({ projectId, workPackageId: workItemTarget.id, workPackageName: value.workPackageName, workItem: value.workItem, workItemName: value.workItemName })
      }
      for (const value of (summary?.workItems || []).filter(value => !nextCodes.has(value.workItem))) {
        await projectService.deleteWorkPackageWorkItem({ projectId, workPackageId: workItemTarget.id, workPackageName: drafts[workItemTarget.id]?.name.trim() || item?.name || workItemTarget.name, workItem: value.workItem })
      }
      // Publish the committed assignment as soon as the SAP mutations finish.
      // The open demand screen listens for this event to refresh its Role
      // section's Work Item choices without requiring a page reload. Keep this
      // ahead of the budget-summary refresh, which can lag behind SAP writes.
      setWorkItemDrafts(current => ({ ...current, [workItemTarget.id]: assignedItems }))
      window.dispatchEvent(new CustomEvent('work-package-work-items-draft-changed', { detail: { workPackageId: workItemTarget.id, workItems: assignedItems } }))
      const refreshed = await fetchWorkPackageBudgetSummary(projectId, { id: workItemTarget.id, name: assignedItems[0]?.workPackageName || item?.name || workItemTarget.name, type: item?.type }, projectCurrency)
      const committed = { ...refreshed, workItems: assignedItems }
      onBudgetSummariesChange(current => ({ ...current, [workItemTarget.id]: committed }))
      setWorkItemTarget(null)
    } catch (error) {
      onMessage({ type: 'error', title: 'Work item assignment failed', message: error instanceof ApiError ? error.message : 'Unable to save the assigned work items to SAP.' })
    } finally {
      setSavingWorkItemAssignment(false)
    }
  }
  const renderCell = (column: BudgetColumnKey, item: typeof all[number]) => {
    const summary = budgetSummaries[item.id]
    if (column === 'name') return editing ? <input className="work-package-inline-input" aria-label={`Name for ${item.name}`} required value={drafts[item.id]?.name ?? item.name} onClick={event => event.stopPropagation()} onChange={event => updateDraft(item, 'name', event.target.value)} /> : <span className="work-package-link">{item.name}</span>
    if (column === 'description') return editing ? <input className="work-package-inline-input" aria-label={`Description for ${item.name}`} value={drafts[item.id]?.description ?? item.description ?? ''} onClick={event => event.stopPropagation()} onChange={event => updateDraft(item, 'description', event.target.value)} /> : item.description || '-'
    if (column === 'id') return <span className="work-package-id">{item.id}</span>
    if (column === 'duration') return editing ? <div className="work-package-duration-edit" onClick={event => event.stopPropagation()}><input aria-label={`Start date for ${item.name}`} type="date" value={drafts[item.id]?.startDate ?? dateInputValue(item.startDate || '')} onChange={event => updateDraft(item, 'startDate', event.target.value)} /><input aria-label={`End date for ${item.name}`} type="date" value={drafts[item.id]?.endDate ?? dateInputValue(item.endDate || '')} onChange={event => updateDraft(item, 'endDate', event.target.value)} /></div> : <span className="work-package-duration-range">{item.startDate || '-'} - {item.endDate || '-'}</span>
    if (column === 'workItem') {
      const workItems = editing ? workItemDrafts[item.id] || summary?.workItems || [] : summary?.workItems || []
      if (!workItems.length) return editing ? <button type="button" className="budget-work-item-link" onClick={event => { event.stopPropagation(); openWorkItemEditor(item) }}>Select</button> : 'Unassigned'
      return <button type="button" className="budget-work-item-link" onClick={event => { event.stopPropagation(); showAssignedWorkItems(item, workItems, event.currentTarget) }}>Assigned</button>
    }
    if (column === 'staffingStatus') {
      const status = summary?.status || 'unstaffed'
      const label = status === 'staffed' ? 'Staffed' : status === 'partial' ? 'Partially Staffed' : 'Not Staffed'
      return <span className={`budget-staffing-status ${status}`} title={label} aria-label={label}>{status === 'staffed' ? <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.2 3 3 6-6" /></svg> : status === 'partial' ? '!' : '?'}</span>
    }
    if (column === 'type') return item.type === 'resource' ? <>Resource Based<br />(Time)</> : <>Service Based<br />(Unit)</>
    if (column === 'service') return item.type === 'service' ? summary?.serviceDetails?.service || '-' : '-'
    if (column === 'quantity') {
      if (item.type !== 'service') return '-'
      const details = summary?.serviceDetails
      const quantity = details?.quantity != null ? [details.quantity, details.unit].filter(value => value != null && value !== '').join(' ') : item.unitQuantity || '-'
      return <span className="budget-quantity">{quantity}</span>
    }
    if (column === 'effort') return <span className="budget-effort">{(summary?.effort || 0).toLocaleString()} h</span>
    if (column === 'staffedEffort') return <span className="budget-effort">{(summary?.staffedEffort || 0).toLocaleString()} h</span>
    if (column === 'cost') return <span title={billingMoney(summary?.cost || 0, projectCurrency)}>{compactBudgetMoney(summary?.cost || 0, projectCurrency)}</span>
    if (column === 'revenue') {
      const serviceRevenue = item.type === 'service' ? summary?.serviceDetails?.revenue : null
      if (item.type === 'service' && serviceRevenue == null) return '-'
      const revenue = item.type === 'service' ? numeric(serviceRevenue) : summary?.revenue || 0
      const revenueCurrency = item.type === 'service' ? summary?.serviceDetails?.currency || projectCurrency : projectCurrency
      return <span title={billingMoney(revenue, revenueCurrency)}>{compactBudgetMoney(revenue, revenueCurrency)}</span>
    }
    if (column === 'margin') {
      const margin = summary?.margin
      return margin == null ? 'N/A' : formatMargin(margin)
    }
    if (column === 'information') return <span className="work-package-open" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m9 5 7 7-7 7" /></svg></span>
    return '-'
  }
  const renderRows = (items: typeof all, label?: string) => <>{label && <tr className="budget-group-row"><td colSpan={shownColumns.length + (editing ? 1 : 0)}>{label}</td></tr>}{items.map(item => <tr key={item.id} className={`work-package-row${selectedCopyId === item.id ? ' budget-row-selected' : ''}`} tabIndex={0} onClick={event => rowNavigation.schedule(event, () => openDetails(item))} onDoubleClick={rowNavigation.cancel} onContextMenu={rowNavigation.cancel} {...(!editing && !Object.prototype.hasOwnProperty.call(drafts, item.id) && intentHandlers(signal => Promise.allSettled([
      projectService.getWorkPackageDemandDetails({ ...item, projectId }, signal, true),
      projectService.getWorkPackageFunctions(projectId, item.id, signal),
      projectService.getDetailWorkspace(projectId, signal),
    ]), true))} onKeyDown={event => onRowKeyDown(event, item)} aria-label={`Open details for work package ${item.name}, ${item.id}`}>{editing && <td className="budget-row-select"><input type="radio" name={`work-package-copy-${projectId}`} checked={selectedCopyId === item.id} onClick={event => event.stopPropagation()} onChange={() => setSelectedCopyId(item.id)} aria-label={`Select ${item.name} to copy`} /></td>}{shownColumns.map(column => <td key={column.key} className={column.key === 'duration' ? 'budget-duration' : column.key === 'information' ? 'work-package-open' : numericBudgetColumns.has(column.key) ? `budget-numeric${column.key === 'cost' || column.key === 'revenue' ? ' budget-amount' : ''}` : undefined}>{renderCell(column.key, item)}</td>)}</tr>)}</>
  const renderChoice = (column: { key: BudgetColumnKey; label: string }) => <div className={`column-choice${visibleColumns.includes(column.key) ? ' selected' : ''}${draggedColumn === column.key ? ' dragging' : ''}`} key={column.key} draggable onDragStart={() => setDraggedColumn(column.key)} onDragEnd={() => setDraggedColumn(null)} onDragOver={event => event.preventDefault()} onDrop={() => { if (draggedColumn) moveColumn(draggedColumn, column.key); setDraggedColumn(null) }}><span className="column-drag-handle" aria-hidden="true">â‹®â‹®</span><label><input type="checkbox" checked={visibleColumns.includes(column.key)} onChange={() => toggleColumn(column.key)} /><span>{column.label}</span></label></div>
	const openDetails = (item: { id: string; wbsElementExternalID?: string; name: string; description?: string; type: string; startDate?: string; endDate?: string; unitId?: string; unitQuantity?: string }) => {
    rowNavigation.cancel()
    const draft = drafts[item.id]
    // Join the row preview or start the details GET on direct navigation.
    if (!editing && !draft) {
      void projectService.getWorkPackageDemandDetails({ ...item, projectId }, undefined, true).catch(() => undefined)
    }
    onOpen({ ...item, ...(draft ? { name: draft.name, description: draft.description, startDate: draft.startDate, endDate: draft.endDate } : {}), projectId, companyCode: projectCompanyCode, costCenter: projectCostCenter, customerCode: projectContext.customerCode, currency: projectCurrency, projectStage: projectContext.status || projectContext.stage, blockedFunctions: projectContext.blockedFunctions })
  }
  const onRowKeyDown = (event: React.KeyboardEvent<HTMLTableRowElement>, item: { id: string; name: string; type: string }) => {
    if (editing || event.target !== event.currentTarget) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      openDetails(item)
    }
  }
  return <>
    <div className="card budget-work-packages">
      <div className="card-header"><h2>Work packages <span className="work-package-count">({all.length})</span></h2><div className="work-package-actions">{editing && <button className="primary" type="button" onClick={openCreate}>Create</button>}{editing && <button className="secondary" type="button" onClick={() => { bulkPreservedRows.current = []; setBulkSkippedUnchanged(0); setBulkSkippedSuccess(0); setBulkRows([]); setBulkValidating(false); setBulkProgress(0); setBulkOpen(true) }}>Work packages Bulk Upload</button>}{editing && <button className="secondary" type="button" onClick={openDemandBulkUpload}>Demand Set Bulk Upload</button>}{editing && <button className="secondary" type="button" onClick={openCopy} disabled={!selectedCopySource || deletingWorkPackage}>Copy</button>}{editing && <button className="secondary" type="button" onClick={confirmDeleteWorkPackage} disabled={!selectedCopySource || deletingWorkPackage}>{deletingWorkPackage ? 'Deleting...' : 'Delete'}</button>}<button className="billing-column-settings app-settings-button" type="button" onClick={openSettings} aria-label="Select and reorder budget fields" title="Table settings"><SettingsIcon /></button></div></div>
      {all.length ? shownColumns.length ? <div className={`budget-table${editing ? ' editing' : ''}`}><DataTable headers={tableHeaders} headerClassNames={tableHeaderClasses} columnWidths={tableColumnWidths}>{internalProject ? renderRows(all) : <>{resourcePackages.length > 0 && renderRows(resourcePackages, 'Resource Based (Time)')}{servicePackages.length > 0 && renderRows(servicePackages, 'Service Based (Unit)')}</>}</DataTable></div> : <div className="billing-no-columns">Select at least one field from table settings.</div> : <div className="work-package-empty"><strong>No work packages found</strong><span>This SAP project has no work packages yet.</span></div>}
    </div>

    {settingsOpen && <div className="column-modal-backdrop" role="presentation" onMouseDown={cancelSettings}><div className="column-modal billing-column-modal" role="dialog" aria-modal="true" aria-labelledby="budget-column-modal-title" onMouseDown={event => event.stopPropagation()}><div className="column-modal-header"><h2 id="budget-column-modal-title">Columns</h2><button className="column-reset" type="button" onClick={resetSettings}>Reset</button></div><div className="column-search"><input value={columnSearch} onChange={event => setColumnSearch(event.target.value)} placeholder="Search columns" autoFocus /><span aria-hidden="true">âŒ•</span></div><label className="column-select-all"><input type="checkbox" checked={shownColumns.length === availableBudgetColumns.length} onChange={event => setVisibleColumns(event.target.checked ? availableBudgetColumns.map(column => column.key) : [])} /><strong>Select All</strong><span>Columns ({shownColumns.length}/{availableBudgetColumns.length})</span></label><div className="column-list">{searchedColumns.map(renderChoice)}{!searchedColumns.length && <div className="column-empty">No matching columns</div>}</div><div className="column-modal-actions"><button className="primary" type="button" onClick={() => setSettingsOpen(false)}>OK</button><button className="text-button" type="button" onClick={cancelSettings}>Cancel</button></div></div></div>}
    {openedWorkItems && <div className="work-item-popover-backdrop" role="presentation" onMouseDown={() => { setOpenedWorkItems(null); setOpenedWorkPackageId(null) }}><div className="work-item-picker" style={{ top: workItemPopupPosition.top, left: workItemPopupPosition.left }} role="dialog" aria-modal="false" aria-labelledby="work-item-details-title" onMouseDown={event => event.stopPropagation()}><div className="work-item-picker-header"><strong id="work-item-details-title">Assigned</strong><button type="button" onClick={() => { setOpenedWorkItems(null); setOpenedWorkPackageId(null) }}>Close</button></div><div className="work-item-picker-subheading"><strong>Work Item List</strong></div><div className="work-item-picker-list">{openedWorkItems.map((workItem, index) => <div className="work-item-picker-option" key={`${workItem.workPackageId}-${workItem.workItem}-${index}`}><span>{workItem.workItemName || workItem.workItem || 'Work Item'}</span><small>{workItem.workItem || '-'}</small></div>)}</div>{editing && openedWorkPackageId && <div className="work-item-picker-actions"><button type="button" className="primary" onClick={() => { const item = all.find(value => value.id === openedWorkPackageId); if (item) openWorkItemEditor(item) }}>Edit</button></div>}</div></div>}
    {bulkOpen && (() => {
      const bulkHasResults = bulkRows.some(row => row.status)
      const bulkValidRows = bulkRows.filter(row => !row.error)
      const bulkInvalidCount = bulkRows.length - bulkValidRows.length
      const bulkVerifyRetryCount = bulkHasResults
        ? bulkRows.filter(row => !row.error && (row.status === 'Unknown' || row.status === 'Not attempted')).length
        : bulkRows.filter(row => row.error === 'Verify in SAP').length
      const bulkShowVerifyRetry = !bulkWorking && !bulkValidating && bulkVerifyRetryCount > 0 && (bulkHasResults || bulkValidRows.length === 0)
      const bulkHasFailedRows = bulkHasResults
        ? bulkRows.some(row => row.status === 'Failed')
        : bulkRows.some(row => Boolean(row.error) && row.error !== 'Verify in SAP')
      const bulkShowReupload = !bulkWorking && !bulkValidating && (bulkHasResults ? bulkHasFailedRows : (bulkValidRows.length === 0 && bulkHasFailedRows))
      const bulkPrimaryLabel = bulkWorking
        ? 'Posting...'
        : bulkValidating
          ? 'Validating...'
          : bulkInvalidCount > 0
            ? (bulkValidRows.length > 0
              ? (bulkValidRows.every(row => row.action === 'update')
                ? `Update valid work packages (${bulkValidRows.length})`
                : bulkValidRows.some(row => row.action === 'update')
                  ? `Save & create valid (${bulkValidRows.length})`
                  : `Create valid work packages (${bulkValidRows.length})`)
              : (bulkRows.every(row => row.action === 'update')
                ? 'Update valid work packages (0)'
                : bulkRows.some(row => row.action === 'update')
                  ? 'Save & create valid (0)'
                  : 'Create valid work packages (0)'))
            : bulkRows.every(row => row.action === 'update')
              ? 'Update work packages'
              : bulkRows.some(row => row.action === 'update')
                ? 'Save & create work packages'
                : 'Create work packages'
      return <div className="work-package-modal-backdrop" role="presentation" onMouseDown={() => !bulkWorking && !bulkValidating && setBulkOpen(false)}><div className={`work-package-modal bulk-work-package-modal demand-bulk-modal${bulkRows.length ? ' has-preview' : ''}`} role="dialog" aria-modal="true" aria-labelledby="bulk-work-package-title" onMouseDown={event => event.stopPropagation()}><div className="work-package-modal-header"><div><p className="work-package-step">Budget</p><h2 id="bulk-work-package-title">Workpackages bulk upload</h2></div></div>{!bulkRows.length && <div className="bulk-upload-toolbar"><label className="bulk-file-drop" onDragOver={event => { event.preventDefault(); event.currentTarget.classList.add('is-dragging') }} onDragLeave={event => event.currentTarget.classList.remove('is-dragging')} onDrop={event => { event.preventDefault(); event.currentTarget.classList.remove('is-dragging'); const file = event.dataTransfer.files?.[0]; if (file && !bulkWorking && !bulkValidating) void parseBulkFile(file) }}><span className="bulk-file-drop-icon" aria-hidden="true"><BulkCloudUploadIcon /></span><strong>Upload Excel file</strong><small>Choose the completed template (.xlsx)</small><input type="file" accept=".xlsx,.xls" disabled={bulkWorking || bulkValidating} onChange={event => { void parseBulkFile(event.target.files?.[0]); event.target.value = '' }} /></label>{internalProject ? <button className="bulk-sample-download" type="button" onClick={downloadInternalWorkPackageTemplate}><BulkDownloadIcon /><span>Download sample Excel template</span></button> : <a className="bulk-sample-download" href="#download-wp-template" onClick={event => { event.preventDefault(); void downloadWorkPackageSampleTemplate() }}><BulkDownloadIcon /><span>{downloadingWorkPackageTemplate ? 'Preparing live template...' : 'Download sample Excel template'}</span></a>}</div>}{bulkRows.length > 0 && <><div className="bulk-preview-heading demand-bulk-preview-heading"><div className="demand-bulk-preview-summary"><strong>{bulkHasResults ? 'Results' : 'Preview'} ({bulkRows.length} row{bulkRows.length === 1 ? '' : 's'})</strong><span className="demand-bulk-type-counts">New: {bulkRows.filter(row => row.action === 'create').length} · Update: {bulkRows.filter(row => row.action === 'update').length}{!bulkHasResults && !bulkValidating && bulkInvalidCount > 0 ? ` · Ready: ${bulkValidRows.length} · Errors: ${bulkInvalidCount}` : ''}{bulkSkippedUnchanged > 0 ? ` · Unchanged skipped: ${bulkSkippedUnchanged}` : ''}{bulkSkippedSuccess > 0 ? ` · Success skipped: ${bulkSkippedSuccess}` : ''}</span></div>{(bulkValidating || bulkHasResults) && <span>{bulkValidating ? 'Validating uploaded rows against SAP...' : `${bulkRows.filter(row => row.status === 'Success' || row.status === 'Updated').length} succeeded · ${bulkRows.filter(row => row.status === 'Failed').length} failed · ${bulkRows.filter(row => row.status === 'Unknown' || row.status === 'Not attempted').length} need verification`}</span>}</div><div className="bulk-preview-table"><table><thead><tr><th>Action</th><th>Work Package ID</th>{!internalProject && <th>Type</th>}<th>Name</th><th>Description</th><th>Start</th><th>End</th>{internalProject ? <th>Work Item</th> : <><th>Service</th><th>Quantity</th></>}{bulkHasResults ? <><th>Status</th><th>Reason</th></> : <th>Validation</th>}</tr></thead><tbody>{bulkRows.map((row, index) => <tr key={`${row.sourceRow}-${row.workPackageId || row.name}-${index}`}><td>{row.action === 'update' ? 'Update' : 'New'}</td><td>{row.workPackageId || 'Auto'}</td>{!internalProject && <td>{row.type === 'service' ? 'Service Based (Unit)' : row.type === 'resource' ? 'Resource Based (Time)' : (row.rawType || '—')}</td>}<td>{row.name || '—'}</td>{row.description?.trim() ? <td>{row.description}</td> : <td className="not-applicable">N/A</td>}<td>{formatIsoAsDdMmYyyy(row.startDate)}</td><td>{formatIsoAsDdMmYyyy(row.endDate)}</td>{internalProject ? <td>{row.workItem || '—'}</td> : <>{row.service?.trim() ? <td>{row.service}</td> : row.type === 'resource' ? <td className="not-applicable">N/A</td> : <td>—</td>}{row.unitQuantity?.trim() ? <td>{row.unitQuantity}</td> : row.type === 'resource' ? <td className="not-applicable">N/A</td> : <td>—</td>}</>}{bulkHasResults ? <><td className={`bulk-result-status ${row.status === 'Updated' ? 'success' : (row.status || '').toLowerCase()}`}>{row.status || '—'}</td><td className="bulk-result-reason">{row.reason ? <div className="bulk-validation-list">{row.reason.split('\n').map((line, lineIdx) => <span key={lineIdx}>{line}</span>)}</div> : '—'}</td></> : <td className={bulkValidating ? 'checking' : row.error ? 'invalid' : 'valid'}>{bulkValidating ? 'Validating...' : row.errors?.length ? <div className="bulk-validation-list">{row.errors.map((err, errIdx) => <span key={errIdx}>{err}</span>)}</div> : row.error || 'Ready'}</td>}</tr>)}</tbody></table></div>{bulkWorking && <div className="bulk-progress" role="status"><div className="bulk-progress-label"><strong>{bulkProgressLabel}</strong><span>{bulkProgress}%</span></div><div className="bulk-progress-track"><span style={{ width: `${bulkProgress}%` }} /></div></div>}</>}<div className="form-actions"><button type="button" className="secondary" onClick={() => setBulkOpen(false)} disabled={bulkWorking || bulkValidating}>Cancel</button>{bulkRows.length > 0 && <><button type="button" className="secondary" onClick={() => downloadBulkResult()} disabled={bulkWorking || bulkValidating}>Download results</button>{bulkShowReupload && <><button type="button" className={bulkShowVerifyRetry ? 'secondary' : 'primary'} onClick={event => (event.currentTarget.nextElementSibling as HTMLInputElement | null)?.click()}>Re-upload</button><input type="file" accept=".xlsx,.xls" hidden onChange={event => { void parseBulkFile(event.target.files?.[0]); event.target.value = '' }} /></>}{bulkShowVerifyRetry ? <button type="button" className="primary" onClick={() => void verifyAndRetryBulk()} disabled={bulkWorking || bulkValidating}>Verify &amp; Retry ({bulkVerifyRetryCount})</button> : (!bulkShowReupload && (!bulkHasResults || bulkWorking || bulkValidating)) && <button type="button" className="primary" onClick={() => void submitBulk()} disabled={bulkWorking || bulkValidating || bulkValidRows.length === 0}>{bulkPrimaryLabel}</button>}</>}</div></div></div>
    })()}
    {demandBulkOpen && (() => {
      const demandHasResults = demandBulkRows.some(row => row.status)
      const demandValidRows = demandBulkRows.filter(row => !row.error)
      const demandValidCount = demandValidRows.length
      const demandInvalidCount = demandBulkRows.length - demandValidCount
      const demandVerifyRetryCount = demandHasResults
        ? demandBulkRows.filter(row => !row.error && (row.status === 'Unknown' || row.status === 'Not attempted')).length
        : demandBulkRows.filter(row => row.error === 'Verify in SAP').length
      const demandShowVerifyRetry = !demandBulkWorking && !demandBulkValidating && demandVerifyRetryCount > 0 && (demandHasResults || demandValidCount === 0)
      const demandHasFailedRows = demandHasResults
        ? demandBulkRows.some(row => row.status === 'Failed')
        : demandBulkRows.some(row => Boolean(row.error) && row.error !== 'Verify in SAP')
      const demandShowReupload = !demandBulkWorking && !demandBulkValidating && (demandHasResults ? demandHasFailedRows : (demandValidCount === 0 && demandHasFailedRows))
      const demandPrimaryLabel = demandBulkWorking
        ? 'Posting...'
        : demandBulkValidating
          ? 'Validating...'
          : demandInvalidCount > 0
            ? (demandValidCount > 0
              ? (demandValidRows.every(row => row.action === 'update')
                ? `Update valid demands (${demandValidCount})`
                : demandValidRows.some(row => row.action === 'update')
                  ? `Save & create valid (${demandValidCount})`
                  : `Create valid demands (${demandValidCount})`)
              : (demandBulkRows.every(row => row.action === 'update')
                ? 'Update valid demands (0)'
                : demandBulkRows.some(row => row.action === 'update')
                  ? 'Save & create valid (0)'
                  : 'Create valid demands (0)'))
            : demandBulkRows.every(row => row.action === 'update')
              ? 'Update demands'
              : demandBulkRows.some(row => row.action === 'update')
                ? 'Save & create demands'
                : 'Create demands'
      const demandSucceededCount = demandBulkRows.filter(row => row.status === 'Success' || row.status === 'Updated').length
      const modalContent = <div className="work-package-modal-backdrop" role="presentation" onMouseDown={closeDemandBulkUpload}><div className={`work-package-modal bulk-work-package-modal demand-bulk-modal${demandBulkRows.length ? ' has-preview' : ''}`} role="dialog" aria-modal="true" aria-labelledby="demand-bulk-title" onMouseDown={event => event.stopPropagation()}><div className="work-package-modal-header"><div><p className="work-package-step">Work package details</p><h2 id="demand-bulk-title">Demand set bulk upload</h2></div></div>{!demandBulkRows.length && <div className="bulk-upload-toolbar"><label className="bulk-file-drop" onDragOver={event => { event.preventDefault(); event.currentTarget.classList.add('is-dragging') }} onDragLeave={event => event.currentTarget.classList.remove('is-dragging')} onDrop={event => { event.preventDefault(); event.currentTarget.classList.remove('is-dragging'); const file = event.dataTransfer.files?.[0]; if (file && !demandBulkWorking && !demandBulkValidating) void parseDemandBulkFile(file) }}><span className="bulk-file-drop-icon" aria-hidden="true"><BulkCloudUploadIcon /></span><strong>Upload Excel file</strong><small>Choose the completed template (.xlsx)</small><input type="file" accept=".xlsx,.xls" disabled={demandBulkWorking || demandBulkValidating} onChange={event => { void parseDemandBulkFile(event.target.files?.[0]); event.target.value = '' }} /></label><a className="bulk-sample-download" href="#download-demand-template" onClick={event => { event.preventDefault(); void downloadDemandSampleTemplate() }}><BulkDownloadIcon /><span>{downloadingDemandTemplate ? 'Preparing template...' : 'Download sample Excel template'}</span></a></div>}{demandBulkRows.length > 0 && <><div className="bulk-preview-heading demand-bulk-preview-heading"><div className="demand-bulk-preview-summary"><strong>{demandHasResults ? 'Results' : 'Preview'} ({demandBulkRows.length} row{demandBulkRows.length === 1 ? '' : 's'})</strong><span className="demand-bulk-type-counts">New: {demandBulkRows.filter(row => row.action !== 'update').length} · Update: {demandBulkRows.filter(row => row.action === 'update').length} · Teams: {demandBulkRows.filter(row => row.type === 'team').length} · Additional Resources: {demandBulkRows.filter(row => row.type === 'additional').length} · Expenses: {demandBulkRows.filter(row => row.type === 'expense').length}{!demandHasResults && !demandBulkValidating && demandInvalidCount > 0 ? ` · Ready: ${demandValidCount} · Errors: ${demandInvalidCount}` : ''}{demandSkippedUnchanged > 0 ? ` · Unchanged skipped: ${demandSkippedUnchanged}` : ''}{demandSkippedSuccess > 0 ? ` · Completed skipped: ${demandSkippedSuccess}` : ''}</span></div>{(demandBulkValidating || demandHasResults) && <span>{demandBulkValidating ? 'Comparing uploaded rows against live SAP demands & rates...' : `${demandSucceededCount} succeeded (${demandBulkRows.filter(row => row.status === 'Success').length} created, ${demandBulkRows.filter(row => row.status === 'Updated').length} updated) · ${demandBulkRows.filter(row => row.status === 'Failed').length} failed · ${demandBulkRows.filter(row => row.status === 'Unknown' || row.status === 'Not attempted').length} need verification`}</span>}</div><div className="bulk-preview-table"><table><thead><tr><th>Action</th><th>Work Package ID</th><th>Work Package Name</th><th>Demand Type</th><th>Resource / Expense Type</th><th>Delivery Organization</th><th>Work Item</th><th>Planned Effort</th><th>Billing Category</th><th>Quantity</th><th>Cost</th><th>Revenue</th>{demandHasResults ? <><th>Status</th><th>Reason</th></> : <th>Validation / Changes</th>}</tr></thead><tbody>{demandBulkRows.map((row, index) => { const isServiceWp = isServiceWorkPackageType(row.workPackageType, row.workPackageName); return <tr key={`${row.sourceRow}-${row.demandId || index}`}><td>{row.action === 'update' ? 'Update' : 'New'}</td><td>{row.workPackageId || '—'}</td><td>{row.workPackageName || '—'}</td><td>{row.demandType || '—'}</td><td>{row.resourceName || row.resourceId || '—'}</td>{(row.deliveryServiceOrgName || row.deliveryServiceOrg)?.trim() ? <td>{row.deliveryServiceOrgName || row.deliveryServiceOrg}</td> : row.type === 'expense' ? <td className="not-applicable">N/A</td> : <td>—</td>}{(row.workItemName || row.workItem)?.trim() ? <td>{row.workItemName || row.workItem}</td> : row.type === 'expense' ? <td className="not-applicable">N/A</td> : <td>—</td>}{row.plannedEffort?.trim() ? <td>{row.plannedEffort}</td> : (row.type === 'additional' || row.type === 'expense') ? <td className="not-applicable">N/A</td> : <td>—</td>}{row.billingControlCategory?.trim() ? <td>{row.billingControlCategory}</td> : isServiceWp ? <td className="not-applicable">N/A</td> : <td>—</td>}{row.quantity?.trim() ? <td>{row.quantity}</td> : (row.type === 'team' || row.type === 'expense') ? <td className="not-applicable">N/A</td> : <td>—</td>}<td>{row.expenseCost !== '' ? row.expenseCost : '—'}</td>{row.expenseRevenue?.trim() ? <td>{row.expenseRevenue}</td> : (isServiceWp || row.type === 'expense') ? <td className="not-applicable">N/A</td> : <td>—</td>}{demandHasResults ? <><td className={`bulk-result-status ${row.status === 'Updated' ? 'success' : (row.status || '').toLowerCase()}`}>{row.status || '—'}</td><td className="bulk-result-reason">{row.reason ? <div className="bulk-validation-list">{row.reason.split('\n').map((line, lineIdx) => <span key={lineIdx}>{line}</span>)}</div> : '—'}</td></> : <td className={demandBulkValidating ? 'checking' : row.error ? 'invalid' : 'valid'}>{demandBulkValidating ? 'Validating...' : row.errors?.length ? <div className="bulk-validation-list">{row.errors.map((err, errIdx) => <span key={errIdx}>{err}</span>)}</div> : row.error ? row.error : row.action === 'update' && row.changeSummary?.length ? <div className="bulk-validation-list"><span>Ready (Update)</span>{row.changeSummary.map((diff, diffIdx) => <span key={diffIdx}>{diff}</span>)}</div> : 'Ready'}</td>}</tr> })}</tbody></table></div>{demandBulkWorking && <div className="bulk-progress" role="status"><div className="bulk-progress-label"><strong>{demandBulkProgressLabel}</strong><span>{demandBulkProgress}%</span></div><div className="bulk-progress-track"><span style={{ width: `${demandBulkProgress}%` }} /></div></div>}</>}<div className="form-actions"><button type="button" className="secondary" onClick={closeDemandBulkUpload} disabled={demandBulkWorking || demandBulkValidating}>Cancel</button>{demandBulkRows.length > 0 && <><button type="button" className="secondary" onClick={() => downloadDemandBulkResult()} disabled={demandBulkWorking || demandBulkValidating}>Download results</button>{demandShowReupload && <><button type="button" className={demandShowVerifyRetry ? 'secondary' : 'primary'} onClick={event => (event.currentTarget.nextElementSibling as HTMLInputElement | null)?.click()}>Re-upload</button><input type="file" accept=".xlsx,.xls" hidden onChange={event => { void parseDemandBulkFile(event.target.files?.[0]); event.target.value = '' }} /></>}{demandShowVerifyRetry ? <button type="button" className="primary" onClick={() => void verifyAndRetryDemandBulk()} disabled={demandBulkWorking || demandBulkValidating}>Verify &amp; Retry ({demandVerifyRetryCount})</button> : (!demandShowReupload && (!demandHasResults || demandBulkWorking || demandBulkValidating)) && <button type="button" className="primary" onClick={() => void submitDemandBulk()} disabled={demandBulkWorking || demandBulkValidating || demandValidCount === 0}>{demandPrimaryLabel}</button>}</>}</div></div></div>
      return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent
    })()}
    {workItemTarget && <WorkItemAssignmentModal title={`Work Items: ${workItemTarget.name}`} options={budgetSummaries[workItemTarget.id]?.availableWorkItems || budgetSummaries[workItemTarget.id]?.workItems || []} selected={workItemSelection} search={workItemSearch} onSearch={setWorkItemSearch} onToggle={code => setWorkItemSelection(current => current.includes(code) ? current.filter(value => value !== code) : [...current, code])} onToggleAll={codes => setWorkItemSelection(codes)} onCancel={() => { if (!savingWorkItemAssignment) setWorkItemTarget(null) }} onApply={applyWorkItemSelection} saving={savingWorkItemAssignment} />}
    {copyOpen && <WorkPackageCopyModal form={copyForm} options={copyOptions} submitting={copying} projectStartDate={projectStartDate} projectEndDate={projectEndDate} onFormChange={(key, value) => setCopyForm(current => ({ ...current, [key]: value }))} onOptionChange={(key, value) => setCopyOptions(current => ({ ...current, [key]: value }))} onClose={() => setCopyOpen(false)} onSubmit={() => void copySelectedWorkPackage()} />}
    {createOpen && <WorkPackageModal internalProject={internalProject} form={form} submitting={submitting} projectStartDate={projectStartDate} projectEndDate={projectEndDate} serviceUnits={serviceUnits} onClose={() => setCreateOpen(false)} onChange={update} onSubmit={submit} />}
  </>
}

function WorkPackageModal({ internalProject, form, submitting, projectStartDate, projectEndDate, serviceUnits, onClose, onChange, onSubmit }: { internalProject: boolean; form: WorkPackageFormState; submitting: boolean; projectStartDate: string; projectEndDate: string; serviceUnits: Option[]; onClose: () => void; onChange: <K extends keyof WorkPackageFormState>(key: K, value: WorkPackageFormState[K]) => void; onSubmit: () => void }) {
  return <div className="work-package-modal-backdrop work-package-create-backdrop" role="presentation"><div className={`work-package-modal work-package-create-modal${form.type === 'service' ? ' work-package-create-service-modal' : ''}`} role="dialog" aria-modal="true" aria-labelledby="work-package-title"><div className="work-package-modal-header"><div><h2 id="work-package-title">Create Work Package</h2></div></div><div className={`work-package-form-grid${internalProject ? ' internal-work-package-create-grid' : form.type === 'service' ? ' service-work-package-grid' : ''}`}>{!internalProject && <div className="field"><label>Work Package Type <span className="required">*</span></label><select value={form.type} onChange={event => onChange('type', event.target.value as WorkPackageFormState['type'])} required><option value="">Select Work Package Type</option><option value="resource">Resource Based (Time)</option><option value="service">Service Based (Unit)</option></select></div>}<Field label="Work Package Name" value={form.workPackageName} onChange={value => onChange('workPackageName', value)} required /><Field label="Description" value={form.description} onChange={value => onChange('description', value)} /><Field label="Start Date" type="date" value={form.startDate} onChange={value => onChange('startDate', value)} min={projectStartDate} max={projectEndDate} required /><Field label="End Date" type="date" value={form.endDate || ''} onChange={value => onChange('endDate', value)} min={form.startDate || projectStartDate} max={projectEndDate} required />{form.type === 'service' && <><div className="field"><label>Service Unit <span className="required">*</span></label><select value={form.unitId || ''} onChange={event => onChange('unitId', event.target.value)} required><option value="">Select Service Unit</option>{serviceUnits.map(unit => <option key={unit.code} value={unit.code}>{unit.code} - {unit.name}</option>)}</select></div><Field label="Unit Quantity" type="number" value={form.unitQuantity || ''} onChange={value => onChange('unitQuantity', value)} /></>}</div><div className="form-actions"><button type="button" className="secondary" onClick={onClose} disabled={submitting}>Cancel</button><button type="button" className="primary" onClick={onSubmit} disabled={submitting || !form.type}>{submitting ? 'Creating...' : 'Create work package'}</button></div></div></div>
}
function WorkPackageCopyModal({ form, options, submitting, projectStartDate, projectEndDate, onFormChange, onOptionChange, onClose, onSubmit }: { form: { name: string; description: string; startDate: string; endDate: string }; options: WorkPackageCopyOptions; submitting: boolean; projectStartDate: string; projectEndDate: string; onFormChange: (key: 'name' | 'description' | 'startDate' | 'endDate', value: string) => void; onOptionChange: (key: keyof WorkPackageCopyOptions, value: boolean) => void; onClose: () => void; onSubmit: () => void }) {
  const includeOptions: Array<{ key: keyof WorkPackageCopyOptions; label: string }> = [
    { key: 'blockedFunctions', label: 'Blocked Functions' }, { key: 'workItem', label: 'Work Item' }, { key: 'team', label: 'Team' },
    { key: 'requestedResources', label: 'Requested Resources' }, { key: 'additionalResources', label: 'Additional Resources' },
    { key: 'expenses', label: 'Expenses' }, { key: 'attachments', label: 'Attachments' },
  ]
  return <div className="work-package-modal-backdrop" role="presentation" onMouseDown={onClose}><div className="work-package-modal work-package-copy-modal" role="dialog" aria-modal="true" aria-labelledby="copy-work-package-title" onMouseDown={event => event.stopPropagation()}><div className="work-package-modal-header"><h2 id="copy-work-package-title">Copy Work Package</h2><button type="button" className="text-button" onClick={onClose} disabled={submitting}>Close</button></div><div className="copy-work-package-form"><label className="field"><span>Name <span className="required">*</span></span><input autoFocus value={form.name} onChange={event => onFormChange('name', event.target.value)} required /></label><div className="field"><label>Duration <span className="required">*</span></label><div className="copy-duration-fields"><input aria-label="Copy start date" type="date" value={form.startDate} min={projectStartDate} max={projectEndDate} onChange={event => onFormChange('startDate', event.target.value)} required /><span>to</span><input aria-label="Copy end date" type="date" value={form.endDate} min={form.startDate || projectStartDate} max={projectEndDate} onChange={event => onFormChange('endDate', event.target.value)} required /></div></div><label className="field"><span>Description</span><textarea value={form.description} onChange={event => onFormChange('description', event.target.value)} maxLength={1000} placeholder="Description of the new work package" /></label><fieldset className="copy-work-package-options"><legend>Include:</legend>{includeOptions.map(option => <label key={option.key}><input type="checkbox" checked={options[option.key]} onChange={event => onOptionChange(option.key, event.target.checked)} /><span>{option.label}</span></label>)}</fieldset></div><div className="form-actions"><button type="button" className="primary" onClick={onSubmit} disabled={submitting || !form.name.trim() || !form.startDate || !form.endDate}>{submitting ? 'Copying...' : 'Copy'}</button><button type="button" className="secondary" onClick={onClose} disabled={submitting}>Cancel</button></div></div></div>
}
function WorkItemAssignmentModal({ title, options, selected, search, onSearch, onToggle, onToggleAll, onCancel, onApply, saving = false }: { title: string; options: WorkPackageDemandDetailsResponse['workItems']; selected: string[]; search: string; onSearch: (value: string) => void; onToggle: (code: string) => void; onToggleAll: (codes: string[]) => void; onCancel: () => void; onApply: () => void | Promise<void>; saving?: boolean }) {
  const uniqueOptions = [...new Map(options.filter(item => item.workItem && item.workItem !== 'USR1').map(item => [item.workItem, item])).values()]
  const filteredOptions = uniqueOptions.filter(item => `${item.workItem} ${item.workItemName} ${item.workItemGroup || ''}`.toLowerCase().includes(search.trim().toLowerCase()))
  const visibleCodes = filteredOptions.map(item => item.workItem)
  const allVisibleSelected = visibleCodes.length > 0 && visibleCodes.every(code => selected.includes(code))
  const toggleVisible = () => onToggleAll(allVisibleSelected ? selected.filter(code => !visibleCodes.includes(code)) : [...new Set([...selected, ...visibleCodes])])
  return <div className="column-modal-backdrop work-item-assignment-backdrop" role="presentation" onMouseDown={onCancel}><div className="column-modal work-item-assignment-modal" role="dialog" aria-modal="true" aria-labelledby="work-item-assignment-title" onMouseDown={event => event.stopPropagation()}><div className="column-modal-header"><h2 id="work-item-assignment-title">{title}</h2></div><div className="work-item-assignment-search"><input autoFocus value={search} onChange={event => onSearch(event.target.value)} placeholder="Search work items..." disabled={saving} /></div><div className="work-item-assignment-count">Items Selected: {selected.length}</div><div className="work-item-assignment-table-wrap"><table className="work-item-assignment-table"><thead><tr><th aria-label="Select all"><input type="checkbox" checked={allVisibleSelected} onChange={toggleVisible} aria-label="Select all visible work items" disabled={saving} /></th><th>Work Item</th><th>Work Item Name</th></tr></thead><tbody>{filteredOptions.map(item => <tr key={item.workItem} className={selected.includes(item.workItem) ? 'selected' : ''}><td><input type="checkbox" checked={selected.includes(item.workItem)} onChange={() => onToggle(item.workItem)} aria-label={`Assign ${item.workItem}`} disabled={saving} /></td><td>{item.workItem}</td><td>{item.workItemName || '-'}</td></tr>)}{!filteredOptions.length && <tr><td colSpan={3} className="work-item-assignment-empty">No work items found</td></tr>}</tbody></table></div><div className="column-modal-actions"><button className="primary" type="button" onClick={onApply} disabled={saving}>{saving ? 'Saving...' : 'OK'}</button><button className="text-button" type="button" onClick={onCancel} disabled={saving}>Cancel</button></div></div></div>
}

function BulkCloudUploadIcon() {
  return <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7.6 17.8H6.6A4.2 4.2 0 0 1 6.3 9.45A5.5 5.5 0 0 1 17.1 10.2A3.85 3.85 0 0 1 17.2 17.8H16.4" />
    <path d="M12 20.4V11.8" />
    <path d="M9 14.6L12 11.6L15 14.6" />
  </svg>
}
function BulkDownloadIcon() {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
}
function Field({ label, value, onChange, type = 'text', required, min, max }: { label: string; value: string; onChange: (value: string) => void; type?: string; required?: boolean; min?: string; max?: string }) { return <div className="field"><label>{label} {required && <span className="required">*</span>}</label><input type={type} value={value} min={min || undefined} max={max || undefined} required={required} onChange={event => onChange(event.target.value)} /></div> }
function useProjectBilling(projectId: string, trackDeletedItems = false, active = true) {
  const [data, setData] = useState<ProjectBillingResponse | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => { if (!active || !projectId) return; let cancelled = false; setLoading(true); setError(''); projectService.getBilling(projectId, true).then(result => { if (!cancelled) setData(result) }).catch(reason => { if (!cancelled) setError(reason instanceof ApiError ? reason.message : 'Unable to fetch billing details from SAP.') }).finally(() => { if (!cancelled) setLoading(false) }); return () => { cancelled = true } }, [active, projectId])
  useEffect(() => {
    const onBillingRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId: string; billing: ProjectBillingResponse }>).detail
      if (detail.projectId === projectId) setData(detail.billing)
    }
    const onBillingItemDeleted = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId: string; itemId: string }>).detail
      if (detail.projectId !== projectId) return
      setData(current => current && { ...current, contracts: current.contracts.filter(item => item.id !== detail.itemId) })
    }
    window.addEventListener('project-billing-refreshed', onBillingRefresh)
    if (trackDeletedItems) window.addEventListener('project-billing-item-deleted', onBillingItemDeleted)
    return () => {
      window.removeEventListener('project-billing-refreshed', onBillingRefresh)
      window.removeEventListener('project-billing-item-deleted', onBillingItemDeleted)
    }
  }, [projectId, trackDeletedItems])
  return { data, error, loading }
}

const moneyFormatters = new Map<string, Intl.NumberFormat>()
function moneyLocale(currency: string) { return currency.trim().toUpperCase() === 'INR' ? 'en-IN' : undefined }
function moneyFormatter(currency: string, minimumFractionDigits = 0, maximumFractionDigits = 2) {
  const locale = moneyLocale(currency)
  const key = `${locale || 'default'}:${minimumFractionDigits}:${maximumFractionDigits}`
  let formatter = moneyFormatters.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { minimumFractionDigits, maximumFractionDigits })
    if (moneyFormatters.size >= 32) moneyFormatters.clear()
    moneyFormatters.set(key, formatter)
  }
  return formatter
}
function billingAmountFormatter(currency: string) {
  return moneyFormatter(currency, 2, 2)
}
function billingMoney(value: string | number, currency: string) { const amount = Number(value); return Number.isFinite(amount) ? `${billingAmountFormatter(currency).format(amount)} ${currency}` : '-' }
function BillingAmountInput({ value, currency, onChange }: { value: string; currency: string; onChange: (value: string) => void }) {
  const [typing, setTyping] = useState(false)
  const amount = Number(value)
  const formatter = billingAmountFormatter(currency)
  const parts = formatter.formatToParts(10000.5)
  const group = parts.find(part => part.type === 'group')?.value
  const decimal = parts.find(part => part.type === 'decimal')?.value || '.'
  const displayValue = typing || !value.trim() || !Number.isFinite(amount)
    ? value.replace('.', decimal)
    : formatter.format(amount)

  const updateAmount = (input: string) => {
    const next = (group ? input.replaceAll(group, '') : input).replace(decimal, '.')
    if (!/^\d*(?:\.\d*)?$/.test(next)) return
    setTyping(true)
    onChange(next.startsWith('.') ? `0${next}` : next)
  }

  return <input
    aria-label="Amount to Be Billed"
    className="work-package-inline-input billing-amount-input"
    type="text"
    inputMode="decimal"
    value={displayValue}
    onBlur={() => setTyping(false)}
    onChange={event => updateAmount(event.target.value)}
    onPaste={event => {
      const pasted = event.clipboardData.getData('text/plain').trim()
      const match = pasted.match(/^(.*)\s+([A-Z]{3})$/i)
      if (!match) return
      event.preventDefault()
      if (match[2].toUpperCase() !== currency.trim().toUpperCase()) return
      const input = event.currentTarget
      updateAmount(input.value.slice(0, input.selectionStart ?? 0) + match[1].trim() + input.value.slice(input.selectionEnd ?? input.value.length))
    }}
  />
}
function compactBudgetMoney(value: string | number, currency: string) { const amount = Number(value); return Number.isFinite(amount) ? `${moneyFormatter(currency).format(amount)} ${currency}`.trim() : '-' }
function billingWorkPackages(items: Array<{ id: string; name: string }>) { return items.map(item => item.name).filter(Boolean).join(', ') || '-' }
function billingWorkPackageNameRows(items: Array<{ id: string; name: string }>) {
  const names = items.map(item => item.name).filter(Boolean)
  if (!names.length) return []
  const namesPerLine = names.length > 4 ? 3 : 2
  return Array.from({ length: Math.ceil(names.length / namesPerLine) }, (_, index) => names.slice(index * namesPerLine, (index + 1) * namesPerLine))
}

type BillingColumnKey = 'number' | 'contractType' | 'product' | 'description' | 'workPackages' | 'profitCenter' | 'plannedRevenue' | 'amountToBill' | 'ssp' | 'amountCap' | 'capNotificationThreshold' | 'status' | 'wbsElement' | 'customerMaterial' | 'information' | 'customerReference'
const billingRowsSnapshot = (items: BillingContract[]) => JSON.stringify(items.map(row => {
  const normalizedNumber = (value: string) => {
    const parsed = Number(value)
    return value.trim() && Number.isFinite(parsed) ? String(parsed) : value.trim()
  }
  return {
    id: row.id.trim(),
    billingInstructions: row.billingInstructions,
    contractType: row.contractType.trim(),
    product: row.product.trim(),
    description: row.description.trim(),
    workPackages: row.workPackages.map(item => item.id.trim()).sort(),
    profitCenter: row.profitCenter.trim(),
    plannedRevenue: normalizedNumber(row.plannedRevenue),
    amountToBill: normalizedNumber(row.amountToBill),
    ssp: normalizedNumber(row.ssp),
    amountCap: normalizedNumber(row.amountCap),
    capNotificationThreshold: normalizedNumber(row.capNotificationThreshold),
    status: row.status.trim(),
    wbsElement: row.wbsElement.trim(),
    customerMaterial: row.customerMaterial.trim(),
    customerReference: row.customerReference.trim(),
  }
}))
function billingTypeFor(contractType: string): CreateBillingPlanRequest['billingType'] {
  const type = contractType.toLowerCase()
  return type.includes('period') ? 'periodic' : type.includes('usage') ? 'usageBased' : type.includes('time') || type.includes('t&m') ? 'timeAndMaterials' : 'fixed'
}

const billingColumns: Array<{ key: BillingColumnKey; label: string }> = [
  { key: 'number', label: 'No.' }, { key: 'contractType', label: 'Contract Type' }, { key: 'product', label: 'Product' },
  { key: 'description', label: 'Description' }, { key: 'workPackages', label: 'Assigned Work Packages' }, { key: 'profitCenter', label: 'Profit Center' },
  { key: 'plannedRevenue', label: 'Planned Revenue' }, { key: 'amountToBill', label: 'Amount to Be Billed' },
  { key: 'ssp', label: 'SSP' }, { key: 'amountCap', label: 'Amount Cap' }, { key: 'capNotificationThreshold', label: 'Cap Notification Threshold' },
  { key: 'status', label: 'Status / Rejection Reason' }, { key: 'wbsElement', label: 'Billing Item ID' }, { key: 'customerMaterial', label: 'Customer Material' },
  { key: 'information', label: 'Information' }, { key: 'customerReference', label: 'Customer Reference' },
]
const defaultBillingColumns = billingColumns.filter(column => !['product', 'description', 'ssp', 'amountCap', 'capNotificationThreshold', 'customerMaterial', 'information', 'customerReference'].includes(column.key)).map(column => column.key)
const billingNumericColumns: BillingColumnKey[] = ['plannedRevenue', 'amountToBill', 'amountCap']

function assignedWorkPackageRevenue(workPackages: BillingContract['workPackages'], summaries: Record<string, WorkPackageBudgetSummary>) {
  let total = 0
  for (const id of new Set(workPackages.map(item => item.id))) {
    const summary = summaries[id]
    if (!summary || summary.revenueUnavailable) return undefined
    total += summary.revenue
  }
  return total
}

function updateBillingWorkPackageAssignments(
  rows: BillingContract[],
  billingItemId: string,
  option: BillingContract['workPackages'][number],
  assigned: boolean,
  summaries: Record<string, WorkPackageBudgetSummary>,
  projectProfitCenter: string,
) {
  return rows.map(row => {
    const isTarget = row.id === billingItemId
    const alreadyAssigned = row.workPackages.some(item => item.id === option.id)
    if (!isTarget && !assigned) return row
    const shouldAssign = isTarget && assigned
    if (alreadyAssigned === shouldAssign) return row

    const workPackages = shouldAssign ? [...row.workPackages, option] : row.workPackages.filter(item => item.id !== option.id)
    const plannedRevenue = assignedWorkPackageRevenue(workPackages, summaries)
    return {
      ...row,
      workPackages,
      amountToBill: row.id.startsWith('new-') && plannedRevenue !== undefined ? String(plannedRevenue) : row.amountToBill,
      profitCenter: isTarget && workPackages.length ? row.profitCenter || projectProfitCenter : row.profitCenter,
    }
  })
}

type BillingBulkItemGroup = {
  action?: 'create' | 'update'
  existingContractId?: string
  existingWorkPackageIds?: string[]
  itemStatus?: string
  excelItemNumber: string
  sapItemNumber: string
  contractTypeLabel: string
  sapItemText: string
  billingType: BillingType | ''
  workPackages: Array<{ id: string; name: string; raw: string; sourceRow: number; plannedRevenue: string; amount: string }>
  plannedRevenue: string
  amountToBill: string
  error: string
  errors?: string[]
  status?: 'Success' | 'Failed' | 'Unknown' | 'Not attempted'
  reason?: string
}

function parseBillingContractTypeInput(value: string): { billingType: BillingType; label: string; sapText: string } | null {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ')
  if (!normalized) return null
  const tmMatches = new Set([
    't&m',
    'tm',
    'time & expenses',
    'time and expenses',
    'time & expenses (t&m)',
    'time and expenses (t&m)',
    'time & materials',
    'time and materials',
    'time & material',
    'time and material',
  ])
  if (tmMatches.has(normalized)) {
    return { billingType: 'timeAndMaterials', label: 'T&M', sapText: 'Time and Expenses (T&M)' }
  }
  if (normalized === 'fixed' || normalized === 'fixed price') {
    return { billingType: 'fixed', label: 'Fixed', sapText: 'Fixed Price' }
  }
  if (normalized === 'periodic' || normalized === 'periodic service') {
    return { billingType: 'periodic', label: 'Periodic Service', sapText: 'Periodic Service' }
  }
  if (normalized === 'usage' || normalized === 'usage based' || normalized === 'usage-based') {
    return { billingType: 'usageBased', label: 'Usage based', sapText: 'Usage-Based' }
  }
  return null
}

function Billing({ active, workPackages, createdWorkPackages, projectId, projectName, projectStage, salesOrganization, projectCurrency, projectProfitCenter, serviceOptions, budgetSummaries, onMessage, onBillingDirtyChange, onDetailPageChange, onWorkPackagesChange }: { active: boolean; workPackages: ProjectWorkspaceResponse['workPackages']; createdWorkPackages: CreatedWorkPackage[]; projectId: string; projectName: string; projectStage: string; salesOrganization: string; projectCurrency: string; projectProfitCenter: string; serviceOptions: Option[]; budgetSummaries: Record<string, WorkPackageBudgetSummary>; onMessage: (state: DialogState) => void; onBillingDirtyChange: (dirty: boolean) => void; onDetailPageChange: (open: boolean) => void; onWorkPackagesChange?: (items: ProjectWorkspaceResponse['workPackages']) => void }) {
  const { data, error, loading } = useProjectBilling(projectId, false, active)
  const rowNavigation = useSelectableRowNavigation()
  const [selectedBillingItem, setSelectedBillingItem] = useState<{ contract: BillingContract; index: number } | null>(null)
  useEffect(() => {
    const onDetailBack = (event: Event) => {
      if (!selectedBillingItem) return
      event.preventDefault()
      setSelectedBillingItem(null)
      onDetailPageChange(false)
    }
    window.addEventListener('billing-item-detail-back', onDetailBack)
    return () => window.removeEventListener('billing-item-detail-back', onDetailBack)
  }, [selectedBillingItem, onDetailPageChange])
  const [editingRows, setEditingRows] = useState(false)
  const [rows, setRows] = useState<ProjectBillingResponse['contracts']>([])
  const [savedRows, setSavedRows] = useState<ProjectBillingResponse['contracts']>([])
  const successfullyCreatedBillingRows = useRef(new Set<string>())
  const [workPackageMenu, setWorkPackageMenu] = useState<{ rowIndex: number; left: number; top: number; width: number } | null>(null)
  const [deletingBillingItem, setDeletingBillingItem] = useState(false)
  const [customerReference, setCustomerReference] = useState('')
  const [customerReferenceDate, setCustomerReferenceDate] = useState('')
  const billingCreatedInSession = useRef(false)
  const [billingBulkOpen, setBillingBulkOpen] = useState(false)
  const [billingBulkGroups, setBillingBulkGroups] = useState<BillingBulkItemGroup[]>([])
  const billingPreservedRows = useRef<BillingResultExportRow[]>([])
  const billingTemplateWpsRef = useRef<BillingTemplateWorkPackage[]>([])
  const [billingSkippedSuccess, setBillingSkippedSuccess] = useState(0)
  const [billingLiveStage, setBillingLiveStage] = useState('')
  const [billingBulkWorking, setBillingBulkWorking] = useState(false)
  const [billingBulkValidating, setBillingBulkValidating] = useState(false)
  const [billingBulkProgress, setBillingBulkProgress] = useState(0)
  const [billingBulkProgressLabel, setBillingBulkProgressLabel] = useState('Posting billing items to SAP')
  const [billingBulkFeedback, setBillingBulkFeedback] = useState('')
  const [downloadingBillingTemplate, setDownloadingBillingTemplate] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [columnSearch, setColumnSearch] = useState('')
  const [visibleColumns, setVisibleColumns] = useState<BillingColumnKey[]>(() => defaultBillingColumns)
  const [columnOrder, setColumnOrder] = useState<BillingColumnKey[]>(() => billingColumns.map(column => column.key))
  const [draggedColumn, setDraggedColumn] = useState<BillingColumnKey | null>(null)
  const [servicePriceListOpen, setServicePriceListOpen] = useState(false)
  const [servicePrices, setServicePrices] = useState<ProjectServicePrice[]>([])
  const [servicePricesLoading, setServicePricesLoading] = useState(false)
  const [servicePricesError, setServicePricesError] = useState('')
  const [servicePriceDrafts, setServicePriceDrafts] = useState<Record<string, string>>({})
  const settingsSnapshot = useRef<{ visible: BillingColumnKey[]; order: BillingColumnKey[] } | null>(null)
  const orderedColumns = columnOrder.map(key => billingColumns.find(column => column.key === key)!).filter(Boolean)
  const shownColumns = orderedColumns.filter(column => visibleColumns.includes(column.key))
  const search = columnSearch.trim().toLowerCase()
  const searchedColumns = orderedColumns.filter(column => column.label.toLowerCase().includes(search))
  const persistedRows = savedRows
  const loadServicePrices = async () => {
    if (!salesOrganization) {
      setServicePricesError('The project has no sales organization configured.')
      return
    }
    setServicePricesLoading(true)
    setServicePricesError('')
    try {
      const result = await projectService.getProjectServicePrices(projectId, salesOrganization)
      setServicePrices(result.prices || [])
    } catch (reason) {
      setServicePricesError(reason instanceof ApiError ? reason.message : 'Unable to load service prices from SAP.')
    } finally {
      setServicePricesLoading(false)
    }
  }
  const openServicePriceList = () => { setServicePriceListOpen(true); void loadServicePrices() }
  const updateServicePriceDraft = (material: string, value: string) => setServicePriceDrafts(current => ({ ...current, [material]: value }))
  useEffect(() => {
    const isDirty = Object.keys(servicePriceDrafts).length > 0 || customerReference !== (data?.customerReference || '') || customerReferenceDate !== dateInputValue(data?.customerReferenceDate || '') || rows.some(row => row.id.startsWith('new-') && !successfullyCreatedBillingRows.current.has(row.id)) || billingRowsSnapshot(rows.filter(row => !row.id.startsWith('new-'))) !== billingRowsSnapshot(persistedRows)
    onBillingDirtyChange(isDirty)
    const onDirtyCheck = (event: Event) => (event as CustomEvent<WorkspaceDirtyRequest>).detail?.register(() => isDirty)
    window.addEventListener('workspace-dirty-request', onDirtyCheck)
    return () => window.removeEventListener('workspace-dirty-request', onDirtyCheck)
  }, [customerReference, customerReferenceDate, data, onBillingDirtyChange, persistedRows, rows, servicePriceDrafts])
  useEffect(() => { if (data) { const current = data.contracts.map(contract => ({ ...contract, currency: projectCurrency, dueDates: contract.dueDates.map(item => ({ ...item, currency: projectCurrency })) })); setRows(current); setSavedRows(current) } }, [data, projectCurrency])
  useEffect(() => {
    if (!workPackageMenu) return
    const closeOnOutsideClick = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Element && (target.closest('.billing-work-package-menu') || target.closest('.billing-work-package-trigger'))) return
      setWorkPackageMenu(null)
    }
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setWorkPackageMenu(null) }
    document.addEventListener('pointerdown', closeOnOutsideClick)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [workPackageMenu])
  useEffect(() => { if (data) { setCustomerReference(data.customerReference || ''); setCustomerReferenceDate(dateInputValue(data.customerReferenceDate || '')) } }, [data])
  useEffect(() => {
    const onBillingPlanUpdate = (event: Event) => {
      const detail = (event as CustomEvent<BillingPlanItemUpdated>).detail
      if (detail.projectId !== projectId) return
      const update = (current: BillingContract[]) => current.map(row => row.id === detail.contractId
        ? { ...row, dueDates: detail.dueDates }
        : row)
      setRows(update)
      setSavedRows(update)
    }
    window.addEventListener('billing-plan-item-updated', onBillingPlanUpdate)
    return () => window.removeEventListener('billing-plan-item-updated', onBillingPlanUpdate)
  }, [projectId])
  useEffect(() => {
    const handleEditMode = (event: Event) => { const enabled = Boolean((event as CustomEvent<boolean>).detail); setEditingRows(enabled); if (!enabled) { setRows(current => {
      const datesByItem = new Map(current.map(row => [row.id, row.dueDates]))
      return savedRows.map(row => ({ ...row, dueDates: datesByItem.get(row.id) ?? row.dueDates }))
    }); setServicePriceDrafts({}); successfullyCreatedBillingRows.current.clear(); if (data) { setCustomerReference(data.customerReference || ''); setCustomerReferenceDate(dateInputValue(data.customerReferenceDate || '')) }; billingCreatedInSession.current = false } }
    window.addEventListener('billing-edit-mode', handleEditMode)
    return () => window.removeEventListener('billing-edit-mode', handleEditMode)
  }, [data, projectCurrency, savedRows])
  useEffect(() => {
    const onSave = (event: Event) => {
      if (!editingRows) return
      const detail = (event as CustomEvent<WorkspaceSaveRequest>).detail
      const newRows = rows.filter(row => row.id.startsWith('new-') && !successfullyCreatedBillingRows.current.has(row.id))
      const savedById = new Map(persistedRows.map(row => [row.id, row]))
      const items = rows.flatMap(row => {
        const original = savedById.get(row.id)
        if (!original) return []
        const workPackageIds = row.workPackages.map(item => item.id).sort()
        const assignedChanged = JSON.stringify(workPackageIds) !== JSON.stringify(original.workPackages.map(item => item.id).sort())
        const amountChanged = row.amountToBill.trim() !== original.amountToBill.trim()
          && (!row.amountToBill.trim() || !original.amountToBill.trim() || Number(row.amountToBill) !== Number(original.amountToBill))
        const typeChanged = row.contractType !== original.contractType
        const instructionsChanged = row.billingInstructions !== original.billingInstructions
        if (!assignedChanged && !amountChanged && !typeChanged && !instructionsChanged) return []
        return [{
          salesOrderItem: row.id,
          ...(assignedChanged ? { workPackageIds } : {}),
          ...(instructionsChanged ? { billingInstructions: row.billingInstructions } : {}),
          ...(amountChanged ? { amountToBill: row.amountToBill } : {}),
          ...(typeChanged ? { billingType: billingTypeFor(row.contractType) } : {}),
        }]
      })
      const referenceChanged = customerReference !== (data?.customerReference || '')
      const dateChanged = customerReferenceDate !== dateInputValue(data?.customerReferenceDate || '')
      const billingChanged = items.length > 0 || referenceChanged || dateChanged
      detail?.register(
        async () => {
          const draftRows = rows.filter(row => row.id.startsWith('new-'))
          let salesOrderId = data?.salesOrder
          if (!salesOrderId && draftRows.length) {
            salesOrderId = (await projectService.getBilling(projectId)).salesOrder
            if (!salesOrderId && draftRows.some(row => successfullyCreatedBillingRows.current.has(row.id))) {
              throw new Error('The saved sales order could not be found. Retry after it appears in SAP.')
            }
          }
          const headerChanges = {
            ...(referenceChanged ? { customerReference } : {}),
            ...(dateChanged ? { customerReferenceDate } : {}),
          }
          if (billingChanged && (salesOrderId || items.length || !newRows.length)) {
            await projectService.saveBilling({ projectId, items, ...headerChanges })
          }
          const firstNewItemNumber = Math.max(0, ...rows.filter(row => !row.id.startsWith('new-')).map(row => Number(row.id) || 0)) + 1
          const createdItemNumbers = new Map<string, number>()
          for (const row of newRows) {
            const workPackageIds = [...new Set(row.workPackages.map(item => item.id.trim()).filter(Boolean))]
            if (!workPackageIds.length) throw new Error('Assign at least one work package to each new billing row before saving.')
            const workPackageId = workPackageIds[0]
            const billingType = billingTypeFor(row.contractType)
            const plannedRevenue = assignedWorkPackageRevenue(row.workPackages, budgetSummaries)
            const expectedNetAmount = plannedRevenue !== undefined && plannedRevenue > 0 ? String(plannedRevenue) : row.amountToBill || '0'
            const billingPlanItems = row.dueDates.filter(date => date.date).map(date => ({
              billingPlanBillingDate: dateInputValue(date.date),
              billingPlanAmount: date.amount || '0',
              billingPlanItemDescription: date.note,
              billingPlanItemUsage: date.itemUsage,
              billingPlanServiceStartDate: dateInputValue(date.serviceStart),
              billingPlanServiceEndDate: dateInputValue(date.serviceEnd),
            }))
            const itemNumber = firstNewItemNumber + draftRows.indexOf(row)
            await projectService.createBillingPlan({ projectId, salesOrderId, createSalesOrderItem: true, billingType, workPackageId, workPackageIds, ...(!salesOrderId ? headerChanges : {}), customerPurchaseOrderDate: localIsoDate(), expectedNetAmount, transactionCurrency: projectCurrency, salesOrderItem: String(itemNumber), underlyingPurchaseOrderItem: '', salesOrderItemText: row.description || row.product || row.contractType, billingPlanItems })
            createdItemNumbers.set(row.id, itemNumber)
            successfullyCreatedBillingRows.current.add(row.id)
            billingCreatedInSession.current = true
            if (billingPlanItems.length < row.dueDates.length || !billingPlanItems.length) {
              detail.warn?.(`Billing item ${rows.indexOf(row) + 1}: ${billingPlanItems.length ? 'Rows without a billing due date were skipped.' : 'No billing plan items exist. Please maintain a billing plan.'}`)
            }
            if (!salesOrderId && row !== newRows[newRows.length - 1]) {
              salesOrderId = (await projectService.getBilling(projectId)).salesOrder
              if (!salesOrderId) throw new Error('The saved sales order could not be found. Retry after it appears in SAP.')
            }
          }
          for (const [material, rate] of Object.entries(servicePriceDrafts)) {
            const price = servicePrices.find(item => item.material === material)
            if (!price) throw new Error(`Unable to find service pricing details for ${material}.`)
            await projectService.updateProjectServicePrice({
              projectId,
              material,
              rate,
              currency: price.projectPrice?.currency || price.standardCurrency,
              unit: price.unit || 'H',
              validityStartDate: price.projectPrice?.validityStartDate || price.validityStartDate,
              validityEndDate: price.projectPrice?.validityEndDate || price.validityEndDate,
            })
          }
          if (Object.keys(servicePriceDrafts).length) {
            await loadServicePrices()
            setServicePriceDrafts({})
          }
          if (billingChanged || newRows.length) {
            const refreshed = await projectService.getBilling(projectId)
            const createdDrafts = new Map(newRows.map(row => [createdItemNumbers.get(row.id), row]))
            const billing = {
              ...refreshed,
              contracts: refreshed.contracts.map(contract => {
                const draft = createdDrafts.get(Number(contract.id))
                const enteredDates = draft?.dueDates.filter(row => dateInputValue(row.date)) || []
                // Keep the saved dates visible if SAP's first read still lacks plan rows.
                return enteredDates.length > contract.dueDates.length ? { ...contract, dueDates: enteredDates } : contract
              }),
            }
            window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing } }))
            const saved = billing.contracts.map(contract => ({ ...contract, currency: projectCurrency, dueDates: contract.dueDates.map(item => ({ ...item, currency: projectCurrency })) }))
            setRows(saved)
            setSavedRows(saved)
            setSelectedBillingItem(current => {
              if (!current) return null
              const itemNumber = createdItemNumbers.get(current.contract.id)
              if (itemNumber === undefined) return current
              const index = saved.findIndex(item => Number(item.id) === itemNumber)
              return index < 0 ? current : { contract: saved[index], index }
            })
            setCustomerReference(refreshed.customerReference || '')
            setCustomerReferenceDate(dateInputValue(refreshed.customerReferenceDate || ''))
          }
          return billingChanged || newRows.length > 0 || Object.keys(servicePriceDrafts).length > 0
        },
        () => deletingBillingItem ? 'Wait for the billing item deletion to finish.' : items.some(item => item.amountToBill !== undefined && !/^\d{1,13}(?:\.\d{1,3})?$/.test(item.amountToBill.trim())) ? 'Enter a valid non-negative Amount to Be Billed.' : Object.values(servicePriceDrafts).some(rate => rate === '' || !Number.isFinite(Number(rate)) || Number(rate) < 0) ? 'Enter a valid project-specific price for each edited service.' : newRows.some(row => !row.workPackages[0]?.id) ? 'Assign a work package to each new billing row before saving.' : null,
      )
    }
    window.addEventListener('workspace-save-request', onSave)
    return () => window.removeEventListener('workspace-save-request', onSave)
  }, [budgetSummaries, customerReference, customerReferenceDate, data, deletingBillingItem, editingRows, persistedRows, projectId, projectCurrency, rows, servicePriceDrafts])
  const toggleColumn = (key: BillingColumnKey) => setVisibleColumns(current => current.includes(key) ? current.filter(value => value !== key) : [...current, key])
  const moveColumn = (from: BillingColumnKey, to: BillingColumnKey) => setColumnOrder(current => {
    const next = [...current]; const fromIndex = next.indexOf(from); const toIndex = next.indexOf(to)
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return current
    next.splice(fromIndex, 1); next.splice(toIndex, 0, from); return next
  })
  const openSettings = () => { settingsSnapshot.current = { visible: [...visibleColumns], order: [...columnOrder] }; setColumnSearch(''); setSettingsOpen(true) }
  const cancelSettings = () => { if (settingsSnapshot.current) { setVisibleColumns(settingsSnapshot.current.visible); setColumnOrder(settingsSnapshot.current.order) }; setSettingsOpen(false) }
  const resetSettings = () => { setVisibleColumns(defaultBillingColumns); setColumnOrder(billingColumns.map(column => column.key)); setColumnSearch('') }
  const updateRow = (index: number, key: 'contractType' | 'product' | 'description' | 'profitCenter' | 'plannedRevenue' | 'amountToBill' | 'status', value: string) => setRows(current => current.map((row, rowIndex) => rowIndex === index ? { ...row, [key]: value } : row))
  const workPackageOptionMap = new Map<string, { id: string; name: string; type?: string }>()
  for (const { id, name, type } of [...workPackages, ...createdWorkPackages]) {
    if (id.trim()) workPackageOptionMap.set(id.trim().toUpperCase(), { id, name, type })
  }
  for (const option of rows.flatMap(row => row.workPackages)) if (option.id) {
    const key = option.id.trim().toUpperCase()
    if (!workPackageOptionMap.has(key)) workPackageOptionMap.set(key, option)
  }
  const billingWorkPackageChoices = [...workPackageOptionMap.values()]
  const setBillingWorkPackageAssigned = (billingItemId: string, option: { id: string; name: string }, assigned: boolean) => {
    setRows(current => updateBillingWorkPackageAssignments(current, billingItemId, option, assigned, budgetSummaries, projectProfitCenter))
  }
  const createRow = () => { setRows(current => [...current, { id: `new-${Date.now()}`, salesOrderId: '', editable: true, contractType: '', product: '', description: '', workPackages: [], profitCenter: projectProfitCenter, plannedRevenue: '0', amountToBill: '0', ssp: '', amountCap: '', capNotificationThreshold: '', wbsElement: '', customerMaterial: '', customerReference: '', currency: projectCurrency, status: 'Open', dueDates: [] }]); setEditingRows(true); window.dispatchEvent(new Event('billing-request-edit')) }
  const removeBillingRow = (rowIndex: number) => {
    const selected = rows[rowIndex]
    if (!editingRows || deletingBillingItem || !selected || selected.workPackages.length) return
    const normalizedType = selected.contractType.trim().toLowerCase()
    if (!(normalizedType.includes('time') || normalizedType.includes('t&m') || normalizedType.includes('usage'))) return
    const isDraft = selected.id.startsWith('new-')
    onMessage({
      type: 'warning',
      title: 'Warning',
      variant: 'billing-removal',
      message: isDraft
        ? `Remove draft item ${rowIndex + 1} (${selected.contractType})?`
        : `Item ${rowIndex + 1} (${selected.contractType}) will be deleted from SAP immediately. Do you want to continue?`,
      confirmLabel: 'Remove',
      onConfirm: () => {
        if (isDraft) {
          setRows(current => current.filter(row => row.id !== selected.id))
          return
        }
        setDeletingBillingItem(true)
        void projectService.deleteBillingItem(projectId, selected.id).then(() => {
          setRows(current => current.filter(row => row.id !== selected.id))
          setSavedRows(current => current.filter(row => row.id !== selected.id))
          window.dispatchEvent(new CustomEvent('project-billing-item-deleted', { detail: { projectId, itemId: selected.id } }))
        }).catch(reason => {
          onMessage({ type: 'error', title: 'Unable to delete billing item', message: reason instanceof Error ? reason.message : 'SAP did not confirm the deletion.' })
        }).finally(() => setDeletingBillingItem(false))
      },
    })
  }
  const effectiveBillingStage = String(billingLiveStage || projectStage || '').trim()
  const normalizedProjectStage = effectiveBillingStage.toUpperCase()
  const billingStageAllowed = !normalizedProjectStage || normalizedProjectStage === 'P002' || normalizedProjectStage === 'P003' || normalizedProjectStage.includes('CONTRACT') || normalizedProjectStage.includes('EXECUTION')
  const openBillingBulkUpload = () => {
    billingPreservedRows.current = []
    setBillingSkippedSuccess(0)
    setBillingLiveStage('')
    setBillingBulkFeedback('')
    setBillingBulkGroups([])
    setBillingBulkValidating(false)
    setBillingBulkProgress(0)
    setBillingBulkOpen(true)
  }
  const closeBillingBulkUpload = () => {
    if (billingBulkWorking || billingBulkValidating) return
    billingPreservedRows.current = []
    setBillingSkippedSuccess(0)
    setBillingLiveStage('')
    setBillingBulkOpen(false)
    setBillingBulkGroups([])
    setBillingBulkValidating(false)
    setBillingBulkProgress(0)
    setBillingBulkFeedback('')
  }
  const fetchLiveBillingWorkPackageSummaries = async (
    wps: Array<{ id: string; name: string; type?: string }>,
    effectiveCurrency: string,
  ): Promise<Record<string, { plannedRevenue: number | null }>> => {
    const targetCurrency = currencyCode(effectiveCurrency)
    const entries = await mapBudgetPackages(projectId, wps, async (wp, loaded) => {
        try {
          const details = loaded ?? await projectService.getWorkPackageDemandDetails({
            projectId,
            id: wp.id,
            name: wp.name,
            type: wp.type,
          })
          const demands = details.team || []
          const serviceBased = isServiceWorkPackageType(wp.type, wp.name)
          const sourceCurrencies = [...new Set([
            ...demands.flatMap(item => [item.costCurrency || item.currency, item.revenueCurrency || item.currency]),
            details.serviceDetails?.currency,
          ].map(currencyCode).filter(code => code && code !== targetCurrency))]
          const exchangeRates = targetCurrency && sourceCurrencies.length
            ? await projectService.getCurrencyExchangeRates(targetCurrency, sourceCurrencies).catch(() => null)
            : null
          const rates = Object.fromEntries((exchangeRates?.rates || []).map(rate => [
            currencyCode(rate.sourceCurrency), { rate: Number(rate.exchangeRate), quotation: rate.quotation },
          ]))
          const { revenueTotals } = summarizeWorkPackageBudget(demands, effectiveCurrency, serviceBased, details.serviceDetails, rates)
          if (serviceBased && details.serviceDetails?.revenue == null) {
            return [wp.id, { plannedRevenue: 0 }] as const
          }
          const matchingTotals = revenueTotals.filter(item => !targetCurrency || currencyCode(item.currency) === targetCurrency)
          const totalRev = (matchingTotals.length ? matchingTotals : revenueTotals).reduce((sum, item) => sum + (Number.isFinite(item.amount) ? item.amount : 0), 0)
          return [wp.id, { plannedRevenue: Math.round(totalRev * 100) / 100 }] as const
        } catch {
          const cached = budgetSummaries[wp.id]
          const fallback = cached && !cached.revenueUnavailable && Number.isFinite(cached.revenue)
            ? Math.round(cached.revenue * 100) / 100
            : null
          return [wp.id, { plannedRevenue: fallback }] as const
        }
      })
    return Object.fromEntries(entries)
  }
  const downloadBillingSampleTemplate = async () => {
    if (downloadingBillingTemplate) return
    setDownloadingBillingTemplate(true)
    try {
      const [freshWorkspace, freshBilling] = await Promise.all([
        projectService.getWorkspace(projectId).catch(() => null),
        projectService.getBilling(projectId).catch(() => null),
      ])
      if (freshWorkspace?.workPackages) {
        if (freshWorkspace.workPackages.length > 10 && onWorkPackagesChange) {
          billingRefreshes.set(freshWorkspace.workPackages, new Map())
        }
        onWorkPackagesChange?.(freshWorkspace.workPackages)
      }
      if (freshBilling) {
        window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: freshBilling } }))
      }
      const liveContracts = freshBilling?.contracts || rows
      const assignedByWpId = new Map<string, string>()
      for (const contract of liveContracts) {
        for (const wp of contract.workPackages) {
          if (wp.id.trim()) assignedByWpId.set(wp.id.trim().toUpperCase(), contract.id)
        }
      }
      const effectiveCurrency = currencyCode(freshWorkspace?.project?.currency || projectCurrency) || projectCurrency || 'INR'
      const liveWpSource = freshWorkspace?.workPackages?.length
        ? freshWorkspace.workPackages
        : billingWorkPackageChoices
      const liveSummaries = await fetchLiveBillingWorkPackageSummaries(liveWpSource, effectiveCurrency)
        .finally(() => { billingRefreshes.delete(liveWpSource) })
      const templateWps: BillingTemplateWorkPackage[] = liveWpSource.map(wp => {
        const rev = liveSummaries[wp.id]?.plannedRevenue
        return {
          id: wp.id,
          name: wp.name,
          type: wp.type,
          assignedToItem: assignedByWpId.get(wp.id.trim().toUpperCase()),
          plannedRevenue: typeof rev === 'number' && Number.isFinite(rev) ? rev : null,
        }
      })
      billingTemplateWpsRef.current = templateWps
      const normalizeTemplateContractType = (rawType: string): BillingTemplateExistingRow['contractType'] => {
        const lower = String(rawType || '').trim().toLowerCase()
        if (lower.includes('usage')) return 'Usage based'
        if (lower.includes('period')) return 'Periodic Service'
        if (lower.includes('fixed')) return 'Fixed'
        return 'T&M'
      }
      const existingRows: BillingTemplateExistingRow[] = liveContracts
        .filter(contract => contract.id && !contract.id.startsWith('new-'))
        .flatMap(contract => {
          const contractType = normalizeTemplateContractType(contract.contractType)
          const liveStatus = String(contract.status || 'Open').trim() || 'Open'
          return (contract.workPackages || [])
            .filter(wp => wp.id.trim())
            .map(wp => {
              const liveWp = liveWpSource.find(item => item.id.trim().toUpperCase() === wp.id.trim().toUpperCase())
              const rev = liveSummaries[wp.id]?.plannedRevenue
              return {
                sapItemNumber: contract.id,
                contractType,
                workPackageLabel: formatBillingWorkPackageLabel({ id: wp.id, name: wp.name || liveWp?.name || '' }),
                plannedRevenue: typeof rev === 'number' && Number.isFinite(rev) ? rev : null,
                status: liveStatus,
              }
            })
        })
      const existingItemStatuses = liveContracts
        .filter(contract => contract.id && !contract.id.startsWith('new-'))
        .map(contract => ({
          sapItemNumber: contract.id,
          status: String(contract.status || 'Open').trim() || 'Open',
        }))
      const bytes = buildBillingTemplateWorkbook({
        projectId,
        projectCurrency: effectiveCurrency,
        workPackages: templateWps,
        existingRows,
        existingItemStatuses,
      })
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `${projectId}_Billing_Items_Upload_Template.xlsx`
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
    } catch (reason) {
      setBillingBulkFeedback(reason instanceof Error ? reason.message : 'Unable to generate the billing Excel template.')
    } finally {
      setDownloadingBillingTemplate(false)
    }
  }
  const downloadBillingBulkResult = (groupsToExport = billingBulkGroups, liveContractsOverride?: BillingContract[]) => {
    const activeContracts = liveContractsOverride || rows
    const normItemNo = (v: string) => String(v || '').trim().replace(/^0+/, '') || '0'
    const liveStatusByItemNo = new Map(
      activeContracts
        .filter(c => c.id && !c.id.startsWith('new-'))
        .map(c => [normItemNo(c.id), String(c.status || 'Open').trim() || 'Open']),
    )
    const exportRows: BillingResultExportRow[] = [
      ...billingPreservedRows.current,
      ...groupsToExport.flatMap(group => {
        const sapIdKey = group.sapItemNumber ? normItemNo(group.sapItemNumber) : ''
        const resolvedItemStatus = (sapIdKey && liveStatusByItemNo.get(sapIdKey))
          || group.itemStatus
          || (group.status === 'Success' ? 'Open' : 'New')
        return group.workPackages.map((wp, idx) => ({
          excelItemNumber: group.excelItemNumber,
          sapItemNumber: group.sapItemNumber,
          contractType: group.contractTypeLabel,
          workPackageLabel: wp.id ? formatBillingWorkPackageLabel({ id: wp.id, name: wp.name }) : wp.raw,
          plannedRevenue: wp.plannedRevenue,
          amountToBill: wp.amount !== '' ? wp.amount : (idx === 0 && group.amountToBill !== '0' ? group.amountToBill : ''),
          itemStatus: resolvedItemStatus,
          status: group.status || (group.error ? 'Failed' : 'Pending'),
          reason: group.reason || group.error || '',
        }))
      }),
    ]

    const assignedByWpId = new Map<string, string>()
    for (const contract of activeContracts) {
      if (contract.id.startsWith('new-')) continue
      for (const wp of contract.workPackages) {
        if (wp.id.trim()) assignedByWpId.set(wp.id.trim().toUpperCase(), contract.id)
      }
    }
    for (const group of groupsToExport) {
      if (group.status === 'Success') {
        const assignedLabel = group.sapItemNumber || group.excelItemNumber
        for (const wp of group.workPackages) {
          if (wp.id.trim()) assignedByWpId.set(wp.id.trim().toUpperCase(), assignedLabel)
        }
      }
    }

    const cachedById = new Map(billingTemplateWpsRef.current.map(wp => [wp.id.trim().toUpperCase(), wp]))
    const plannedRevFromGroups = new Map<string, number>()
    for (const group of groupsToExport) {
      for (const wp of group.workPackages) {
        const num = Number(wp.plannedRevenue)
        if (wp.id.trim() && wp.plannedRevenue !== '' && Number.isFinite(num)) {
          plannedRevFromGroups.set(wp.id.trim().toUpperCase(), num)
        }
      }
    }
    const baseWps = billingTemplateWpsRef.current.length
      ? billingTemplateWpsRef.current
      : billingWorkPackageChoices.map(wp => ({
        id: wp.id,
        name: wp.name,
        type: wp.type,
        plannedRevenue: budgetSummaries[wp.id] && !budgetSummaries[wp.id].revenueUnavailable && Number.isFinite(budgetSummaries[wp.id].revenue)
          ? Math.round(budgetSummaries[wp.id].revenue * 100) / 100
          : null,
      }))
    const templateWps: BillingTemplateWorkPackage[] = baseWps.map(wp => {
      const key = wp.id.trim().toUpperCase()
      const rev = plannedRevFromGroups.has(key)
        ? plannedRevFromGroups.get(key)!
        : (cachedById.get(key)?.plannedRevenue ?? wp.plannedRevenue ?? null)
      return {
        id: wp.id,
        name: wp.name,
        type: wp.type,
        assignedToItem: assignedByWpId.get(key),
        plannedRevenue: typeof rev === 'number' && Number.isFinite(rev) ? rev : null,
      }
    })

    const bytes = buildBillingResultWorkbook({
      projectId,
      projectCurrency: projectCurrency || 'INR',
      workPackages: templateWps,
      existingItemStatuses: activeContracts
        .filter(c => c.id && !c.id.startsWith('new-'))
        .map(c => ({ sapItemNumber: c.id, status: String(c.status || 'Open').trim() || 'Open' })),
    }, exportRows)
    const failed = countBulkFailed(exportRows.map(row => row.status))
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = buildBulkResultFilename(projectName, projectId, failed)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
  }
  const parseBillingBulkFile = async (file?: File) => {
    if (!file) return
    setBillingBulkFeedback('')
    setBillingBulkProgress(0)
    try {
    const XLSX = await loadXlsx()
      const book = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: true })
      const targetSheetName = book.SheetNames.find(name => name.trim().toLowerCase() === 'upload data') || book.SheetNames[0]
      const sheet = book.Sheets[targetSheetName]
      if (!sheet) throw new Error('The uploaded Excel file does not contain any worksheet.')
      const rawMatrix = XLSX.utils.sheet_to_json<Array<string | number | Date>>(sheet, { header: 1, defval: '' })
      if (rawMatrix.length < 2) throw new Error('The uploaded Excel file has no billing rows under the header.')

      const headerRow = rawMatrix[0].map(cell => String(cell ?? '').trim().toLowerCase().replace(/\s+/g, ' '))
      const itemCol = headerRow.findIndex(text => /^billing\s*item(?:\s*\*)?$/.test(text) || /^item\s*(#|no|number)$/.test(text) || /^sales\s*order\s*item$/.test(text))
      const typeCol = headerRow.findIndex(text => /^contract\s*type/.test(text) || /^billing\s*type/.test(text))
      const wpCol = headerRow.findIndex(text => /^assigned\s*work\s*package/.test(text) || /^work\s*package(?:s)?$/.test(text))
      if (headerRow.some(text => text.includes('billing due date') || text.includes('item usage') || text.includes('service start'))) {
        throw new Error('This looks like a Billing Due Dates Excel file. Please upload a Billing Items template (with "Billing Item", "Contract Type", and "Assigned Work Packages" columns).')
      }
      if (itemCol < 0 || typeCol < 0 || wpCol < 0) {
        throw new Error('Invalid Excel template. The "Upload Data" sheet must contain "Billing Item", "Contract Type", and "Assigned Work Packages" column headers.')
      }
      const plannedRevCol = headerRow.findIndex(text => /^planned\s*revenue/.test(text))
      const itemStatusCol = headerRow.findIndex(text => /status\s*\/\s*rejection/i.test(text))
      const sapItemCol = headerRow.findIndex(text => /^sap\s*item/.test(text))
      const statusCol = headerRow.findIndex(text => /^status$/.test(text))
      const reasonCol = headerRow.findIndex(text => /^reason$/.test(text))

      // Verify workbook Legend banner project ID if present
      const legendSheetName = book.SheetNames.find(name => name.trim().toLowerCase() === 'legend')
      if (legendSheetName) {
        const legendMatrix = XLSX.utils.sheet_to_json<Array<string | number>>(book.Sheets[legendSheetName], { header: 1, defval: '' })
        const bannerText = String(legendMatrix?.[0]?.[0] ?? '').trim()
        const bannerProjMatch = bannerText.match(/\(([A-Za-z0-9_-]+)\)\s*$/)
        if (bannerProjMatch && bannerProjMatch[1].toUpperCase() !== projectId.trim().toUpperCase()) {
          throw new Error(`This Excel template was downloaded for project "${bannerProjMatch[1]}", not "${projectId}". Please download and use the template for project ${projectId}.`)
        }
      }

      const allNonEmptyRows = rawMatrix
        .map((row, idx) => ({ row, sourceRow: idx + 1 }))
        .slice(1)
        .filter(({ row }) => [itemCol, typeCol, wpCol].some(col => col >= 0 && String(row[col] ?? '').trim() !== ''))

      if (!allNonEmptyRows.length) {
        throw new Error('No pending billing rows were found in the "Upload Data" sheet.')
      }

      // Phase 1: Instant preview using local cached state before live SAP network requests finish
      const instantGroupsByKey = new Map<string, BillingBulkItemGroup>()
      let instantSkipped = 0
      for (const entry of allNonEmptyRows) {
        const rowStatus = statusCol >= 0 ? String(entry.row[statusCol] ?? '').trim().toLowerCase() : ''
        if (statusCol >= 0 && rowStatus === 'success') {
          instantSkipped += 1
          continue
        }
        const rawItem = String(entry.row[itemCol] ?? '').trim()
        const rawType = String(entry.row[typeCol] ?? '').trim()
        const rawWp = String(entry.row[wpCol] ?? '').trim()
        const validItemNumber = /^[1-9]\d*$/.test(rawItem)
        const groupKey = validItemNumber ? rawItem : `invalid-${entry.sourceRow}`
        const parsedType = parseBillingContractTypeInput(rawType)
        let group = instantGroupsByKey.get(groupKey)
        if (!group) {
          group = {
            excelItemNumber: rawItem || `Row ${entry.sourceRow}`,
            sapItemNumber: '',
            contractTypeLabel: parsedType?.label || rawType || '—',
            sapItemText: parsedType?.sapText || rawType || '',
            billingType: parsedType?.billingType || '',
            workPackages: [],
            plannedRevenue: '0',
            amountToBill: '0',
            error: '',
          }
          instantGroupsByKey.set(groupKey, group)
        }
        group.workPackages.push({
          id: '',
          name: '',
          raw: rawWp,
          sourceRow: entry.sourceRow,
          plannedRevenue: '',
          amount: '0',
        })
      }
      if (instantGroupsByKey.size > 0) {
        setBillingSkippedSuccess(instantSkipped)
        setBillingBulkValidating(true)
        setBillingBulkGroups([...instantGroupsByKey.values()])
        await new Promise<void>(resolve => window.setTimeout(resolve, 40))
      }

      // Phase 2: Live SAP fetch + full validation
      const [freshWorkspace, freshBilling] = await Promise.all([
        projectService.getWorkspace(projectId).catch(() => null),
        projectService.getBilling(projectId).catch(() => null),
      ])
      if (!freshBilling) {
        throw new Error('Could not load live SAP Billing Items right now. Please try uploading again so existing assignments are verified safely.')
      }
      if (freshWorkspace?.workPackages) {
        onWorkPackagesChange?.(freshWorkspace.workPackages)
      }
      window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: freshBilling } }))
      const liveStage = String(freshWorkspace?.project?.stage || projectStage || '').trim()
      setBillingLiveStage(liveStage)
      const liveStageUpper = liveStage.toUpperCase()
      const liveStageAllowed = !liveStageUpper || liveStageUpper === 'P002' || liveStageUpper === 'P003' || liveStageUpper.includes('CONTRACT') || liveStageUpper.includes('EXECUTION')

      const effectiveCurrency = currencyCode(freshWorkspace?.project?.currency || projectCurrency) || projectCurrency || 'INR'
      const liveWpChoices = freshWorkspace?.workPackages?.length
        ? freshWorkspace.workPackages.map(wp => ({ id: wp.id, name: wp.name, type: wp.type }))
        : billingWorkPackageChoices
      const liveContracts = freshBilling?.contracts || rows

      const wpById = new Map<string, { id: string; name: string; type?: string }>()
      const wpByNameList = new Map<string, Array<{ id: string; name: string; type?: string }>>()
      for (const wp of liveWpChoices) {
        if (wp.id.trim()) wpById.set(wp.id.trim().toUpperCase(), wp)
        const lowerName = wp.name.trim().toLowerCase()
        if (lowerName) {
          const list = wpByNameList.get(lowerName) || []
          list.push(wp)
          wpByNameList.set(lowerName, list)
        }
      }
      const normBillingItemNo = (v: string) => String(v || '').trim().replace(/^0+/, '') || ''
      const alreadyAssignedInSap = new Map<string, string>()
      const sapContractByWpId = new Map<string, BillingContract>()
      const sapContractByItemNo = new Map<string, BillingContract>()
      for (const contract of liveContracts) {
        if (contract.id && !contract.id.startsWith('new-')) {
          const itemKey = normBillingItemNo(contract.id)
          if (itemKey) sapContractByItemNo.set(itemKey, contract)
        }
        for (const wp of contract.workPackages) {
          if (wp.id.trim()) {
            const key = wp.id.trim().toUpperCase()
            alreadyAssignedInSap.set(key, contract.id)
            sapContractByWpId.set(key, contract)
          }
        }
      }

      const resolveWorkPackage = (rawValue: string): { wp: { id: string; name: string; type?: string } | null; ambiguous?: boolean; nameMismatch?: string; wrongProject?: string } => {
        const text = rawValue.trim()
        if (!text || text.startsWith('(No unassigned')) return { wp: null }
        const projectPrefix = `${projectId.trim().toUpperCase()}.`
        const directById = wpById.get(text.toUpperCase())
        if (directById) return { wp: directById }
        const dashIndex = text.indexOf(' - ')
        if (dashIndex > 0) {
          const left = text.slice(0, dashIndex).trim()
          const right = text.slice(dashIndex + 3).trim()
          if (left.includes('.') && !left.toUpperCase().startsWith(projectPrefix)) {
            return { wp: null, wrongProject: left }
          }
          const byLeft = wpById.get(left.toUpperCase())
          if (!byLeft) return { wp: null }
          if (right && byLeft.name.trim() && right.toLowerCase() !== byLeft.name.trim().toLowerCase()) {
            return { wp: null, nameMismatch: `Work Package ID "${byLeft.id}" has name "${byLeft.name}" in SAP, which does not match "${right}".` }
          }
          return { wp: byLeft }
        }
        const parenMatch = text.match(/^(.*?)\s*\(([^()]+)\)\s*$/)
        if (parenMatch) {
          const leftName = parenMatch[1].trim()
          const parenId = parenMatch[2].trim()
          if (parenId.includes('.') && !parenId.toUpperCase().startsWith(projectPrefix)) {
            return { wp: null, wrongProject: parenId }
          }
          const byParen = wpById.get(parenId.toUpperCase())
          if (!byParen) return { wp: null }
          if (leftName && byParen.name.trim() && leftName.toLowerCase() !== byParen.name.trim().toLowerCase()) {
            return { wp: null, nameMismatch: `Work Package ID "${byParen.id}" has name "${byParen.name}" in SAP, which does not match "${leftName}".` }
          }
          return { wp: byParen }
        }
        if (/^[A-Za-z0-9_-]+\.\d+(?:\.\d+)*$/.test(text) && !text.toUpperCase().startsWith(projectPrefix)) {
          return { wp: null, wrongProject: text }
        }
        const byName = wpByNameList.get(text.toLowerCase()) || []
        if (byName.length === 1) return { wp: byName[0] }
        if (byName.length > 1) return { wp: null, ambiguous: true }
        return { wp: null }
      }

      const preservedRows: BillingResultExportRow[] = []
      const dataRows: Array<{ row: Array<string | number | Date>; sourceRow: number; statusError?: string }> = []
      const consumedExistingWpIds = new Set<string>()
      let skippedExistingBillingItems = 0
      for (const entry of allNonEmptyRows) {
        const rowStatus = statusCol >= 0 ? String(entry.row[statusCol] ?? '').trim() : ''
        const statusLower = rowStatus.toLowerCase()
        if (statusCol < 0) {
          const rawItemText = String(entry.row[itemCol] ?? '').trim()
          const rawTypeText = String(entry.row[typeCol] ?? '').trim()
          const rawWpText = String(entry.row[wpCol] ?? '').trim()
          const resolvedExisting = resolveWorkPackage(rawWpText)
          if (resolvedExisting.wp) {
            const wpKey = resolvedExisting.wp.id.trim().toUpperCase()
            const sapContract = sapContractByWpId.get(wpKey)
            const parsedType = parseBillingContractTypeInput(rawTypeText)
            const sapBillingType = sapContract ? billingTypeFor(sapContract.contractType) : ''
            if (
              sapContract &&
              !consumedExistingWpIds.has(wpKey) &&
              normBillingItemNo(rawItemText) === normBillingItemNo(sapContract.id) &&
              parsedType?.billingType &&
              parsedType.billingType === sapBillingType
            ) {
              consumedExistingWpIds.add(wpKey)
              skippedExistingBillingItems += 1
              continue
            }
          }
        }
        if (statusCol >= 0 && statusLower === 'success') {
          const rawWpText = String(entry.row[wpCol] ?? '').trim()
          const resolvedForSuccess = resolveWorkPackage(rawWpText)
          const sapAssignedItem = resolvedForSuccess.wp ? alreadyAssignedInSap.get(resolvedForSuccess.wp.id.trim().toUpperCase()) : undefined
          if (resolvedForSuccess.wp && sapAssignedItem) {
            const revVal = plannedRevCol >= 0 ? String(entry.row[plannedRevCol] ?? '').trim() : ''
            const matchedContractStatus = sapContractByItemNo.get(normBillingItemNo(sapAssignedItem))?.status
              || (itemStatusCol >= 0 ? String(entry.row[itemStatusCol] ?? '').trim() : '')
              || 'Open'
            preservedRows.push({
              excelItemNumber: String(entry.row[itemCol] ?? '').trim(),
              sapItemNumber: sapItemCol >= 0 && String(entry.row[sapItemCol] ?? '').trim() ? String(entry.row[sapItemCol] ?? '').trim() : sapAssignedItem,
              contractType: String(entry.row[typeCol] ?? '').trim(),
              workPackageLabel: rawWpText,
              plannedRevenue: revVal,
              amountToBill: revVal,
              itemStatus: matchedContractStatus,
              status: 'Success',
              reason: reasonCol >= 0 ? String(entry.row[reasonCol] ?? '').trim() : '',
            })
            continue
          }
          dataRows.push({
            ...entry,
            statusError: 'Not found in SAP',
          })
          continue
        }
        if (statusCol >= 0 && statusLower === 'unknown') {
          dataRows.push({
            ...entry,
            statusError: 'Verify in SAP',
          })
          continue
        }
        dataRows.push(entry)
      }

      if (!dataRows.length) {
        setBillingBulkGroups([])
        if (preservedRows.length > 0) {
          throw new Error('All rows in this result workbook already succeeded in SAP. Nothing left to upload.')
        }
        if (skippedExistingBillingItems > 0) {
          throw new Error('No new billing item rows were added below the existing SAP Billing Items. Add at least one new row in the template before uploading.')
        }
        throw new Error('No pending billing rows were found in the "Upload Data" sheet.')
      }

      const matchedWpsForLiveRevenue = new Map<string, { id: string; name: string; type?: string }>()
      for (const { row } of dataRows) {
        const resolved = resolveWorkPackage(String(row[wpCol] ?? '').trim())
        if (resolved.wp?.id) matchedWpsForLiveRevenue.set(resolved.wp.id, resolved.wp)
        const rawItemNo = String(row[itemCol] ?? '').trim()
        const matchedContract = /^[1-9]\d*$/.test(rawItemNo) ? sapContractByItemNo.get(normBillingItemNo(rawItemNo)) : undefined
        if (matchedContract) {
          for (const existingWp of matchedContract.workPackages) {
            const existingId = existingWp.id.trim()
            if (existingId && !matchedWpsForLiveRevenue.has(existingId)) {
              const liveChoice = wpById.get(existingId.toUpperCase())
              matchedWpsForLiveRevenue.set(existingId, liveChoice || { id: existingId, name: existingWp.name || '' })
            }
          }
        }
      }
      const liveSummaries = matchedWpsForLiveRevenue.size
        ? await fetchLiveBillingWorkPackageSummaries([...matchedWpsForLiveRevenue.values()], effectiveCurrency)
        : {}
      const prevTemplateById = new Map(billingTemplateWpsRef.current.map(wp => [wp.id.trim().toUpperCase(), wp]))
      billingTemplateWpsRef.current = liveWpChoices.map(wp => {
        const key = wp.id.trim().toUpperCase()
        const liveRev = liveSummaries[wp.id]?.plannedRevenue
        const prevRev = prevTemplateById.get(key)?.plannedRevenue
        const budgetCached = budgetSummaries[wp.id]
        const fallbackRev = budgetCached && !budgetCached.revenueUnavailable && Number.isFinite(budgetCached.revenue)
          ? Math.round(budgetCached.revenue * 100) / 100
          : null
        const resolvedRev = typeof liveRev === 'number' && Number.isFinite(liveRev)
          ? liveRev
          : (typeof prevRev === 'number' && Number.isFinite(prevRev) ? prevRev : fallbackRev)
        return {
          id: wp.id,
          name: wp.name,
          type: wp.type,
          assignedToItem: alreadyAssignedInSap.get(key),
          plannedRevenue: resolvedRev,
        }
      })

      const existingMaxItem = Math.max(0, ...liveContracts.filter(item => !item.id.startsWith('new-')).map(item => Number(item.id) || 0))
      const groupsByKey = new Map<string, {
        action: 'create' | 'update'
        existingContract?: BillingContract
        excelItemNumber: string
        contractTypeLabel: string
        sapItemText: string
        billingType: BillingType | ''
        workPackages: Array<{ id: string; name: string; raw: string; sourceRow: number; plannedRevenue: string; amount: string }>
        plannedRevenueSum: number
        amountSum: number
        errors: string[]
      }>()
      const seenExcelWps = new Map<string, string>()

      for (const { row, sourceRow, statusError } of dataRows) {
        const rawItem = String(row[itemCol] ?? '').trim()
        const rawType = String(row[typeCol] ?? '').trim()
        const rawWp = String(row[wpCol] ?? '').trim()

        const validItemNumber = /^[1-9]\d*$/.test(rawItem)
        const normalizedItemNo = validItemNumber ? normBillingItemNo(rawItem) : ''
        const matchedExistingContract = normalizedItemNo ? sapContractByItemNo.get(normalizedItemNo) : undefined
        const groupKey = validItemNumber ? normalizedItemNo : `invalid-${sourceRow}`
        let group = groupsByKey.get(groupKey)
        const parsedType = parseBillingContractTypeInput(rawType)

        if (!group) {
          group = {
            action: matchedExistingContract ? 'update' : 'create',
            existingContract: matchedExistingContract,
            excelItemNumber: rawItem || `Row ${sourceRow}`,
            contractTypeLabel: parsedType?.label || rawType || '—',
            sapItemText: parsedType?.sapText || rawType || '',
            billingType: parsedType?.billingType || '',
            workPackages: [],
            plannedRevenueSum: 0,
            amountSum: 0,
            errors: [],
          }
          groupsByKey.set(groupKey, group)
        }

        const addGroupError = (msg: string) => {
          if (!group!.errors.includes(msg)) group!.errors.push(msg)
        }

        if (statusError) {
          addGroupError(statusError)
        }
        if (!liveStageAllowed) {
          addGroupError('Stage not allowed')
        }
        if (!rawItem) {
          addGroupError('* Billing Item required')
        } else if (!validItemNumber) {
          addGroupError('Invalid Billing Item')
        }
        if (!rawType) {
          addGroupError('* Contract Type required')
        } else if (!parsedType) {
          addGroupError('Invalid Contract Type')
        } else if (matchedExistingContract && billingTypeFor(matchedExistingContract.contractType) !== parsedType.billingType) {
          addGroupError(`Contract Type mismatch (Item #${matchedExistingContract.id} is ${matchedExistingContract.contractType})`)
        } else if (group.billingType && group.billingType !== parsedType.billingType) {
          addGroupError('Mixed Contract Types')
        } else if (!group.billingType) {
          group.billingType = parsedType.billingType
          group.contractTypeLabel = parsedType.label
          group.sapItemText = parsedType.sapText
        }

        const resolvedWp = resolveWorkPackage(rawWp)
        const matchedWp = resolvedWp.wp
        const effectiveType = parsedType?.billingType || group.billingType
        if (!rawWp) {
          addGroupError('* Work Package required')
        } else if (resolvedWp.wrongProject) {
          addGroupError('Wrong Project WP')
        } else if (resolvedWp.nameMismatch) {
          addGroupError('WP name mismatch')
        } else if (resolvedWp.ambiguous) {
          addGroupError('Ambiguous WP')
        } else if (!matchedWp) {
          addGroupError('Invalid Work Package')
        } else {
          const wpKey = matchedWp.id.trim().toUpperCase()
          const assignedItem = alreadyAssignedInSap.get(wpKey)
          if (assignedItem) {
            addGroupError('Already assigned')
          } else if (seenExcelWps.has(wpKey)) {
            addGroupError('Duplicate WP')
          } else {
            seenExcelWps.set(wpKey, group.excelItemNumber)
          }
          const isServiceWp = isServiceWorkPackageType(matchedWp.type, matchedWp.name)
          if (effectiveType === 'usageBased' && !isServiceWp) {
            addGroupError('Needs Service WP')
          } else if (effectiveType && effectiveType !== 'usageBased' && isServiceWp) {
            addGroupError('Needs Resource WP')
          }
        }

        const livePlannedRev = matchedWp ? liveSummaries[matchedWp.id]?.plannedRevenue : null
        const rowPlannedRevNum = typeof livePlannedRev === 'number' && Number.isFinite(livePlannedRev) ? Math.round(livePlannedRev * 100) / 100 : 0
        group.plannedRevenueSum += rowPlannedRevNum
        group.amountSum += rowPlannedRevNum

        group.workPackages.push({
          id: matchedWp?.id || '',
          name: matchedWp?.name || '',
          raw: rawWp,
          sourceRow,
          plannedRevenue: matchedWp ? String(rowPlannedRevNum) : '',
          amount: matchedWp ? String(rowPlannedRevNum) : '0',
        })
      }

      let nextSapItem = existingMaxItem + 1
      const parsedGroups: BillingBulkItemGroup[] = [...groupsByKey.values()].map(group => {
        const roundedPlannedRev = Math.round(group.plannedRevenueSum * 100) / 100
        const roundedSum = Math.round(group.amountSum * 100) / 100
        if (group.action === 'create' && group.billingType && roundedSum < 0 && !group.errors.includes('Invalid Revenue')) {
          group.errors.push('Invalid Revenue')
        }
        const errorText = group.errors.join('\n')
        const sapItemNumber = group.action === 'update' && group.existingContract
          ? group.existingContract.id
          : (errorText ? '' : String(nextSapItem++))
        let computedAmountToBill = String(roundedSum)
        if (group.action === 'update' && group.existingContract) {
          let existingRevSum = 0
          let allExistingRevsKnown = group.existingContract.workPackages.length > 0
          for (const existingWp of group.existingContract.workPackages) {
            const existingId = existingWp.id.trim()
            const liveRev = liveSummaries[existingId]?.plannedRevenue
            const cachedBudget = budgetSummaries[existingId]
            const fallbackRev = cachedBudget && !cachedBudget.revenueUnavailable && Number.isFinite(cachedBudget.revenue)
              ? cachedBudget.revenue
              : undefined
            const resolvedExistingRev = typeof liveRev === 'number' && Number.isFinite(liveRev) ? liveRev : fallbackRev
            if (resolvedExistingRev === undefined) {
              allExistingRevsKnown = false
              break
            }
            existingRevSum += resolvedExistingRev
          }
          const existingBaseAmount = allExistingRevsKnown
            ? existingRevSum
            : (Number(group.existingContract.amountToBill) || Number(group.existingContract.plannedRevenue) || 0)
          const totalUpdatedAmount = Math.round(Math.max(0, existingBaseAmount + roundedSum) * 100) / 100
          computedAmountToBill = String(totalUpdatedAmount)
        }
        return {
          action: group.action,
          existingContractId: group.existingContract?.id,
          existingWorkPackageIds: group.existingContract?.workPackages.map(wp => wp.id).filter(Boolean),
          itemStatus: group.existingContract ? (String(group.existingContract.status || 'Open').trim() || 'Open') : 'New',
          excelItemNumber: group.excelItemNumber,
          sapItemNumber,
          contractTypeLabel: group.contractTypeLabel,
          sapItemText: group.sapItemText,
          billingType: group.billingType,
          workPackages: group.workPackages,
          plannedRevenue: String(roundedPlannedRev),
          amountToBill: computedAmountToBill,
          error: errorText,
          errors: group.errors.length ? group.errors : undefined,
        }
      })

      billingPreservedRows.current = preservedRows
      setBillingSkippedSuccess(preservedRows.length)
      setBillingBulkGroups(parsedGroups)
    } catch (reason) {
      setBillingBulkFeedback(reason instanceof ApiError ? reason.message : reason instanceof Error ? reason.message : 'Unable to process the billing spreadsheet.')
    } finally {
      setBillingBulkValidating(false)
    }
  }
  const executeBillingBulkGroups = async (
    initialGroups: BillingBulkItemGroup[],
    targetIndices: number[],
    progressLabel = 'Posting billing items to SAP',
    keepWorkingOpen = false,
  ) => {
    if (!targetIndices.length) return
    setBillingBulkProgressLabel(progressLabel)
    setBillingBulkWorking(true)
    setBillingBulkFeedback('')
    setBillingBulkProgress(keepWorkingOpen ? 25 : 10)
    const targetSet = new Set(targetIndices)
    const nextGroups = initialGroups.map((group, index) => {
      if (targetSet.has(index)) return { ...group, status: undefined, reason: '' }
      if (group.error && !group.status) return { ...group, status: 'Failed' as const, reason: group.error }
      return { ...group }
    })

    try {
      const updateIndices = targetIndices.filter(index => nextGroups[index].action === 'update' && Boolean(nextGroups[index].existingContractId))
      const createIndices = targetIndices.filter(index => !(nextGroups[index].action === 'update' && Boolean(nextGroups[index].existingContractId)))
      let completedCount = 0

      // Step 1: Add Work Package(s) to existing SAP Billing Items via saveBilling
      for (const groupIndex of updateIndices) {
        const group = nextGroups[groupIndex]
        const targetItemId = group.existingContractId!
        const newWpIds = group.workPackages.map(wp => wp.id).filter(Boolean)
        const mergedWorkPackageIds = [...new Set([...(group.existingWorkPackageIds || []), ...newWpIds])]
        const normalizedUpdatedAmount = group.amountToBill !== undefined && /^\d{1,13}(?:\.\d{1,2})?$/.test(String(group.amountToBill).trim())
          ? String(group.amountToBill).trim()
          : undefined
        try {
          await projectService.saveBilling({
            projectId,
            items: [{
              salesOrderItem: targetItemId,
              workPackageIds: mergedWorkPackageIds,
              ...(normalizedUpdatedAmount !== undefined ? { amountToBill: normalizedUpdatedAmount } : {}),
            }],
          })
          nextGroups[groupIndex].sapItemNumber = targetItemId
          nextGroups[groupIndex].status = 'Success'
          nextGroups[groupIndex].reason = `Added to existing Billing Item #${targetItemId}`
        } catch (updateError) {
          const isUnknown = !(updateError instanceof ApiError) || updateError.status >= 500
          const msg = updateError instanceof ApiError ? updateError.message : updateError instanceof Error ? updateError.message : 'SAP did not confirm the billing item update. Click Verify & Retry to check live SAP safely.'
          nextGroups[groupIndex].status = isUnknown ? 'Unknown' : 'Failed'
          nextGroups[groupIndex].reason = msg
        }
        completedCount += 1
        setBillingBulkGroups([...nextGroups])
        setBillingBulkProgress(Math.round((completedCount / targetIndices.length) * 100))
      }

      // Step 2: Create brand-new SAP Billing Items in batch
      if (createIndices.length) {
        const todayIso = localIsoDate()
        const batchItems: CreateBillingItemsBatchItem[] = createIndices.map(index => {
          const group = nextGroups[index]
          const workPackageIds = [...new Set(group.workPackages.map(wp => wp.id).filter(Boolean))]
          return {
            billingType: group.billingType as BillingType,
            workPackageId: workPackageIds[0] || '',
            workPackageIds,
            expectedNetAmount: group.amountToBill || '0',
            transactionCurrency: projectCurrency || 'INR',
            salesOrderItem: group.sapItemNumber,
            underlyingPurchaseOrderItem: '',
            salesOrderItemText: group.sapItemText || group.contractTypeLabel,
          }
        })

        let usedFallback = false
        try {
          const response = await projectService.createBillingItemsBatch({
            projectId,
            transactionCurrency: projectCurrency || 'INR',
            customerPurchaseOrderDate: todayIso,
            ...(customerReference.trim() ? { customerReference: customerReference.trim() } : {}),
            ...(customerReferenceDate ? { customerReferenceDate } : {}),
            items: batchItems,
          })
          createIndices.forEach((groupIndex, resultIdx) => {
            const outcome = response.results?.[resultIdx]
            if (outcome?.salesOrderItem) nextGroups[groupIndex].sapItemNumber = outcome.salesOrderItem
            if (outcome?.status === 'success') {
              nextGroups[groupIndex].status = 'Success'
              nextGroups[groupIndex].reason = ''
            } else if (outcome?.status === 'unknown') {
              nextGroups[groupIndex].status = 'Unknown'
              nextGroups[groupIndex].reason = outcome.reason || 'Click Verify & Retry to check live SAP safely.'
            } else if (outcome?.status === 'notAttempted') {
              nextGroups[groupIndex].status = 'Not attempted'
              nextGroups[groupIndex].reason = outcome.reason || 'Not sent because the previous batch could not be verified.'
            } else {
              nextGroups[groupIndex].status = 'Failed'
              nextGroups[groupIndex].reason = outcome?.reason || 'SAP rejected this billing item.'
            }
          })
          setBillingBulkProgress(100)
        } catch (batchError) {
          if (batchError instanceof ApiError && batchError.status === 404) {
            usedFallback = true
          } else {
            const msg = batchError instanceof ApiError ? batchError.message : batchError instanceof Error ? batchError.message : 'SAP billing batch timed out. Click Verify & Retry to check live SAP safely.'
            createIndices.forEach(groupIndex => {
              nextGroups[groupIndex].status = 'Unknown'
              nextGroups[groupIndex].reason = msg
            })
            setBillingBulkGroups([...nextGroups])
            setBillingBulkProgress(100)
            setBillingBulkFeedback(msg)
            downloadBillingBulkResult(nextGroups)
            return
          }
        }

        if (usedFallback) {
          // Seamless fallback if the deployed backend does not yet expose POST /api/billing-plans/batch.
          let activeSalesOrderId = data?.salesOrder || ''
          if (!activeSalesOrderId) {
            activeSalesOrderId = (await projectService.getBilling(projectId)).salesOrder || ''
          }
          for (let idx = 0; idx < createIndices.length; idx += 1) {
            const groupIndex = createIndices[idx]
            const item = batchItems[idx]
            try {
              await projectService.createBillingPlan({
                projectId,
                salesOrderId: activeSalesOrderId || undefined,
                createSalesOrderItem: true,
                billingType: item.billingType,
                workPackageId: item.workPackageId,
                workPackageIds: item.workPackageIds,
                ...(!activeSalesOrderId && customerReference.trim() ? { customerReference: customerReference.trim() } : {}),
                ...(!activeSalesOrderId && customerReferenceDate ? { customerReferenceDate } : {}),
                customerPurchaseOrderDate: todayIso,
                expectedNetAmount: item.expectedNetAmount,
                transactionCurrency: item.transactionCurrency || projectCurrency || 'INR',
                salesOrderItem: item.salesOrderItem || nextGroups[groupIndex].sapItemNumber,
                underlyingPurchaseOrderItem: '',
                salesOrderItemText: item.salesOrderItemText || '',
                billingPlanItems: [],
              })
              nextGroups[groupIndex].status = 'Success'
              nextGroups[groupIndex].reason = ''
              if (!activeSalesOrderId && idx < createIndices.length - 1) {
                activeSalesOrderId = (await projectService.getBilling(projectId).catch(() => ({ salesOrder: '' }))).salesOrder || ''
                if (!activeSalesOrderId) {
                  createIndices.slice(idx + 1).forEach(pendingIdx => {
                    nextGroups[pendingIdx].status = 'Not attempted'
                    nextGroups[pendingIdx].reason = 'The new sales order could not be read back from SAP yet. Verify in SAP before retrying.'
                  })
                  setBillingBulkGroups([...nextGroups])
                  setBillingBulkProgress(100)
                  break
                }
              }
            } catch (itemError) {
              const isUnknown = !(itemError instanceof ApiError) || itemError.status >= 500
              nextGroups[groupIndex].status = isUnknown ? 'Unknown' : 'Failed'
              nextGroups[groupIndex].reason = itemError instanceof Error ? itemError.message : 'SAP rejected this billing item.'
              if (!activeSalesOrderId && isUnknown) {
                createIndices.slice(idx + 1).forEach(pendingIdx => {
                  nextGroups[pendingIdx].status = 'Not attempted'
                  nextGroups[pendingIdx].reason = 'Not attempted because the initial sales order creation could not be confirmed. Verify in SAP before retrying.'
                })
                setBillingBulkGroups([...nextGroups])
                setBillingBulkProgress(100)
                break
              }
            }
            completedCount += 1
            setBillingBulkGroups([...nextGroups])
            setBillingBulkProgress(Math.round((completedCount / targetIndices.length) * 100))
          }
        }
      }

      setBillingBulkGroups([...nextGroups])
      let refreshedContracts: BillingContract[] | undefined
      if (nextGroups.some(group => group.status === 'Success')) {
        billingCreatedInSession.current = true
        try {
          const refreshed = await projectService.getBilling(projectId)
          window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: refreshed } }))
          const saved = refreshed.contracts.map(contract => ({
            ...contract,
            currency: projectCurrency,
            dueDates: contract.dueDates.map(item => ({ ...item, currency: projectCurrency })),
          }))
          refreshedContracts = saved
          setRows(saved)
          setSavedRows(saved)
          setCustomerReference(refreshed.customerReference || '')
          setCustomerReferenceDate(dateInputValue(refreshed.customerReferenceDate || ''))
        } catch { /* Keep results visible even if refresh takes longer. */ }
      }
      downloadBillingBulkResult(nextGroups, refreshedContracts)
    } catch (reason) {
      setBillingBulkFeedback(reason instanceof ApiError ? reason.message : reason instanceof Error ? reason.message : 'Unable to upload billing items to SAP.')
    } finally {
      setBillingBulkWorking(false)
    }
  }
  const submitBillingBulk = async () => {
    if (billingBulkWorking || billingBulkValidating || !billingBulkGroups.length) return
    const isRetry = billingBulkGroups.some(group => group.status)
    const targetIndices = billingBulkGroups
      .map((group, index) => ({ group, index }))
      .filter(({ group }) => !group.error && (!isRetry || group.status === 'Failed' || group.status === 'Not attempted'))
      .map(({ index }) => index)
    if (!targetIndices.length) return
    await executeBillingBulkGroups(billingBulkGroups, targetIndices, 'Posting billing items to SAP')
  }
  const isBillingVerifyInSapGroup = (group: BillingBulkItemGroup) =>
    group.error === 'Verify in SAP'
    || (Boolean(group.errors?.includes('Verify in SAP')) && (group.errors || []).every(err => err === 'Verify in SAP' || err === 'Already assigned'))
  const verifyAndRetryBillingBulk = async () => {
    if (billingBulkWorking || billingBulkValidating || !billingBulkGroups.length) return
    const candidateIndices = billingBulkGroups
      .map((group, index) => ((!group.error && (group.status === 'Unknown' || group.status === 'Not attempted')) || isBillingVerifyInSapGroup(group) ? index : -1))
      .filter(index => index >= 0)
    if (!candidateIndices.length) return

    setBillingBulkProgressLabel('Verifying timed-out billing items against live SAP...')
    setBillingBulkWorking(true)
    setBillingBulkFeedback('')
    setBillingBulkProgress(10)

    try {
      const refreshed = await projectService.getBilling(projectId)
      window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: refreshed } }))
      const saved = refreshed.contracts.map(contract => ({
        ...contract,
        currency: projectCurrency,
        dueDates: contract.dueDates.map(item => ({ ...item, currency: projectCurrency })),
      }))
      setRows(saved)
      setSavedRows(saved)
      setCustomerReference(refreshed.customerReference || '')
      setCustomerReferenceDate(dateInputValue(refreshed.customerReferenceDate || ''))

      const normItemNo = (v: string) => String(v || '').trim().replace(/^0+/, '') || '0'
      const wpSignature = (ids: string[]) => [...new Set(ids.map(id => id.trim().toUpperCase()).filter(Boolean))].sort().join('|')
      const consumedContractIds = new Set<string>()
      const reconciledGroups = billingBulkGroups.map(group => ({ ...group }))
      const stillPendingIndices: number[] = []
      let verifiedAlreadySaved = 0

      for (const idx of candidateIndices) {
        const group = reconciledGroups[idx]
        if (isBillingVerifyInSapGroup(group)) {
          group.error = ''
          group.errors = undefined
        }
        if (group.action === 'update' && group.existingContractId) {
          const targetContract = saved.find(contract => normItemNo(contract.id) === normItemNo(group.existingContractId!))
          const liveWpSet = new Set((targetContract?.workPackages || []).map(wp => wp.id.trim().toUpperCase()).filter(Boolean))
          const newWpIds = group.workPackages.map(wp => wp.id.trim().toUpperCase()).filter(Boolean)
          const amountMatches = !group.amountToBill
            || Math.abs((Number(targetContract?.amountToBill) || 0) - (Number(group.amountToBill) || 0)) < 0.01
          if (targetContract && newWpIds.length > 0 && newWpIds.every(wpId => liveWpSet.has(wpId)) && amountMatches) {
            group.status = 'Success'
            group.sapItemNumber = targetContract.id
            group.reason = `Verified in SAP (already added to Billing Item #${targetContract.id})`
            verifiedAlreadySaved += 1
          } else {
            if (targetContract) {
              group.existingWorkPackageIds = targetContract.workPackages.map(wp => wp.id).filter(Boolean)
            }
            stillPendingIndices.push(idx)
          }
          continue
        }
        const targetWpSig = wpSignature(group.workPackages.map(wp => wp.id))
        const targetItemNorm = group.sapItemNumber ? normItemNo(group.sapItemNumber) : ''
        const matched = saved.find(contract => {
          if (consumedContractIds.has(contract.id)) return false
          const contractWpSig = wpSignature(contract.workPackages.map(wp => wp.id))
          if (targetWpSig && contractWpSig && contractWpSig === targetWpSig) return true
          if (targetItemNorm && normItemNo(contract.id) === targetItemNorm) {
            const cType = parseBillingContractTypeInput(contract.contractType)?.billingType
            return !cType || !group.billingType || cType === group.billingType
          }
          return false
        })
        if (matched) {
          consumedContractIds.add(matched.id)
          group.status = 'Success'
          group.sapItemNumber = matched.id || group.sapItemNumber
          group.reason = 'Verified in SAP (already created)'
          verifiedAlreadySaved += 1
        } else {
          stillPendingIndices.push(idx)
        }
      }

      setBillingBulkGroups([...reconciledGroups])

      if (!stillPendingIndices.length) {
        billingCreatedInSession.current = true
        setBillingBulkProgress(100)
        downloadBillingBulkResult(reconciledGroups, saved)
        setBillingBulkWorking(false)
        setBillingBulkFeedback(`All ${verifiedAlreadySaved} timed-out billing item${verifiedAlreadySaved === 1 ? '' : 's'} were already created in SAP. No duplicate upload was needed.`)
        return
      }

      await executeBillingBulkGroups(
        reconciledGroups,
        stillPendingIndices,
        verifiedAlreadySaved > 0
          ? `Verified ${verifiedAlreadySaved} in SAP · Retrying ${stillPendingIndices.length} pending billing item${stillPendingIndices.length === 1 ? '' : 's'}`
          : `Retrying ${stillPendingIndices.length} pending billing item${stillPendingIndices.length === 1 ? '' : 's'} in SAP`,
        true,
      )
    } catch (reason) {
      setBillingBulkWorking(false)
      setBillingBulkFeedback(reason instanceof ApiError ? reason.message : reason instanceof Error ? reason.message : 'Unable to verify existing billing items in SAP right now.')
    }
  }
  const openBillingItem = (contract: BillingContract, index: number) => {
    rowNavigation.cancel()
    setSelectedBillingItem({ contract, index })
    onDetailPageChange(true)
  }
  const renderCell = (column: BillingColumnKey, contract: NonNullable<ProjectBillingResponse['contracts']>[number], index: number) => {
    const rowEditable = contract.id.startsWith('new-') || contract.editable
    if (column === 'number') return index + 1
    if (column === 'workPackages') {
      if (!editingRows) return <span className="billing-work-package-names">{billingWorkPackageNameRows(contract.workPackages).length ? billingWorkPackageNameRows(contract.workPackages).map((nameRow, rowIndex, nameRows) => <span className="billing-work-package-name-row" key={rowIndex}>{nameRow.join(', ')}{rowIndex < nameRows.length - 1 ? ',' : ''}</span>) : '-'}</span>
      const menuId = `billing-work-package-menu-${index}`
      const isOpen = workPackageMenu?.rowIndex === index
      const selectedIds = new Set(contract.workPackages.map(item => item.id))
      const usageBased = contract.contractType.toLowerCase().includes('usage')
      const rowWorkPackageChoices = billingWorkPackageChoices.filter(option => {
        const serviceWorkPackage = ['u', 'service'].includes(String(option.type || '').trim().toLowerCase()) || (!option.type && /^service$/i.test(option.name))
        return usageBased ? serviceWorkPackage : !serviceWorkPackage
      })
      const toggleMenu = (target: HTMLElement) => {
          if (isOpen) { setWorkPackageMenu(null); return }
          const bounds = target.getBoundingClientRect()
          const menuHeight = Math.min(200, Math.max(78, rowWorkPackageChoices.length * 26 + 8))
          setWorkPackageMenu({ rowIndex: index, left: Math.min(bounds.left, window.innerWidth - 220), top: bounds.bottom + menuHeight > window.innerHeight ? Math.max(8, bounds.top - menuHeight) : bounds.bottom, width: Math.min(200, Math.max(180, bounds.width)) })
      }
      return <>
        <div className={`billing-work-package-trigger${contract.workPackages.length === 0 ? ' billing-work-package-empty-selection' : ''}`} role="group" aria-label="Assigned work packages" aria-invalid={contract.workPackages.length === 0} onClick={event => { event.stopPropagation(); toggleMenu(event.currentTarget) }}>
          <span className="billing-work-package-selected-values">{contract.workPackages.length ? contract.workPackages.map(option => <span className="billing-work-package-chip" key={option.id} title={option.name}>
            <span className="billing-work-package-chip-name">{option.name || 'Unnamed work package'}</span>
            <button type="button" className="billing-work-package-chip-remove" aria-label={`Remove ${option.name || 'work package'}`} onClick={event => { event.stopPropagation(); setBillingWorkPackageAssigned(contract.id, option, false) }}>&times;</button>
          </span>) : <span className="billing-work-package-placeholder">Assign Work Packages</span>}</span>
          <button type="button" className="billing-work-package-menu-toggle" aria-label={isOpen ? 'Close work package list' : 'Open work package list'} aria-expanded={isOpen} aria-controls={menuId} onClick={event => { event.stopPropagation(); toggleMenu(event.currentTarget.parentElement as HTMLElement) }}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 5.75 4.5 4.5 4.5-4.5" /></svg></button>
        </div>
        {isOpen && workPackageMenu && createPortal(<div id={menuId} className="billing-work-package-menu" role="group" aria-label="Assigned work packages" onClick={event => event.stopPropagation()} style={{ left: workPackageMenu.left, top: workPackageMenu.top, width: workPackageMenu.width }}>
          {rowWorkPackageChoices.map(option => <label key={option.id} className="billing-work-package-option"><input type="checkbox" checked={selectedIds.has(option.id)} onChange={event => setBillingWorkPackageAssigned(contract.id, option, event.currentTarget.checked)} /><span>{option.name || 'Unnamed work package'}</span></label>)}
          {!rowWorkPackageChoices.length && <span className="billing-work-package-empty">No work packages available for this contract type</span>}
        </div>, document.body)}
      </>
    }
    if (column === 'plannedRevenue') {
      const plannedRevenue = assignedWorkPackageRevenue(contract.workPackages, budgetSummaries)
      return plannedRevenue === undefined ? '—' : billingMoney(plannedRevenue, projectCurrency)
    }
    if (column === 'amountToBill') return editingRows ? <span className="billing-amount-edit" onClick={event => { rowNavigation.cancel(); event.stopPropagation() }}><BillingAmountInput value={contract.amountToBill} currency={contract.currency || projectCurrency} onChange={value => updateRow(index, 'amountToBill', value)} /><span>{contract.currency || projectCurrency}</span></span> : billingMoney(contract.amountToBill, projectCurrency)
    if (column === 'ssp') return contract.ssp || '-'
    if (column === 'amountCap') return contract.amountCap ? billingMoney(contract.amountCap, projectCurrency) : '-'
    if (column === 'capNotificationThreshold') return contract.capNotificationThreshold || '-'
    if (column === 'status') { const normalizedStatus = contract.status.toLowerCase(); const statusClass = normalizedStatus.includes('complete') ? 'completed' : normalizedStatus.includes('progress') ? 'in-progress' : 'open'; return <span className={`billing-status ${statusClass}`}>{contract.status}</span> }
    if (column === 'wbsElement') return contract.wbsElement || '-'
    if (column === 'customerMaterial') return contract.customerMaterial || '-'
    if (column === 'customerReference') return contract.customerReference || '-'
    if (column === 'contractType') {
      if (editingRows && rowEditable) return <select className="work-package-inline-input" value={contract.contractType} onChange={event => updateRow(index, 'contractType', event.target.value)}><option value=""></option><option>Fixed Price</option><option>Time and Expenses (T&amp;M)</option><option>Periodic Service</option><option>Usage Based</option></select>
      if (editingRows) return <span className="billing-readonly-inline">{contract.contractType || '-'}</span>
      return contract.contractType || '-'
    }
    if (column === 'description') return editingRows ? <input className="work-package-inline-input" value={contract.description || ''} onChange={event => updateRow(index, 'description', event.target.value)} /> : contract.description || '-'
    if (column === 'profitCenter') return contract.profitCenter || '-'
    if (column === 'product') return editingRows && rowEditable ? <input className="work-package-inline-input" value={contract.product || ''} onChange={event => updateRow(index, 'product', event.target.value)} /> : contract.product || '-'
    if (column !== 'information') return contract[column] || '-'
    return <span className="billing-info-indicator" aria-label={`Information for billing item ${index + 1}`} title="Billing item information">&#9432;</span>
  }
  if (loading) return <div className="card empty sap-tab-loading" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading billing details from SAP...</span></div>
  if (servicePriceListOpen) return <ServicePriceListPage projectId={projectId} projectName={projectName} prices={servicePrices} options={serviceOptions} loading={servicePricesLoading} error={servicePricesError} editing={editingRows} drafts={servicePriceDrafts} onDraftChange={updateServicePriceDraft} onBack={() => setServicePriceListOpen(false)} onRefresh={() => void loadServicePrices()} />
  if (error) return <div className="card work-package-load-error">{error}</div>
  if (selectedBillingItem) {
    const contract = rows.find(row => row.id === selectedBillingItem.contract.id) || selectedBillingItem.contract
    return <BillingItemDetails key={contract.id} projectId={projectId} contract={contract} index={selectedBillingItem.index} projectCurrency={projectCurrency} editing={editingRows}
      onDraftDueDatesChange={contract.id.startsWith('new-') ? update => setRows(current => current.map(row => row.id === contract.id
        ? { ...row, dueDates: typeof update === 'function' ? update(draftDueDateRows(row.dueDates, row.contractType)) : update }
        : row)) : undefined}
      onInstructionsChange={billingInstructions => setRows(current => current.map(row => row.id === contract.id ? { ...row, billingInstructions } : row))} />
  }
  const renderChoice = (column: { key: BillingColumnKey; label: string }) => <div className={`column-choice${visibleColumns.includes(column.key) ? ' selected' : ''}${draggedColumn === column.key ? ' dragging' : ''}`} key={column.key} draggable onDragStart={() => setDraggedColumn(column.key)} onDragEnd={() => setDraggedColumn(null)} onDragOver={event => event.preventDefault()} onDrop={() => { if (draggedColumn) moveColumn(draggedColumn, column.key); setDraggedColumn(null) }}><span className="column-drag-handle" aria-hidden="true">â‹®â‹®</span><label><input type="checkbox" checked={visibleColumns.includes(column.key)} onChange={() => toggleColumn(column.key)} /><span>{column.label}</span></label></div>
  return <>
    {deletingBillingItem && createPortal(
      <dialog
        className="billing-deletion-progress"
        aria-label="Deleting billing item"
        ref={dialog => { if (dialog && !dialog.open) dialog.showModal() }}
        onCancel={event => event.preventDefault()}
      >
        <div role="status">
          <span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span>
          <span>Deleting…</span>
        </div>
      </dialog>,
      document.body,
    )}
    <section className="billing-general-section"><div className="billing-general-heading"><h3>General</h3></div><div className="billing-general-content"><div className="billing-general-fields"><label>Customer Reference:</label>{editingRows ? <input aria-label="Customer Reference" value={customerReference} onChange={event => setCustomerReference(event.target.value)} /> : <span>{customerReference || '-'}</span>}<label>Customer Reference Date:</label>{editingRows ? <input aria-label="Customer Reference Date" type="date" value={customerReferenceDate} onChange={event => setCustomerReferenceDate(event.target.value)} /> : <span>{data?.customerReferenceDate || '-'}</span>}<label>Amount to Be Billed (Total):</label><span>{billingMoney(rows.reduce((total, row) => total + numeric(row.amountToBill), 0), data?.currency || projectCurrency)}</span></div><div className="billing-general-links"><button type="button" className="billing-service-price-link" onClick={openServicePriceList}>{editingRows ? 'Service Price List' : 'Display Service Price List'}</button><span>Sales Order ({data?.salesOrder || '-'})</span></div></div></section>
    <div className="billing-read-view"><div className={`billing-table${editingRows ? ' editing' : ''}`}><div className="billing-items-heading"><span>Items ({rows.length})</span><div className="billing-table-actions">{editingRows && <><button type="button" className="billing-create-item" onClick={createRow}>Create Billing Item</button><button type="button" onClick={openBillingBulkUpload}>Bulk upload</button></>}<button className="billing-column-settings app-settings-button" type="button" onClick={openSettings} aria-label="Select and reorder billing fields" title="Table settings"><SettingsIcon /></button></div></div>{shownColumns.length ? <DataTable headers={[...shownColumns.map(column => column.label), '']} headerClassNames={[...shownColumns.map(column => column.key === 'amountToBill' ? 'billing-amount-to-bill-heading' : billingNumericColumns.includes(column.key) ? 'billing-numeric-heading' : column.key === 'status' ? 'billing-status-heading' : ''), 'billing-open-heading']}>{rows.length ? rows.map((contract, index) => <tr key={contract.id} className="billing-item-row" onPointerDown={rowNavigation.cancel} onFocus={rowNavigation.cancel} onClick={event => rowNavigation.schedule(event, () => openBillingItem(contract, index))} onDoubleClick={rowNavigation.cancel} onContextMenu={rowNavigation.cancel}>{shownColumns.map(column => <td key={column.key} className={column.key === 'amountToBill' ? 'billing-amount-to-bill-cell billing-numeric' : column.key === 'information' ? 'billing-information' : billingNumericColumns.includes(column.key) ? 'billing-numeric' : column.key === 'status' ? 'billing-status-cell' : column.key === 'workPackages' ? 'billing-work-packages-cell' : undefined}>{renderCell(column.key, contract, index)}</td>)}<td className="billing-open-cell">{(() => { const normalizedType = contract.contractType.trim().toLowerCase(); const canRemoveRow = editingRows && !contract.workPackages.length && (normalizedType.includes('time') || normalizedType.includes('t&m') || normalizedType.includes('usage')); return canRemoveRow ? <button type="button" className="billing-remove-created-row" aria-label={`Remove billing item ${index + 1}`} title="Remove billing item" disabled={deletingBillingItem} onClick={event => { event.stopPropagation(); removeBillingRow(index) }}>×</button> : <button type="button" aria-label={`Open billing item ${index + 1}`} onClick={() => openBillingItem(contract, index)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg></button> })()}</td></tr>) : <tr><td colSpan={shownColumns.length + 1} className="sap-empty-row-cell">No billing contracts were returned by SAP.</td></tr>}</DataTable> : <div className="billing-no-columns">Select at least one field from table settings.</div>}</div></div>

    {settingsOpen && <div className="column-modal-backdrop" role="presentation" onMouseDown={cancelSettings}><div className="column-modal billing-column-modal" role="dialog" aria-modal="true" aria-labelledby="billing-column-modal-title" onMouseDown={event => event.stopPropagation()}><div className="column-modal-header"><h2 id="billing-column-modal-title">Columns</h2><button className="column-reset" type="button" onClick={resetSettings}>Reset</button></div><div className="column-search"><input value={columnSearch} onChange={event => setColumnSearch(event.target.value)} placeholder="Search columns" autoFocus /><span aria-hidden="true">âŒ•</span></div><label className="column-select-all"><input type="checkbox" checked={visibleColumns.length === billingColumns.length} onChange={event => setVisibleColumns(event.target.checked ? billingColumns.map(column => column.key) : [])} /><strong>Select All</strong><span>Columns ({visibleColumns.length}/{billingColumns.length})</span></label><div className="column-list">{searchedColumns.map(renderChoice)}{!searchedColumns.length && <div className="column-empty">No matching columns</div>}</div><div className="column-modal-actions"><button className="primary" type="button" onClick={() => setSettingsOpen(false)}>OK</button><button className="text-button" type="button" onClick={cancelSettings}>Cancel</button></div></div></div>}
    {billingBulkOpen && (() => {
      const billingHasResults = billingBulkGroups.some(group => group.status)
      const billingValidCount = billingBulkGroups.filter(group => !group.error).length
      const billingInvalidCount = billingBulkGroups.length - billingValidCount
      const billingVerifyRetryCount = billingHasResults
        ? billingBulkGroups.filter(group => !group.error && (group.status === 'Unknown' || group.status === 'Not attempted')).length
        : billingBulkGroups.filter(isBillingVerifyInSapGroup).length
      const billingShowVerifyRetry = !billingBulkWorking && !billingBulkValidating && billingVerifyRetryCount > 0 && (billingHasResults || billingValidCount === 0)
      const billingHasFailedRows = billingHasResults
        ? billingBulkGroups.some(group => group.status === 'Failed')
        : billingBulkGroups.some(group => Boolean(group.error) && !isBillingVerifyInSapGroup(group))
      const billingShowReupload = !billingBulkWorking && !billingBulkValidating && (billingHasResults ? billingHasFailedRows : (billingValidCount === 0 && billingHasFailedRows))
      const validBillingGroups = billingBulkGroups.filter(group => !group.error)
      const billingUpdateCount = validBillingGroups.filter(group => group.action === 'update').length
      const billingCreateCount = validBillingGroups.filter(group => group.action !== 'update').length
      const billingPrimaryLabel = billingBulkWorking
        ? 'Posting...'
        : billingBulkValidating
          ? 'Validating...'
          : billingUpdateCount > 0 && billingCreateCount > 0
            ? (billingInvalidCount > 0 ? `Save & create valid (${billingValidCount})` : 'Save & create billing items')
            : billingUpdateCount > 0
              ? (billingInvalidCount > 0 ? `Update valid items (${billingValidCount})` : 'Update billing items')
              : (billingInvalidCount > 0 ? `Create valid items (${billingValidCount})` : 'Create billing items')
      return <div className="work-package-modal-backdrop" role="presentation" onMouseDown={closeBillingBulkUpload}><div className={`work-package-modal bulk-work-package-modal demand-bulk-modal${billingBulkGroups.length ? ' has-preview' : ''}`} role="dialog" aria-modal="true" aria-labelledby="billing-bulk-title" onMouseDown={event => event.stopPropagation()}><div className="work-package-modal-header"><div><p className="work-package-step">Billing items</p><h2 id="billing-bulk-title">Billing item bulk upload</h2></div></div>{!billingStageAllowed && <p className="billing-action-feedback" role="alert">Project stage is {effectiveBillingStage}. Move project to Contract Preparation (P002) or In Execution (P003) before creating billing items in SAP.</p>}{!billingBulkGroups.length && <div className="bulk-upload-toolbar"><label className="bulk-file-drop" onDragOver={event => { event.preventDefault(); event.currentTarget.classList.add('is-dragging') }} onDragLeave={event => event.currentTarget.classList.remove('is-dragging')} onDrop={event => { event.preventDefault(); event.currentTarget.classList.remove('is-dragging'); const file = event.dataTransfer.files?.[0]; if (file && !billingBulkWorking && !billingBulkValidating) void parseBillingBulkFile(file) }}><span className="bulk-file-drop-icon" aria-hidden="true"><BulkCloudUploadIcon /></span><strong>Upload Excel file</strong><small>Choose the completed template (.xlsx)</small><input type="file" accept=".xlsx,.xls" disabled={billingBulkWorking || billingBulkValidating} onChange={event => { void parseBillingBulkFile(event.target.files?.[0]); event.target.value = '' }} /></label><a className="bulk-sample-download" href="#download-billing-template" onClick={event => { event.preventDefault(); void downloadBillingSampleTemplate() }}><BulkDownloadIcon /><span>{downloadingBillingTemplate ? 'Preparing template...' : 'Download sample Excel template'}</span></a></div>}{billingBulkFeedback && <p className="billing-action-feedback" role="alert">{billingBulkFeedback}</p>}{billingBulkGroups.length > 0 && <><div className="bulk-preview-heading demand-bulk-preview-heading"><div className="demand-bulk-preview-summary"><strong>{billingHasResults ? 'Results' : 'Preview'} ({billingBulkGroups.length} billing item{billingBulkGroups.length === 1 ? '' : 's'})</strong><span className="demand-bulk-type-counts">New: {billingBulkGroups.filter(g => g.action !== 'update').length} · Update: {billingBulkGroups.filter(g => g.action === 'update').length} · T&amp;M: {billingBulkGroups.filter(g => g.billingType === 'timeAndMaterials').length} · Fixed: {billingBulkGroups.filter(g => g.billingType === 'fixed').length} · Periodic: {billingBulkGroups.filter(g => g.billingType === 'periodic').length} · Usage: {billingBulkGroups.filter(g => g.billingType === 'usageBased').length}{!billingBulkValidating && !billingHasResults && billingInvalidCount > 0 ? ` · Ready: ${billingValidCount} · Errors: ${billingInvalidCount}` : ''}{billingSkippedSuccess > 0 ? ` · Success skipped: ${billingSkippedSuccess}` : ''}</span></div>{(billingBulkValidating || billingHasResults) && <span>{billingBulkValidating ? 'Validating rows against live SAP project data...' : `${billingBulkGroups.filter(g => g.status === 'Success').length} succeeded · ${billingBulkGroups.filter(g => g.status === 'Failed').length} failed · ${billingBulkGroups.filter(g => g.status === 'Unknown' || g.status === 'Not attempted').length} need verification`}</span>}</div><div className="bulk-preview-table"><table><thead><tr><th>Action</th><th>Excel Item</th><th>SAP Item #</th><th>Contract Type</th><th>Assigned Work Packages</th><th>Planned Revenue</th><th>Amount to Be Billed</th>{billingHasResults ? <><th>Status</th><th>Reason</th></> : <th>Validation</th>}</tr></thead><tbody>{billingBulkGroups.map((group, index) => <tr key={`${group.excelItemNumber}-${index}`}><td>{group.action === 'update' ? `Add to #${group.existingContractId || group.sapItemNumber}` : 'New'}</td><td>{group.excelItemNumber}</td><td>{group.sapItemNumber || '—'}</td><td>{group.contractTypeLabel}</td><td>{group.workPackages.map(wp => wp.id ? formatBillingWorkPackageLabel({ id: wp.id, name: wp.name }) : wp.raw).filter(Boolean).join(', ') || '—'}</td><td>{billingMoney(group.plannedRevenue, projectCurrency)}</td><td>{billingMoney(group.amountToBill, projectCurrency)}</td>{billingHasResults ? <><td className={`bulk-result-status ${(group.status || '').toLowerCase()}`}>{group.status || '—'}</td><td className="bulk-result-reason">{group.reason ? <div className="bulk-validation-list">{group.reason.split('\n').map((line, lineIdx) => <span key={lineIdx}>{line}</span>)}</div> : '—'}</td></> : billingBulkValidating ? <td className="checking">Validating...</td> : <td className={group.error ? 'invalid' : 'valid'}>{group.errors?.length ? <div className="bulk-validation-list">{group.errors.map((err, errIdx) => <span key={errIdx}>{err}</span>)}</div> : group.error || (group.action === 'update' ? `Ready (Add to #${group.existingContractId})` : 'Ready')}</td>}</tr>)}</tbody></table></div>{billingBulkWorking && <div className="bulk-progress" role="status"><div className="bulk-progress-label"><strong>{billingBulkProgressLabel}</strong><span>{billingBulkProgress}%</span></div><div className="bulk-progress-track"><span style={{ width: `${billingBulkProgress}%` }} /></div></div>}</>}<div className="form-actions"><button type="button" className="secondary" onClick={closeBillingBulkUpload} disabled={billingBulkWorking || billingBulkValidating}>Cancel</button>{billingBulkGroups.length > 0 && <><button type="button" className="secondary" onClick={() => downloadBillingBulkResult()} disabled={billingBulkWorking || billingBulkValidating}>Download results</button>{billingShowReupload && <><button type="button" className={billingShowVerifyRetry ? 'secondary' : 'primary'} onClick={event => (event.currentTarget.nextElementSibling as HTMLInputElement | null)?.click()}>Re-upload</button><input type="file" accept=".xlsx,.xls" hidden onChange={event => { void parseBillingBulkFile(event.target.files?.[0]); event.target.value = '' }} /></>}{billingShowVerifyRetry ? <button type="button" className="primary" onClick={() => void verifyAndRetryBillingBulk()} disabled={billingBulkWorking || billingBulkValidating}>Verify &amp; Retry ({billingVerifyRetryCount})</button> : (!billingShowReupload && (!billingHasResults || billingBulkWorking || billingBulkValidating)) && <button type="button" className="primary" onClick={() => void submitBillingBulk()} disabled={billingBulkWorking || billingBulkValidating || !billingStageAllowed || billingValidCount === 0}>{billingPrimaryLabel}</button>}</>}</div></div></div>
    })()}
  </>
}

function ServicePriceListPage({ projectId, projectName, prices, options, loading, error, editing, drafts, onDraftChange, onBack, onRefresh }: { projectId: string; projectName: string; prices: ProjectServicePrice[]; options: Option[]; loading: boolean; error: string; editing: boolean; drafts: Record<string, string>; onDraftChange: (material: string, value: string) => void; onBack: () => void; onRefresh: () => void }) {
  const [showAllStandardPrices, setShowAllStandardPrices] = useState(false)
  const serviceNames = new Map(options.map(option => [option.code.trim().toUpperCase(), option.name]))
  const sortedPrices = [...prices].sort((left, right) => {
    const leftName = serviceNames.get(left.material.trim().toUpperCase()) || left.material
    const rightName = serviceNames.get(right.material.trim().toUpperCase()) || right.material
    return leftName.localeCompare(rightName, undefined, { sensitivity: 'base' })
  })
  const visiblePrices = showAllStandardPrices ? sortedPrices : sortedPrices.filter(price => price.current)
  const formattedDate = (value: string) => {
    if (!value) return '-'
    const [year, month, day] = value.split('-')
    return year && month && day ? `${month}/${day}/${year}` : value
  }
  return <section className={`service-price-list-page${editing ? ' editing' : ''}`}>
    <div className="service-price-list-heading">
      <button type="button" className="service-price-back" onClick={onBack}><span aria-hidden="true">‹</span><span>Billing</span></button>
      <h2>Prices for {projectName || 'Project'} ({projectId})</h2>
    </div>
    <div className="service-price-list-toolbar">
      <strong>Items ({visiblePrices.length})</strong>
      <div className="service-price-list-actions">
        <button type="button" className={!showAllStandardPrices ? 'active' : ''} onClick={() => setShowAllStandardPrices(false)}>Show Only Current Prices</button>
        <button type="button" className={showAllStandardPrices ? 'active' : ''} onClick={() => setShowAllStandardPrices(true)}>Show All Standard Prices</button>
        <button type="button" className="service-price-refresh" onClick={onRefresh} disabled={loading} aria-label="Refresh service prices" title="Refresh service prices"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 5.5A5.5 5.5 0 1 0 13.2 9M13 2.5v3.2H9.8" /></svg></button>
      </div>
    </div>
    {error && <div className="card work-package-load-error" role="alert">{error}</div>}
    {loading ? <div className="card empty sap-tab-loading" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading service prices from SAP...</span></div> : <DataTable headers={['Service', 'Validity Period', 'Standard Price per Hour', 'Project-Specific Price per Hour']}>
      {visiblePrices.length ? visiblePrices.map(price => {
        const serviceName = serviceNames.get(price.material.trim().toUpperCase()) || price.material
        const projectCondition = price.projectPrice
        const projectRate = drafts[price.material] ?? projectCondition?.rate ?? ''
        return <tr key={price.standardConditionRecord} className={editing ? 'service-price-readonly-row' : ''}>
          <td><span className="service-price-name">{serviceName}</span></td>
          <td>{formattedDate(price.validityStartDate)} - {formattedDate(price.validityEndDate)}</td>
          <td className="service-price-money"><span className="service-price-value">{formatServicePrice(price.standardRate, price.standardCurrency)}</span><span className="service-price-currency">{price.standardCurrency}</span></td>
          <td className="service-price-project-cell">{editing ? <><input aria-label={`Project-specific price for ${serviceName}`} type="number" min="0" step="any" value={projectRate} onChange={event => onDraftChange(price.material, event.target.value)} /><span className="service-price-currency">{projectCondition?.currency || price.standardCurrency}</span></> : projectCondition ? <><span className="service-price-value">{formatServicePrice(projectCondition.rate, projectCondition.currency)}</span><span className="service-price-currency">{projectCondition.currency}</span></> : <span className="service-price-empty">-</span>}</td>
        </tr>
      }) : <tr><td colSpan={4} className="sap-empty-row-cell">No service prices were returned for sales organization pricing.</td></tr>}
    </DataTable>}
  </section>
}

function formatServicePrice(value: string | number, currency: string) {
  const amount = Number(value)
  return Number.isFinite(amount) ? moneyFormatter(currency, 2, 2).format(amount) : '-'
}

function BillingItemDetails({ projectId, contract, index, projectCurrency, editing, onInstructionsChange, onDraftDueDatesChange }: { onDraftDueDatesChange?: Dispatch<SetStateAction<DueDateRow[]>>; projectId: string; contract: BillingContract; index: number; projectCurrency: string; editing: boolean; onInstructionsChange: (value: string) => void }) {
  const sections = [
    { id: 'instructions', label: 'Billing Instructions' },
    { id: 'dates', label: 'Billing Due Dates' },
  ] as const
  const [activeTab, setActiveTab] = useState<(typeof sections)[number]['id']>('instructions')
  const navigation = useRef<HTMLElement>(null)
  const instructions = useRef<HTMLElement>(null)
  const dates = useRef<HTMLElement>(null)
  const sectionRefs = { instructions, dates }

  useEffect(() => {
    let previousScrollY = window.scrollY
    let scrollingUp = false
    const updateActiveTab = () => {
      const nav = navigation.current
      const instructionsBounds = instructions.current?.getBoundingClientRect()
      const datesBounds = dates.current?.getBoundingClientRect()
      if (!nav || !instructionsBounds || !datesBounds) return

      const scrollY = window.scrollY
      if (scrollY !== previousScrollY) scrollingUp = scrollY < previousScrollY
      previousScrollY = scrollY
      const navBottom = nav.getBoundingClientRect().bottom
      const reachedDates = scrollingUp ? instructionsBounds.bottom <= navBottom + 8 : datesBounds.top <= navBottom + 48
      setActiveTab(reachedDates ? 'dates' : 'instructions')
    }
    updateActiveTab()
    window.addEventListener('scroll', updateActiveTab, { passive: true })
    window.addEventListener('resize', updateActiveTab)
    const observer = new ResizeObserver(updateActiveTab)
    if (dates.current) observer.observe(dates.current)
    return () => {
      window.removeEventListener('scroll', updateActiveTab)
      window.removeEventListener('resize', updateActiveTab)
      observer.disconnect()
    }
  }, [])

  const goToSection = (id: (typeof sections)[number]['id']) => {
    const section = sectionRefs[id].current
    const nav = navigation.current
    if (!section || !nav) return
    const offset = parseFloat(getComputedStyle(nav).top) + nav.offsetHeight + 8
    window.scrollBy({ top: section.getBoundingClientRect().top - offset })
    setActiveTab(id)
  }

  const currency = contract.currency || projectCurrency
  const amountToBill = Number(contract.amountToBill)
  const scheduledAmount = contract.dueDates.reduce((total, row) => total + (Number(row.amount) || 0), 0)
  const remainingAmount = amountToBill - scheduledAmount
  const remainingAmountFormatter = billingAmountFormatter(currency)
  const zeroAmount = remainingAmountFormatter.format(0)
  const isZeroRemainingAmount = remainingAmountFormatter.format(Math.abs(remainingAmount)) === zeroAmount
  const showRemainingAmount = contract.contractType.trim().toLowerCase() === 'fixed price'
    && contract.amountToBill.trim() !== '' && Number.isFinite(remainingAmount)

  return <section className="billing-item-detail-page">
    <div className="billing-item-detail-summary">
      <div className="billing-item-detail-heading">
        <h2>Billing Item Details (Item {index + 1})</h2>
        {showRemainingAmount && <div className={`billing-item-remaining-amount${isZeroRemainingAmount ? ' is-zero' : ''}`}>
          <strong>{isZeroRemainingAmount ? zeroAmount : remainingAmountFormatter.format(remainingAmount)}</strong>
          <span>{currency} (Remaining Amount)</span>
        </div>}
      </div>
      <p>Contract Type: {contract.contractType || '-'}</p>
      <p>Amount to Be Billed: {billingMoney(contract.amountToBill, contract.currency || projectCurrency)}</p>
      <p>Assigned Work Packages: {billingWorkPackages(contract.workPackages)}</p>
      <p>Profit Center: {contract.profitCenter || '-'}</p>
    </div>
    <nav ref={navigation} className="billing-item-detail-tabs" aria-label="Billing item details">
      {sections.map(({ id, label }) => <button key={id} type="button" className={activeTab === id ? 'active' : ''} aria-current={activeTab === id ? 'location' : undefined} aria-controls={`billing-item-${id}`} onClick={() => goToSection(id)}>{label}</button>)}
    </nav>
    <section ref={instructions} id="billing-item-instructions" className="card billing-item-detail-panel">
      <h3>Billing Instructions</h3>
      <textarea className="billing-instructions-input" aria-label="Billing Instructions" rows={3}
        value={contract.billingInstructions ?? ''} readOnly={!editing || contract.billingInstructions === undefined}
        onChange={event => onInstructionsChange(event.currentTarget.value)} />
      {contract.billingInstructions === undefined && contract.id.startsWith('new-') && <p>Save the billing item to add instructions.</p>}
    </section>
    <section ref={dates} id="billing-item-dates" className="billing-item-detail-last-section" aria-label="Billing Due Dates">
      <BillingContractDueDates projectId={projectId} contract={contract} index={index} projectCurrency={projectCurrency} editing={editing} showDueDateCount onDraftDueDatesChange={onDraftDueDatesChange} />
    </section>
  </section>
}

type BillingDueDateBulkRow = {
  action?: 'create' | 'update'
  excelRow: number
  billingItem: string
  billingItemLabel: string
  salesOrderItem: string
  contractType: string
  billingType: BillingType | ''
  billingDueDate: string
  itemUsageLabel: string
  itemUsageCode: string
  note: string
  amount: string
  currency: string
  serviceStart: string
  serviceEnd: string
  processingStatus?: string
  sapPlanUri?: string
  changeSummary?: string[]
  warningNote?: string
  error: string
  errors?: string[]
  billingPlanItem?: string
  status?: 'Success' | 'Failed' | 'Unknown' | 'Not attempted'
  reason?: string
}

function resolveDueDateItemUsage(raw: string, billingType: BillingType): { code: string; label: string; error?: string } {
  const cleaned = raw.trim()
  const lower = cleaned.toLowerCase()
  if (billingType === 'usageBased') {
    if (!cleaned) {
      return { code: '', label: '' }
    }
    return { code: '', label: cleaned, error: 'Item Usage is not applicable for Usage Based items. Leave it blank.' }
  }
  if (billingType === 'timeAndMaterials') {
    if (!cleaned || lower === 'time and expenses' || lower === 'time & expenses' || lower === 't&m') {
      return { code: '', label: 'Time and Expenses' }
    }
    if (lower === '1' || lower === 'payment on account' || lower === 'on account') {
      return { code: '1', label: 'Payment on Account' }
    }
    if (lower === '4' || lower === 'down payment request' || lower === 'down payment') {
      return { code: '4', label: 'Down Payment Request' }
    }
    return { code: '', label: cleaned, error: 'Invalid Item Usage for T&M. Use Time and Expenses, Payment on Account, or Down Payment Request.' }
  }
  if (billingType === 'periodic') {
    if (!cleaned || lower === 'periodic service' || lower === 'periodic') {
      return { code: '', label: 'Periodic Service' }
    }
    if (lower === '3' || lower === 'usage-based billing' || lower === 'usage based billing') {
      return { code: '3', label: 'Usage-Based Billing' }
    }
    return { code: '', label: cleaned, error: 'Invalid Item Usage for Periodic Service. Use Periodic Service or Usage-Based Billing.' }
  }
  // fixed
  if (!cleaned || lower === 'fixed price' || lower === 'fixed') {
    return { code: '', label: 'Fixed Price' }
  }
  if (lower === '4' || lower === 'down payment request' || lower === 'down payment') {
    return { code: '4', label: 'Down Payment Request' }
  }
  return { code: '', label: cleaned, error: 'Invalid Item Usage for Fixed Price. Use Fixed Price or Down Payment Request.' }
}

function formatIsoAsDdMmYyyy(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso || '—'
}

function BillingDueDates({ projectId, projectName, projectCurrency, projectStartDate, projectEndDate, workPackages, active, editing }: { projectId: string; projectName?: string; projectCurrency: string; projectStartDate?: string; projectEndDate?: string; workPackages?: ProjectWorkspaceResponse['workPackages']; active: boolean; editing: boolean }) {
  const { data, error, loading } = useProjectBilling(projectId, true, active)
  const [workPackageSearch, setWorkPackageSearch] = useState('')
  const [suggestionsOpen, setSuggestionsOpen] = useState(false)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkRows, setBulkRows] = useState<BillingDueDateBulkRow[]>([])
  const dueDatePreservedRows = useRef<BillingDueDateResultExportRow[]>([])
  const dueDateParseSeqRef = useRef(0)
  const [dueDateSkippedSuccess, setDueDateSkippedSuccess] = useState(0)
  const [bulkWorking, setBulkWorking] = useState(false)
  const [bulkValidating, setBulkValidating] = useState(false)
  const [bulkProgress, setBulkProgress] = useState(0)
  const [bulkProgressLabel, setBulkProgressLabel] = useState('Posting billing due dates to SAP')
  const [bulkFeedback, setBulkFeedback] = useState('')
  const [downloadingTemplate, setDownloadingTemplate] = useState(false)
  const suggestionsId = useId()
  if (loading) return <div className="card empty sap-tab-loading" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading billing due dates from SAP...</span></div>
  if (error) return <div className="card work-package-load-error">{error}</div>
  const contracts = data?.contracts || []
  const query = workPackageSearch.trim().toLowerCase()
  const workPackageLabel = ({ name, id }: BillingContract['workPackages'][number]) => name && id ? `${name} (${id})` : name || id
  const labels = [...new Set(contracts.flatMap(contract => contract.workPackages.map(workPackageLabel)))].filter(Boolean)
  const suggestions = labels.filter(label => label.toLowerCase().includes(query))
  const sections = contracts.map(contract => ({
    contract,
    matches: !query || contract.workPackages.some(workPackage => workPackageLabel(workPackage).toLowerCase().includes(query)),
  }))

  const triggerXlsxDownload = (bytes: Uint8Array, filename: string) => {
    const blob = new Blob([bytes as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const downloadTemplate = async () => {
    if (downloadingTemplate) return
    setDownloadingTemplate(true)
    setBulkFeedback('')
    try {
      let liveContracts = contracts
      let liveWorkPackages = workPackages || []
      try {
        const [freshBilling, freshWorkspace] = await Promise.all([
          projectService.getBilling(projectId).catch(() => null),
          projectService.getWorkspace(projectId).catch(() => null),
        ])
        if (freshBilling) {
          liveContracts = freshBilling.contracts || contracts
          window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: freshBilling } }))
        }
        if (freshWorkspace?.workPackages?.length) {
          liveWorkPackages = freshWorkspace.workPackages
        }
      } catch {
        // Fall back to currently loaded contracts and work packages if live refresh fails transiently.
      }
      if (!liveContracts.length) {
        setBulkFeedback('No billing items exist in SAP for this project yet. Create billing items first.')
        return
      }
      const bytes = createBillingDueDateTemplateWorkbook({
        projectId,
        projectName,
        projectCurrency: data?.currency || projectCurrency || 'INR',
        projectStartDate,
        projectEndDate,
        contracts: liveContracts,
        workPackages: liveWorkPackages,
      })
      const safeProject = projectId.replace(/[^A-Za-z0-9_-]/g, '_') || 'Project'
      triggerXlsxDownload(bytes, `${safeProject}_Billing_Due_Dates_Template.xlsx`)
    } catch (reason) {
      setBulkFeedback(reason instanceof Error ? reason.message : 'Unable to generate Billing Due Dates template.')
    } finally {
      setDownloadingTemplate(false)
    }
  }

  const openBulkModal = () => {
    dueDateParseSeqRef.current += 1
    dueDatePreservedRows.current = []
    setDueDateSkippedSuccess(0)
    setBulkFeedback('')
    setBulkRows([])
    setBulkValidating(false)
    setBulkProgress(0)
    setBulkOpen(true)
  }

  const closeBulkModal = () => {
    if (bulkWorking || bulkValidating) return
    dueDateParseSeqRef.current += 1
    dueDatePreservedRows.current = []
    setDueDateSkippedSuccess(0)
    setBulkOpen(false)
    setBulkRows([])
    setBulkValidating(false)
    setBulkFeedback('')
    setBulkProgress(0)
  }

  const downloadBulkResults = (rowsToExport = bulkRows, contractsOverride?: BillingContract[]) => {
    if (!rowsToExport.length && !dueDatePreservedRows.current.length) return
    const activeContracts = contractsOverride || contracts
    const normItemNo = (v: string) => String(v || '').trim().replace(/^0+/, '') || '0'
    const exportRows: BillingDueDateResultExportRow[] = [
      ...dueDatePreservedRows.current,
      ...rowsToExport.map(row => {
        const matchedContract = activeContracts.find(c => normItemNo(c.id) === normItemNo(row.salesOrderItem))
        const matchedDue = matchedContract && row.billingPlanItem
          ? matchedContract.dueDates.find(d => normItemNo(d.billingPlanItem || '') === normItemNo(row.billingPlanItem || ''))
          : undefined
        const resolvedProcessingStatus = matchedDue?.processingStatus
          || (row.status === 'Success' && (!row.processingStatus || row.processingStatus === 'New') ? 'Open' : row.processingStatus)
          || (row.status === 'Success' ? 'Open' : 'New')
        return {
          billingItem: row.billingItem || normalizeBillingItemNumber(row.salesOrderItem),
          billingItemLabel: (matchedContract ? formatBillingItemWorkPackageNames(matchedContract) : '') || row.billingItemLabel,
          contractType: row.contractType,
          billingDueDate: row.billingDueDate,
          itemUsage: row.itemUsageLabel,
          note: row.note,
          amount: row.amount,
          serviceStart: row.serviceStart,
          serviceEnd: row.serviceEnd,
          processingStatus: resolvedProcessingStatus,
          billingPlanItem: row.billingPlanItem || '',
          status: row.status || (row.error ? 'Failed' : 'Pending'),
          reason: row.reason || row.error || '',
        }
      }),
    ]
    const bytes = createBillingDueDateResultWorkbook({
      projectId,
      projectName,
      projectCurrency: data?.currency || projectCurrency || 'INR',
      projectStartDate,
      projectEndDate,
      contracts: contractsOverride || contracts,
      workPackages,
    }, exportRows)
    const failed = countBulkFailed(exportRows.map(row => row.status))
    triggerXlsxDownload(bytes, buildBulkResultFilename(projectName, projectId, failed))
  }

  const parseBulkFile = async (file?: File) => {
    if (!file) return
    const parseSeq = ++dueDateParseSeqRef.current
    const isStale = () => dueDateParseSeqRef.current !== parseSeq
    setBulkFeedback('')
    try {
    const XLSX = await loadXlsx()
      const book = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false, cellNF: true })
      if (isStale()) return
      const sheetName = book.SheetNames.find(name => {
        const lower = name.trim().toLowerCase()
        return lower === 'upload data' || lower === 'uplaod data'
      }) || book.SheetNames[0]
      const sheet = book.Sheets[sheetName]
      if (!sheet) {
        setBulkFeedback('Could not find an Upload Data sheet in this Excel file.')
        return
      }
      const rawMatrix = XLSX.utils.sheet_to_json<Array<string | number | Date>>(sheet, { header: 1, defval: '', raw: true })
      const headers = (rawMatrix[0] || []).map(cell => String(cell ?? '').trim().toLowerCase())

      const colBillingItem = headers.findIndex(h => /^billing\s*item\b/.test(h) || h === 'item' || h === 'no' || h === 'no.')
      const colWorkPackage = headers.findIndex(h => h.includes('work package name') || h === 'wp name' || h.includes('work package id') || h === 'wp id')
      const colItem = colWorkPackage >= 0
        ? colWorkPackage
        : headers.findIndex(h => h.includes('contract line'))
      const colContractType = headers.findIndex(h => h.includes('billing type') || h.includes('contract type'))
      const colDueDate = headers.findIndex(h =>
        (h === 'date' || h === 'date *' || h.includes('billing due date') || h.includes('due date'))
        && !h.includes('service start')
        && !h.includes('service end')
        && !h.includes('end end')
      )
      if (headers.some(h => h.includes('assigned work package') || h.includes('planned revenue'))) {
        setBulkFeedback('This looks like a Billing Items Excel file. Please upload a Billing Due Dates template (with "Billing Item", "Work Package Name", and "Date" columns).')
        return
      }
      if ((colBillingItem < 0 && colItem < 0) || colDueDate < 0) {
        setBulkFeedback('Invalid Excel template. The "Upload Data" sheet must contain "Billing Item", "Work Package Name", "Billing Type", "Date", "Amount", "Service Start Date", and "Service End Date" column headers.')
        return
      }

      // Check Legend sheet project ID banner if present
      const legendName = book.SheetNames.find(name => name.trim().toLowerCase() === 'legend')
      if (legendName) {
        const legendMatrix = XLSX.utils.sheet_to_json<Array<string | number>>(book.Sheets[legendName], { header: 1, defval: '' })
        const bannerText = `${String(legendMatrix?.[0]?.[0] ?? '')} ${String(legendMatrix?.[1]?.[0] ?? '')}`.trim()
        const projMatch = bannerText.match(/Project:\s*([A-Za-z0-9._-]+)/i)
        if (projMatch && projMatch[1].toUpperCase() !== projectId.trim().toUpperCase()) {
          setBulkFeedback(`This Excel template was downloaded for project "${projMatch[1]}", not "${projectId}". Please download and use the template for project ${projectId}.`)
          return
        }
      }

      const colAmount = headers.findIndex(h => h.includes('amount'))
      const colServiceStart = headers.findIndex(h => h.includes('service start'))
      const colServiceEnd = headers.findIndex(h => h.includes('service end') || h.includes('end end date') || (h.includes('end date') && !h.includes('start')))
      const colProcessingStatus = headers.findIndex(h => h.includes('processing status'))
      const colPlanItem = headers.findIndex(h => h.includes('plan item'))
      const colStatus = headers.findIndex(h => h === 'status')
      const colReason = headers.findIndex(h => h === 'reason')

      const findDueByPlanItemFast = (contract: BillingContract | undefined, planItemKey: string) => {
        if (!contract || !planItemKey) return undefined
        const targetRaw = planItemKey.trim()
        const targetNorm = targetRaw.replace(/^0+/, '') || '0'
        return (contract.dueDates || []).find(d => {
          const dKey = String(d.billingPlanItem || '').trim()
          const uriKey = String(d.sapPlanUri || '').match(/BillingPlanItem='([^']+)'/i)?.[1]?.trim() || ''
          return (
            dKey === targetRaw
            || uriKey === targetRaw
            || (dKey && (dKey.replace(/^0+/, '') || '0') === targetNorm)
            || (uriKey && (uriKey.replace(/^0+/, '') || '0') === targetNorm)
          )
        })
      }

      // Phase 1: Render instant preview rows immediately before live SAP fetch & full validation
      const initialPreviewRows: BillingDueDateBulkRow[] = []
      const cachedDuePoolByContract = new Map<string, Array<{
        dateIso: string
        amountNum: number
        serviceStartIso: string
        serviceEndIso: string
      }>>()
      if (colStatus < 0 && colPlanItem < 0) {
        for (const contract of contracts) {
          const items = (contract.dueDates || [])
            .map(d => ({
              dateIso: excelDateValue(d.date) || dateInputValue(d.date),
              amountNum: numeric(String(d.amount || '').replace(/,/g, '')),
              serviceStartIso: excelDateValue(d.serviceStart || '') || dateInputValue(d.serviceStart || ''),
              serviceEndIso: excelDateValue(d.serviceEnd || '') || dateInputValue(d.serviceEnd || ''),
            }))
            .filter(item => Boolean(item.dateIso))
          if (items.length) cachedDuePoolByContract.set(contract.id, items)
        }
      }
      let skippedUntouchedPrepopulated = 0
      for (let i = 1; i < rawMatrix.length; i += 1) {
        const row = rawMatrix[i] || []
        const rawBillingItemCell = colBillingItem >= 0 ? normalizeBillingItemNumber(String(row[colBillingItem] ?? '')) : ''
        const rawItem = colItem >= 0 ? String(row[colItem] ?? '').trim() : ''
        const rawContractTypeCell = colContractType >= 0 ? String(row[colContractType] ?? '').trim() : ''
        const rawDueDate = row[colDueDate]
        const rawAmountCell = colAmount >= 0 ? row[colAmount] : ''
        const rawServiceStart = colServiceStart >= 0 ? row[colServiceStart] : ''
        const rawServiceEnd = colServiceEnd >= 0 ? row[colServiceEnd] : ''
        const rawProcessingStatus = colProcessingStatus >= 0 ? String(row[colProcessingStatus] ?? '').trim() : ''
        const rawPlanItem = colPlanItem >= 0 ? String(row[colPlanItem] ?? '').trim() : ''
        const rowStatus = colStatus >= 0 ? String(row[colStatus] ?? '').trim() : ''
        const hasEditableInput = [rawDueDate, rawAmountCell, rawServiceStart, rawServiceEnd]
          .some(val => String(val ?? '').trim() !== '')
        if (!rawBillingItemCell && !rawItem && !hasEditableInput && !rawPlanItem) continue
        if ((rawBillingItemCell || rawItem) && !hasEditableInput && !rowStatus && !rawPlanItem) {
          skippedUntouchedPrepopulated += 1
          continue
        }
        if (colStatus >= 0 && rowStatus.toLowerCase() === 'success') continue
        const previewDateIso = excelDateValue(rawDueDate ?? '') || String(rawDueDate ?? '').trim()
        const previewAmtText = String(rawAmountCell ?? '').replace(/,/g, '').trim()
        const previewStartIso = excelDateValue(rawServiceStart ?? '') || String(rawServiceStart ?? '').trim()
        const previewEndIso = excelDateValue(rawServiceEnd ?? '') || String(rawServiceEnd ?? '').trim()
        const cachedContract = contracts.find(c =>
          (rawBillingItemCell && normalizeBillingItemNumber(c.id).toLowerCase() === rawBillingItemCell.toLowerCase())
          || (rawItem && (
            formatBillingItemOptionLabel(c).trim().toLowerCase() === rawItem.toLowerCase()
            || formatBillingItemWorkPackageIds(c).trim().toLowerCase() === rawItem.toLowerCase()
            || (c.workPackages || []).some(w =>
              w.id.trim().toLowerCase() === rawItem.toLowerCase()
              || (w.name || '').trim().toLowerCase() === rawItem.toLowerCase(),
            )
          )),
        )
        if (colStatus < 0 && rawPlanItem) {
          const cachedDue = findDueByPlanItemFast(cachedContract, rawPlanItem)
          if (cachedDue) {
            const cachedDateIso = excelDateValue(cachedDue.date) || dateInputValue(cachedDue.date)
            const cachedAmt = numeric(String(cachedDue.amount || '').replace(/,/g, ''))
            const cachedStartIso = excelDateValue(cachedDue.serviceStart || '') || dateInputValue(cachedDue.serviceStart || '')
            const cachedEndIso = excelDateValue(cachedDue.serviceEnd || '') || dateInputValue(cachedDue.serviceEnd || '')
            const previewAmtNum = previewAmtText ? Number(previewAmtText) : 0
            const bType = billingTypeFor(cachedContract?.contractType || '')
            const sameDate = previewDateIso === cachedDateIso
            const sameAmt = (bType === 'fixed' || bType === 'periodic')
              ? (Number.isFinite(previewAmtNum) && Math.abs(previewAmtNum - cachedAmt) <= 0.01)
              : !previewAmtText
            const sameSvc = bType === 'periodic'
              ? (previewStartIso === cachedStartIso && previewEndIso === cachedEndIso)
              : (!previewStartIso && !previewEndIso)
            if (sameDate && sameAmt && sameSvc) continue
          }
        } else if (colStatus < 0 && !rawPlanItem && cachedContract && previewDateIso) {
          const pool = cachedDuePoolByContract.get(cachedContract.id)
          if (pool?.length) {
            const bType = billingTypeFor(cachedContract.contractType || '')
            const previewAmtNum = previewAmtText ? Number(previewAmtText) : 0
            const matchIdx = pool.findIndex(item => {
              if (item.dateIso !== previewDateIso) return false
              if (bType === 'fixed' || bType === 'periodic') {
                if (!Number.isFinite(previewAmtNum) || Math.abs(previewAmtNum - item.amountNum) > 0.05) return false
              } else if (previewAmtText) {
                return false
              }
              if (bType === 'periodic') {
                if (previewStartIso !== item.serviceStartIso || previewEndIso !== item.serviceEndIso) return false
              } else if (previewStartIso || previewEndIso) {
                return false
              }
              return true
            })
            if (matchIdx >= 0) {
              pool.splice(matchIdx, 1)
              continue
            }
          }
        }
        initialPreviewRows.push({
          action: rawPlanItem ? 'update' : 'create',
          excelRow: i + 1,
          billingItem: rawBillingItemCell || (cachedContract ? normalizeBillingItemNumber(cachedContract.id) : ''),
          billingItemLabel: rawItem || (cachedContract ? formatBillingItemWorkPackageNames(cachedContract) : ''),
          salesOrderItem: '',
          contractType: rawContractTypeCell ? normalizeDueDateBillingTypeLabel(rawContractTypeCell) : '—',
          billingType: parseBillingContractTypeInput(rawContractTypeCell)?.billingType || '',
          billingDueDate: previewDateIso,
          itemUsageLabel: '',
          itemUsageCode: '',
          note: '',
          amount: previewAmtText,
          currency: data?.currency || projectCurrency || 'INR',
          serviceStart: previewStartIso,
          serviceEnd: previewEndIso,
          processingStatus: rawProcessingStatus || 'New',
          billingPlanItem: rawPlanItem,
          error: '',
        })
      }

      if (initialPreviewRows.length) {
        setBulkRows(initialPreviewRows)
        setBulkValidating(true)
        await new Promise(resolve => window.setTimeout(resolve, 40))
        if (isStale()) return
      }

      let liveContracts = contracts
      let liveWorkPackages = workPackages || []
      let liveRefreshFailed = false
      try {
        const [freshBilling, freshWorkspace] = await Promise.all([
          projectService.getBilling(projectId).catch(() => null),
          projectService.getWorkspace(projectId).catch(() => null),
        ])
        if (isStale()) return
        if (freshBilling) {
          liveContracts = freshBilling.contracts || contracts
          window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: freshBilling } }))
        } else {
          liveRefreshFailed = true
        }
        if (freshWorkspace?.workPackages?.length) {
          liveWorkPackages = freshWorkspace.workPackages
        }
      } catch {
        if (isStale()) return
        liveRefreshFailed = true
        // Continue with currently loaded contracts.
      }
      if (!liveContracts.length) {
        setBulkRows([])
        setBulkFeedback('No billing items were found in SAP for this project. Create billing items first.')
        return
      }

      const byLabel = new Map<string, BillingContract>()
      const byId = new Map<string, BillingContract>()
      const byWorkPackageId = new Map<string, BillingContract>()
      const byWorkPackageName = new Map<string, BillingContract>()
      const canonicalWpNamesByContract = new Map<string, string>()
      const canonicalWpIdsByContract = new Map<string, string>()
      liveContracts.forEach(contract => {
        const allWpIds = formatBillingItemWorkPackageIds(contract)
        const allWpNames = formatBillingItemWorkPackageNames(contract)
        byLabel.set(allWpIds.trim().toLowerCase(), contract)
        byLabel.set(allWpNames.trim().toLowerCase(), contract)
        const normId = normalizeBillingItemNumber(contract.id)
        byId.set(String(contract.id || '').trim().toLowerCase(), contract)
        if (normId) byId.set(normId.toLowerCase(), contract)
        canonicalWpIdsByContract.set(String(contract.id || '').trim(), allWpIds)
        canonicalWpNamesByContract.set(String(contract.id || '').trim(), allWpNames)
        for (const wp of contract.workPackages || []) {
          const wpId = String(wp.id || '').trim()
          const wpName = String(wp.name || '').trim()
          if (wpName) byWorkPackageName.set(wpName.toLowerCase(), contract)
          if (wpId) {
            byWorkPackageId.set(wpId.toLowerCase(), contract)
            if (wpName) {
              byWorkPackageId.set(`${wpId} - ${wpName}`.toLowerCase(), contract)
              byWorkPackageId.set(`${wpName} (${wpId})`.toLowerCase(), contract)
            }
          }
        }
      })

      const unassignedProjectWpIds = new Set<string>()
      for (const wp of liveWorkPackages) {
        const wpId = String(wp.id || '').trim()
        if (wpId && !byWorkPackageId.has(wpId.toLowerCase())) {
          unassignedProjectWpIds.add(wpId.toLowerCase())
        }
      }

      const parseStrictCalendarCell = (cellVal: string | number | Date | undefined, rowNumber1Based?: number, colIdx?: number): { iso: string; plainNumber?: boolean } => {
        if (typeof cellVal === 'number') {
          if (cellVal <= 0 || cellVal < 36526 || cellVal > 109574) {
            return { iso: '', plainNumber: true }
          }
          if (rowNumber1Based != null && colIdx != null && colIdx >= 0) {
            const cellAddr = XLSX.utils.encode_cell({ r: rowNumber1Based - 1, c: colIdx })
            const cellObj = sheet[cellAddr] as CellObject | undefined
            if (cellObj?.w && /^\d+(?:\.\d+)?$/.test(cellObj.w.trim())) {
              return { iso: '', plainNumber: true }
            }
          }
          return { iso: excelDateValue(cellVal) }
        }
        const text = String(cellVal ?? '').trim()
        if (/^\d+(?:\.\d+)?$/.test(text)) {
          return { iso: '', plainNumber: true }
        }
        return { iso: excelDateValue(cellVal ?? '') }
      }

      const resolveStrictContract = (rawBillingItemText: string, rawWpText: string): { contract?: BillingContract; billingItemNo: string; displayWpId: string; mismatchError?: string } => {
        const itemTrimmed = normalizeBillingItemNumber(rawBillingItemText)
        const wpTrimmed = rawWpText.trim()
        const wpBaseTrimmed = wpTrimmed.replace(/\s*\(Item\s+([^)]+)\)\s*$/i, '').trim()
        const wpItemSuffixMatch = wpTrimmed.match(/\s*\(Item\s+([^)]+)\)\s*$/i)
        const wpSuffixItemNo = wpItemSuffixMatch ? normalizeBillingItemNumber(wpItemSuffixMatch[1]) : ''

        // Preferred mode: Column A = Billing Item (auto-filled from Col B dropdown or typed in legacy template)
        if (colBillingItem >= 0 && itemTrimmed) {
          const directByItem = byId.get(itemTrimmed.toLowerCase())
          if (!directByItem) {
            return {
              billingItemNo: itemTrimmed,
              displayWpId: wpTrimmed,
              mismatchError: `Billing Item "${itemTrimmed}" was not found in SAP for project ${projectId}. Select a valid Work Package from the dropdown.`,
            }
          }
          const contractKey = String(directByItem.id || '').trim()
          const allAssignedWpNames = canonicalWpNamesByContract.get(contractKey) || formatBillingItemWorkPackageNames(directByItem)
          const allAssignedWpIds = canonicalWpIdsByContract.get(contractKey) || formatBillingItemWorkPackageIds(directByItem)
          const canonicalItemNo = normalizeBillingItemNumber(directByItem.id)
          if (wpTrimmed) {
            const normAllNames = allAssignedWpNames.toLowerCase().replace(/\s+/g, '')
            const normAllIds = allAssignedWpIds.toLowerCase().replace(/\s+/g, '')
            const normCell = wpBaseTrimmed.toLowerCase().replace(/\s+/g, '')
            const matchesSingleWp = (directByItem.workPackages || []).some(w =>
              w.id.trim().toLowerCase() === wpBaseTrimmed.toLowerCase()
              || (w.name || '').trim().toLowerCase() === wpBaseTrimmed.toLowerCase(),
            )
            const matchesSuffix = !wpSuffixItemNo || wpSuffixItemNo.toLowerCase() === canonicalItemNo.toLowerCase()
            const matchesAllWps = (normAllNames === normCell || normAllIds === normCell) && matchesSuffix
            if (!matchesAllWps && !matchesSingleWp && normCell !== canonicalItemNo.toLowerCase()) {
              return {
                billingItemNo: canonicalItemNo,
                displayWpId: wpTrimmed,
                mismatchError: `Work Package Names "${wpTrimmed}" do not match Billing Item ${canonicalItemNo} assigned packages (${allAssignedWpNames}).`,
              }
            }
          }
          return {
            contract: directByItem,
            billingItemNo: canonicalItemNo,
            displayWpId: allAssignedWpNames,
          }
        }

        // Fallback when Col A is blank (e.g., Col B Work Package Name dropdown selected without cached formula recalculation) or legacy template
        if (!wpTrimmed) return { billingItemNo: '', displayWpId: '' }
        if (wpSuffixItemNo) {
          const directBySuffix = byId.get(wpSuffixItemNo.toLowerCase())
          if (directBySuffix) {
            return {
              contract: directBySuffix,
              billingItemNo: normalizeBillingItemNumber(directBySuffix.id),
              displayWpId: canonicalWpNamesByContract.get(String(directBySuffix.id || '').trim()) || wpBaseTrimmed,
            }
          }
        }
        const lower = wpBaseTrimmed.toLowerCase()

        const directWpMatch = byWorkPackageId.get(lower) || byWorkPackageName.get(lower)
        if (directWpMatch) {
          return {
            contract: directWpMatch,
            billingItemNo: normalizeBillingItemNumber(directWpMatch.id),
            displayWpId: canonicalWpNamesByContract.get(String(directWpMatch.id || '').trim()) || wpTrimmed,
          }
        }

        const wpPrefix = wpTrimmed.split(/\s*-\s*/)[0]?.trim() || ''
        if (wpPrefix && byWorkPackageId.has(wpPrefix.toLowerCase())) {
          const candidateContract = byWorkPackageId.get(wpPrefix.toLowerCase())!
          const actualWp = (candidateContract.workPackages || []).find(w => w.id.trim().toLowerCase() === wpPrefix.toLowerCase())
          if (actualWp && wpTrimmed.includes('-')) {
            return {
              billingItemNo: normalizeBillingItemNumber(candidateContract.id),
              displayWpId: wpPrefix,
              mismatchError: `Work Package label "${wpTrimmed}" does not match SAP Work Package "${actualWp.id} - ${actualWp.name}". Use exact Work Package Name "${actualWp.name}".`,
            }
          }
          return {
            contract: candidateContract,
            billingItemNo: normalizeBillingItemNumber(candidateContract.id),
            displayWpId: canonicalWpNamesByContract.get(String(candidateContract.id || '').trim()) || actualWp?.name || actualWp?.id || wpPrefix,
          }
        }

        if (unassignedProjectWpIds.has(lower) || (wpPrefix && unassignedProjectWpIds.has(wpPrefix.toLowerCase()))) {
          return {
            billingItemNo: '',
            displayWpId: wpPrefix || wpTrimmed,
            mismatchError: `Work Package "${wpPrefix || wpTrimmed}" exists in project ${projectId}, but is not assigned to any Billing Item in SAP yet. Create a Billing Item for this Work Package first.`,
          }
        }

        const exactByLabel = byLabel.get(lower)
        if (exactByLabel) {
          return {
            contract: exactByLabel,
            billingItemNo: normalizeBillingItemNumber(exactByLabel.id),
            displayWpId: canonicalWpNamesByContract.get(String(exactByLabel.id || '').trim()) || wpTrimmed,
          }
        }
        if (/^\d+$/.test(wpTrimmed)) {
          const direct = byId.get(lower)
          if (direct) {
            return {
              contract: direct,
              billingItemNo: normalizeBillingItemNumber(direct.id),
              displayWpId: canonicalWpNamesByContract.get(String(direct.id || '').trim()) || wpTrimmed,
            }
          }
        }
        return {
          billingItemNo: '',
          displayWpId: wpTrimmed,
          mismatchError: `Work Package "${wpTrimmed}" was not found in SAP for project ${projectId}. Select a valid Billing Item / Work Package from the "Project Work Packages" sheet.`,
        }
      }

      const preserved: BillingDueDateResultExportRow[] = []
      const parsed: BillingDueDateBulkRow[] = []
      const seenExcelRowSignatures = new Map<string, number>()
      const seenExcelDateKeys = new Map<string, string>()
      let skippedExistingDueDates = 0
      const updatedExistingPlanByContract = new Map<string, Set<BillingContract['dueDates'][number]>>()
      type LiveDuePoolEntry = {
        due: BillingContract['dueDates'][number]
        dateIso: string
        amountNum: number
        serviceStartIso: string
        serviceEndIso: string
        processingStatus: string
        isLocked: boolean
        used: boolean
      }
      const existingDuePoolByContract = new Map<string, LiveDuePoolEntry[]>()
      const movedOutSapDueSetByContract = new Map<string, Set<BillingContract['dueDates'][number]>>()
      const untouchedTemplateRows = new Set<number>()
      if (colStatus >= 0) {
        // Pre-pass for Result sheet re-uploads: track Open SAP rows whose Billing Date is being changed
        // so another row in the same upload can reuse the vacated date without a false SAP duplicate error.
        for (let i = 1; i < rawMatrix.length; i += 1) {
          const row = rawMatrix[i] || []
          const rawPlanItem = colPlanItem >= 0 ? String(row[colPlanItem] ?? '').trim() : ''
          if (!rawPlanItem) continue
          const rowStatusLower = colStatus >= 0 ? String(row[colStatus] ?? '').trim().toLowerCase() : ''
          if (rowStatusLower === 'success') continue
          const rawBillingItemCell = colBillingItem >= 0 ? String(row[colBillingItem] ?? '').trim() : ''
          const rawItem = colItem >= 0 ? String(row[colItem] ?? '').trim() : ''
          const matchedContract = resolveStrictContract(rawBillingItemCell, rawItem).contract
          const matchedExistingDue = findDueByPlanItemFast(matchedContract, rawPlanItem)
          if (!matchedContract || !matchedExistingDue) continue
          const liveProcStatus = normalizeBillingDueDateProcessingStatus(matchedExistingDue.processingStatus) || 'Open'
          if (isProcessedBillingDueDateStatus(liveProcStatus)) continue
          const newDueIso = parseStrictCalendarCell(row[colDueDate], i + 1, colDueDate).iso
          const sapDateIso = excelDateValue(matchedExistingDue.date) || dateInputValue(matchedExistingDue.date)
          if (newDueIso && sapDateIso && newDueIso !== sapDateIso) {
            const set = movedOutSapDueSetByContract.get(matchedContract.id) || new Set<BillingContract['dueDates'][number]>()
            set.add(matchedExistingDue)
            movedOutSapDueSetByContract.set(matchedContract.id, set)
          }
        }
      }
      if (colStatus < 0) {
        for (const contract of liveContracts) {
          const items = (contract.dueDates || [])
            .map(d => {
              const processingStatus = normalizeBillingDueDateProcessingStatus(d.processingStatus) || 'Open'
              return {
                due: d,
                dateIso: excelDateValue(d.date) || dateInputValue(d.date),
                amountNum: numeric(String(d.amount || '').replace(/,/g, '')),
                serviceStartIso: excelDateValue(d.serviceStart || '') || dateInputValue(d.serviceStart || ''),
                serviceEndIso: excelDateValue(d.serviceEnd || '') || dateInputValue(d.serviceEnd || ''),
                processingStatus,
                isLocked: isProcessedBillingDueDateStatus(processingStatus),
                used: false,
              }
            })
            .filter(item => Boolean(item.dateIso))
          if (items.length) existingDuePoolByContract.set(contract.id, items)
        }

        // Pre-pass: claim all untouched exact-matching SAP rows first so modified Open rows match only remaining rows
        for (let i = 1; i < rawMatrix.length; i += 1) {
          const row = rawMatrix[i] || []
          const rawBillingItemCell = colBillingItem >= 0 ? String(row[colBillingItem] ?? '').trim() : ''
          const rawItem = colItem >= 0 ? String(row[colItem] ?? '').trim() : ''
          const rawPlanItem = colPlanItem >= 0 ? String(row[colPlanItem] ?? '').trim() : ''
          if (rawPlanItem) continue
          const rawDueDate = row[colDueDate]
          const rawAmountCell = colAmount >= 0 ? row[colAmount] : ''
          const rawServiceStart = colServiceStart >= 0 ? row[colServiceStart] : ''
          const rawServiceEnd = colServiceEnd >= 0 ? row[colServiceEnd] : ''
          const dueDateIso = parseStrictCalendarCell(rawDueDate, i + 1, colDueDate).iso
          if (!dueDateIso) continue
          const strictMatch = resolveStrictContract(rawBillingItemCell, rawItem)
          const matchedContract = strictMatch.contract
          const billingType: BillingType | '' = matchedContract ? billingTypeFor(matchedContract.contractType) : ''
          if (!matchedContract || !billingType) continue
          const pool = existingDuePoolByContract.get(matchedContract.id)
          if (!pool?.length) continue
          const rawAmountText = String(rawAmountCell ?? '').replace(/,/g, '').trim()
          const parsedAmountNumber = rawAmountText ? Number(rawAmountText) : NaN
          const rawServiceStartText = String(rawServiceStart ?? '').trim()
          const rawServiceEndText = String(rawServiceEnd ?? '').trim()
          const serviceStartIso = parseStrictCalendarCell(rawServiceStart, i + 1, colServiceStart).iso
          const serviceEndIso = parseStrictCalendarCell(rawServiceEnd, i + 1, colServiceEnd).iso
          const matchIdx = pool.findIndex(item => {
            if (item.used || item.dateIso !== dueDateIso) return false
            if (billingType === 'fixed' || billingType === 'periodic') {
              const rowAmt = Number.isFinite(parsedAmountNumber) ? parsedAmountNumber : 0
              if (Math.abs(rowAmt - item.amountNum) > 0.05) return false
            } else if (rawAmountText) {
              return false
            }
            if (billingType === 'periodic') {
              if (serviceStartIso !== item.serviceStartIso || serviceEndIso !== item.serviceEndIso) return false
            } else if (rawServiceStartText || rawServiceEndText) {
              return false
            }
            return true
          })
          if (matchIdx >= 0) {
            pool[matchIdx].used = true
            untouchedTemplateRows.add(i)
            seenExcelDateKeys.set(`${matchedContract.id}|${dueDateIso}`, `Existing row ${i + 1}`)
          }
        }
      }

      for (let i = 1; i < rawMatrix.length; i += 1) {
        if (untouchedTemplateRows.has(i)) {
          skippedExistingDueDates += 1
          continue
        }
        const row = rawMatrix[i] || []
        const rawBillingItemCell = colBillingItem >= 0 ? String(row[colBillingItem] ?? '').trim() : ''
        const rawItem = colItem >= 0 ? String(row[colItem] ?? '').trim() : ''
        const rawContractTypeCell = colContractType >= 0 ? String(row[colContractType] ?? '').trim() : ''
        const rawDueDate = row[colDueDate]
        const rawAmountCell = colAmount >= 0 ? row[colAmount] : ''
        const rawServiceStart = colServiceStart >= 0 ? row[colServiceStart] : ''
        const rawServiceEnd = colServiceEnd >= 0 ? row[colServiceEnd] : ''
        const rawProcessingStatus = colProcessingStatus >= 0 ? String(row[colProcessingStatus] ?? '').trim() : ''
        const rawPlanItem = colPlanItem >= 0 ? String(row[colPlanItem] ?? '').trim() : ''

        const rowStatus = colStatus >= 0 ? String(row[colStatus] ?? '').trim() : ''
        const hasEditableInput = [rawDueDate, rawAmountCell, rawServiceStart, rawServiceEnd]
          .some(val => String(val ?? '').trim() !== '')
        if (!rawBillingItemCell && !rawItem && !hasEditableInput && !rawPlanItem) continue
        // Skip untouched pre-populated starter rows where Date, Amount, Service Start Date, and Service End Date are blank
        if ((rawBillingItemCell || rawItem) && !hasEditableInput && !rowStatus && !rawPlanItem) continue

        const statusLower = rowStatus.toLowerCase()
        const strictMatch = resolveStrictContract(rawBillingItemCell, rawItem)
        const matchedContract = strictMatch.contract
        const dueDateParsed = parseStrictCalendarCell(rawDueDate, i + 1, colDueDate)
        const dueDateIso = dueDateParsed.iso
        const matchedExistingDue = findDueByPlanItemFast(matchedContract, rawPlanItem)

        let editedSuccessRow = false
        if (colStatus >= 0 && statusLower === 'success') {
          let verifiedInSap = false
          if (matchedExistingDue) {
            const sapDateIso = excelDateValue(matchedExistingDue.date) || dateInputValue(matchedExistingDue.date)
            const bTypeForSuccess: BillingType | '' = matchedContract ? billingTypeFor(matchedContract.contractType) : ''
            const sapAmtNum = numeric(String(matchedExistingDue.amount || '').replace(/,/g, ''))
            const rowAmtText = String(rawAmountCell ?? '').replace(/,/g, '').trim()
            const rowAmtNum = rowAmtText ? Number(rowAmtText) : 0
            const sapStartIso = excelDateValue(matchedExistingDue.serviceStart || '') || dateInputValue(matchedExistingDue.serviceStart || '')
            const sapEndIso = excelDateValue(matchedExistingDue.serviceEnd || '') || dateInputValue(matchedExistingDue.serviceEnd || '')
            const rowStartIso = parseStrictCalendarCell(rawServiceStart, i + 1, colServiceStart).iso
            const rowEndIso = parseStrictCalendarCell(rawServiceEnd, i + 1, colServiceEnd).iso
            const sameDate = Boolean(dueDateIso && dueDateIso === sapDateIso)
            const sameAmt = (bTypeForSuccess === 'fixed' || bTypeForSuccess === 'periodic')
              ? (Number.isFinite(rowAmtNum) && Math.abs(rowAmtNum - sapAmtNum) <= 0.01)
              : true
            const samePeriod = bTypeForSuccess === 'periodic'
              ? (rowStartIso === sapStartIso && rowEndIso === sapEndIso)
              : true
            if (sameDate && sameAmt && samePeriod) {
              verifiedInSap = true
            } else {
              editedSuccessRow = true
            }
          } else if (matchedContract && (matchedContract.dueDates || []).some(d => {
            const sapDateIso = excelDateValue(d.date) || dateInputValue(d.date)
            return Boolean(dueDateIso && sapDateIso === dueDateIso)
          })) {
            verifiedInSap = true
          }
          if (verifiedInSap) {
            if (matchedContract && dueDateIso) {
              seenExcelDateKeys.set(`${matchedContract.id}|${dueDateIso}`, `Row ${i + 1} (Success)`)
            }
            preserved.push({
              billingItem: strictMatch.billingItemNo || normalizeBillingItemNumber(rawBillingItemCell),
              billingItemLabel: strictMatch.displayWpId || rawItem,
              contractType: normalizeDueDateBillingTypeLabel(matchedContract?.contractType || rawContractTypeCell || ''),
              billingDueDate: dueDateIso || String(rawDueDate ?? '').trim(),
              amount: String(rawAmountCell ?? '').replace(/,/g, '').trim(),
              serviceStart: parseStrictCalendarCell(rawServiceStart, i + 1, colServiceStart).iso || String(rawServiceStart ?? '').trim(),
              serviceEnd: parseStrictCalendarCell(rawServiceEnd, i + 1, colServiceEnd).iso || String(rawServiceEnd ?? '').trim(),
              processingStatus: normalizeBillingDueDateProcessingStatus(matchedExistingDue?.processingStatus || rawProcessingStatus) || 'Open',
              billingPlanItem: matchedExistingDue?.billingPlanItem || rawPlanItem,
              status: 'Success',
              reason: colReason >= 0 ? String(row[colReason] ?? '').trim() : '',
            })
            continue
          }
        }

        const billingType: BillingType | '' = matchedContract ? billingTypeFor(matchedContract.contractType) : ''
        const canonicalBillingTypeLabel = matchedContract
          ? normalizeDueDateBillingTypeLabel(matchedContract.contractType)
          : (rawContractTypeCell ? normalizeDueDateBillingTypeLabel(rawContractTypeCell) : '—')
        const serviceStartParsed = parseStrictCalendarCell(rawServiceStart, i + 1, colServiceStart)
        const serviceEndParsed = parseStrictCalendarCell(rawServiceEnd, i + 1, colServiceEnd)
        const serviceStartIso = serviceStartParsed.iso
        const serviceEndIso = serviceEndParsed.iso

        const rawAmountText = String(rawAmountCell ?? '').replace(/,/g, '').trim()
        const parsedAmountNumber = rawAmountText ? Number(rawAmountText) : NaN
        const normalizedAmount = rawAmountText && Number.isFinite(parsedAmountNumber) && parsedAmountNumber > 0
          ? String(Number(parsedAmountNumber.toFixed(2)))
          : rawAmountText

        const errors: string[] = []
        const rawDueDateText = String(rawDueDate ?? '').trim()
        const rawServiceStartText = String(rawServiceStart ?? '').trim()
        const rawServiceEndText = String(rawServiceEnd ?? '').trim()

        let resolvedExistingDue: BillingContract['dueDates'][number] | undefined = matchedExistingDue
        let rowAction: 'create' | 'update' = rawPlanItem ? 'update' : 'create'
        let resolvedBillingPlanItem = matchedExistingDue?.billingPlanItem || rawPlanItem
        let resolvedSapPlanUri = matchedExistingDue?.sapPlanUri || ''
        let effectiveProcessingStatus = rawProcessingStatus || 'New'
        const changeSummary: string[] = []

        if (rawPlanItem && matchedContract) {
          if (matchedExistingDue) {
            const liveProcStatus = normalizeBillingDueDateProcessingStatus(matchedExistingDue.processingStatus || rawProcessingStatus) || 'Open'
            effectiveProcessingStatus = liveProcStatus
            const sapDateIso = excelDateValue(matchedExistingDue.date) || dateInputValue(matchedExistingDue.date)
            const sapAmountNum = numeric(String(matchedExistingDue.amount || '').replace(/,/g, ''))
            const sapStartIso = excelDateValue(matchedExistingDue.serviceStart || '') || dateInputValue(matchedExistingDue.serviceStart || '')
            const sapEndIso = excelDateValue(matchedExistingDue.serviceEnd || '') || dateInputValue(matchedExistingDue.serviceEnd || '')

            const dateChanged = !dueDateIso || dueDateIso !== sapDateIso
            const amountChanged = (billingType === 'fixed' || billingType === 'periodic')
              ? (!Number.isFinite(parsedAmountNumber) || Math.abs(parsedAmountNumber - sapAmountNum) > 0.01)
              : Boolean(rawAmountText)
            const startChanged = billingType === 'periodic' ? (serviceStartIso !== sapStartIso) : Boolean(rawServiceStartText)
            const endChanged = billingType === 'periodic' ? (serviceEndIso !== sapEndIso) : Boolean(rawServiceEndText)

            if (dateChanged) changeSummary.push('Date')
            if (amountChanged) changeSummary.push('Amount')
            if (startChanged) changeSummary.push('Service Start')
            if (endChanged) changeSummary.push('Service End')

            const isModified = dateChanged || amountChanged || startChanged || endChanged
            if (isProcessedBillingDueDateStatus(liveProcStatus)) {
              if (!isModified) {
                skippedExistingDueDates += 1
                continue
              }
              errors.push(`Locked in SAP (${liveProcStatus})`)
            } else if (!isModified && (colStatus < 0 || !rowStatus)) {
              skippedExistingDueDates += 1
              continue
            } else {
              rowAction = 'update'
            }
          } else if (!(colStatus >= 0 && statusLower === 'unknown')) {
            errors.push('Due date not found in SAP')
          }
        }

        // Handle existing SAP rows in A–H Template (no Billing Plan Item key column):
        // - Locked rows (Billing requested / Invoiced / Complete): reject edits
        // - Open rows: match unambiguously against remaining live Open due dates and route as PATCH update
        const rawProcLower = rawProcessingStatus.trim().toLowerCase()
        if (colStatus < 0 && !rawPlanItem && rawProcLower && rawProcLower !== 'new') {
          if (isProcessedBillingDueDateStatus(rawProcessingStatus)) {
            errors.push(`Existing SAP row (${rawProcessingStatus}) is read-only. Leave it unchanged or re-download the template.`)
          } else if ((rawProcLower === 'open' || rawProcLower === 'a') && matchedContract && billingType) {
            const openPool = (existingDuePoolByContract.get(matchedContract.id) || []).filter(entry => !entry.used && !entry.isLocked)
            const byDate = dueDateIso ? openPool.filter(entry => entry.dateIso === dueDateIso) : []
            const byAmountAndPeriod = (billingType === 'fixed' || billingType === 'periodic')
              ? openPool.filter(entry => {
                  if (!Number.isFinite(parsedAmountNumber) || Math.abs(parsedAmountNumber - entry.amountNum) > 0.01) return false
                  if (billingType === 'periodic') {
                    return serviceStartIso === entry.serviceStartIso && serviceEndIso === entry.serviceEndIso
                  }
                  return true
                })
              : []
            const matchedEntry = byDate.length === 1
              ? byDate[0]
              : byAmountAndPeriod.length === 1
                ? byAmountAndPeriod[0]
                : openPool.length === 1
                  ? openPool[0]
                  : undefined
            if (matchedEntry) {
              matchedEntry.used = true
              resolvedExistingDue = matchedEntry.due
              const uriKey = String(matchedEntry.due.sapPlanUri || '').match(/BillingPlanItem='([^']+)'/i)?.[1] || ''
              resolvedBillingPlanItem = String(matchedEntry.due.billingPlanItem || uriKey).trim()
              resolvedSapPlanUri = matchedEntry.due.sapPlanUri || ''
              effectiveProcessingStatus = matchedEntry.processingStatus
              rowAction = 'update'
              const dateChanged = !dueDateIso || dueDateIso !== matchedEntry.dateIso
              const amountChanged = (billingType === 'fixed' || billingType === 'periodic')
                ? (!Number.isFinite(parsedAmountNumber) || Math.abs(parsedAmountNumber - matchedEntry.amountNum) > 0.01)
                : Boolean(rawAmountText)
              const startChanged = billingType === 'periodic' ? (serviceStartIso !== matchedEntry.serviceStartIso) : Boolean(rawServiceStartText)
              const endChanged = billingType === 'periodic' ? (serviceEndIso !== matchedEntry.serviceEndIso) : Boolean(rawServiceEndText)
              if (dateChanged) changeSummary.push('Date')
              if (amountChanged) changeSummary.push('Amount')
              if (startChanged) changeSummary.push('Service Start')
              if (endChanged) changeSummary.push('Service End')
              if (!resolvedBillingPlanItem && !resolvedSapPlanUri) {
                errors.push('Billing plan item key missing in SAP; edit this row directly in the portal.')
              }
            } else if (openPool.length > 1) {
              errors.push(`Cannot uniquely match this modified Open due date (multiple Open rows on Billing Item #${matchedContract.id}). Edit it directly in the portal.`)
            } else {
              errors.push('Open due date not found in SAP (re-download template or edit in the portal).')
            }
          } else {
            errors.push(`Existing ${rawProcessingStatus} due date cannot be edited from the template. Edit it in the portal, or add new due dates in blank rows below.`)
          }
        }

        const isVerifyInSapRow = colStatus >= 0 && (statusLower === 'unknown' || statusLower === 'not attempted')
        if (colStatus >= 0 && statusLower === 'success') {
          errors.push(editedSuccessRow ? 'Already succeeded in SAP — do not edit Success rows' : 'Not found in SAP')
        } else if (isVerifyInSapRow) {
          errors.push('Verify in SAP')
        }

        if (colBillingItem >= 0 && !rawBillingItemCell && !matchedContract && !strictMatch.mismatchError) {
          errors.push(rawItem ? 'Invalid Work Package' : '* Work Package required')
        } else if (colBillingItem < 0 && !rawItem) {
          errors.push('* Work Package required')
        } else if (!matchedContract) {
          errors.push(strictMatch.mismatchError || (colBillingItem >= 0 ? 'Invalid Billing Item' : 'Invalid Work Package'))
        } else {
          if (strictMatch.mismatchError) {
            errors.push(strictMatch.mismatchError)
          }
          if (rawContractTypeCell) {
            const cellBillingType = parseBillingContractTypeInput(rawContractTypeCell)?.billingType
              || (rawContractTypeCell.toLowerCase().includes('period') ? 'periodic'
                : rawContractTypeCell.toLowerCase().includes('usage') ? 'usageBased'
                  : (rawContractTypeCell.toLowerCase().includes('time') || rawContractTypeCell.toLowerCase().includes('t&m')) ? 'timeAndMaterials'
                    : rawContractTypeCell.toLowerCase().includes('fixed') ? 'fixed' : '')
            if (!cellBillingType || cellBillingType !== billingType) {
              errors.push('Billing Type mismatch')
            }
          }
        }

        if (!rawDueDateText) {
          errors.push('* Date required')
        } else if (!dueDateIso || dueDateParsed.plainNumber) {
          errors.push('Invalid Date')
        }

        if (matchedContract && billingType) {
          // Strict column rules based on Billing Type (Fixed Price, T&M, Periodic Service, Usage Based)
          const needsAmount = billingType === 'fixed' || billingType === 'periodic'
          if (needsAmount) {
            const isNumericAmountCell = typeof rawAmountCell === 'number'
            const isValidPositiveAmount = Number.isFinite(parsedAmountNumber) && parsedAmountNumber > 0 && parsedAmountNumber < 1e13 && (
              /^\d{1,13}(?:\.\d{1,2})?$/.test(rawAmountText)
              || (isNumericAmountCell && Math.abs(parsedAmountNumber * 100 - Math.round(parsedAmountNumber * 100)) < 1e-6)
            )
            if (!rawAmountText) {
              errors.push('* Amount required')
            } else if (!isValidPositiveAmount) {
              errors.push('Invalid Amount (>0)')
            }
          } else if (rawAmountText) {
            errors.push('Remove Amount')
          }

          if (billingType === 'periodic') {
            if (!rawServiceStartText) {
              errors.push('* Service Start required')
            } else if (!serviceStartIso || serviceStartParsed.plainNumber) {
              errors.push('Invalid Service Start')
            }
            if (!rawServiceEndText) {
              errors.push('* Service End required')
            } else if (!serviceEndIso || serviceEndParsed.plainNumber) {
              errors.push('Invalid Service End')
            }
            if (serviceStartIso && serviceEndIso && serviceEndIso < serviceStartIso) {
              errors.push('End before Start')
            }
          } else if (rawServiceStartText || rawServiceEndText) {
            errors.push('Remove Service Dates')
          }

          if (dueDateIso && !isVerifyInSapRow) {
            const dateKey = `${matchedContract.id}|${dueDateIso}`
            const existingSource = seenExcelDateKeys.get(dateKey)
            if (existingSource) {
              errors.push(`Duplicate date (${dueDateIso}) for Billing Item #${matchedContract.id} (matches ${existingSource})`)
            } else {
              const conflictsWithLiveSap = colStatus >= 0 && (matchedContract.dueDates || []).some(d => {
                if (resolvedExistingDue && d === resolvedExistingDue) return false
                if (movedOutSapDueSetByContract.get(matchedContract.id)?.has(d)) return false
                const sapDateIso = excelDateValue(d.date) || dateInputValue(d.date)
                return Boolean(sapDateIso && sapDateIso === dueDateIso)
              })
              if (conflictsWithLiveSap) {
                errors.push(`Duplicate date (${dueDateIso}) — already exists in SAP for Billing Item #${matchedContract.id}`)
              } else {
                seenExcelDateKeys.set(dateKey, `Row ${i + 1}`)
              }
            }
            const effectiveRowAmount = (billingType === 'fixed' || billingType === 'periodic') ? normalizedAmount : ''
            const effectiveStart = billingType === 'periodic' ? serviceStartIso : ''
            const effectiveEnd = billingType === 'periodic' ? serviceEndIso : ''
            const sig = `${matchedContract.id}|${dueDateIso}|${effectiveRowAmount}|${effectiveStart}|${effectiveEnd}`
            seenExcelRowSignatures.set(sig, i + 1)
          }
          if (resolvedExistingDue && rowAction === 'update' && !errors.length) {
            const existingSet = updatedExistingPlanByContract.get(matchedContract.id) || new Set<BillingContract['dueDates'][number]>()
            existingSet.add(resolvedExistingDue)
            updatedExistingPlanByContract.set(matchedContract.id, existingSet)
          }
        }

        const defaultUsageRes = billingType ? resolveDueDateItemUsage('', billingType) : { code: '', label: '' }

        parsed.push({
          action: rowAction,
          excelRow: i + 1,
          billingItem: strictMatch.billingItemNo || normalizeBillingItemNumber(rawBillingItemCell),
          billingItemLabel: strictMatch.displayWpId || rawItem,
          salesOrderItem: matchedContract?.id || '',
          contractType: canonicalBillingTypeLabel,
          billingType,
          billingDueDate: dueDateIso || rawDueDateText,
          itemUsageLabel: defaultUsageRes.label,
          itemUsageCode: defaultUsageRes.code,
          note: '',
          amount: (billingType === 'fixed' || billingType === 'periodic') ? normalizedAmount : (rawAmountText || ''),
          currency: matchedContract?.currency || data?.currency || projectCurrency || 'INR',
          serviceStart: serviceStartIso || rawServiceStartText,
          serviceEnd: serviceEndIso || rawServiceEndText,
          processingStatus: effectiveProcessingStatus,
          billingPlanItem: resolvedBillingPlanItem,
          sapPlanUri: resolvedSapPlanUri,
          changeSummary: changeSummary.length ? changeSummary : undefined,
          error: errors.join('\n'),
          errors: errors.length ? errors : undefined,
        })
      }

      // Contract-level check: for Fixed Price & Periodic Service items,
      // Cumulative Amount across untouched SAP due dates + edited Open due dates + new uploaded due dates
      // MUST match the Billing Item's Amount to Be Billed.
      const parsedIndicesByContract = new Map<string, number[]>()
      const contractsWithRowErrors = new Set<string>()
      parsed.forEach((row, idx) => {
        if (!row.salesOrderItem) return
        if (row.billingType !== 'fixed' && row.billingType !== 'periodic') return
        const rowErrors = row.errors || []
        if (rowErrors.length > 0) {
          contractsWithRowErrors.add(row.salesOrderItem)
          return
        }
        const list = parsedIndicesByContract.get(row.salesOrderItem) || []
        list.push(idx)
        parsedIndicesByContract.set(row.salesOrderItem, list)
      })

      for (const contract of liveContracts) {
        const bType = billingTypeFor(contract.contractType)
        if (bType !== 'fixed' && bType !== 'periodic') continue
        const rowIndices = parsedIndicesByContract.get(contract.id)
        if (!rowIndices?.length) continue

        if (contractsWithRowErrors.has(contract.id)) {
          const siblingMsg = 'Fix other errors for this Billing Item before uploading'
          for (const idx of rowIndices) {
            const target = parsed[idx]
            const nextErrors = [...(target.errors || []), siblingMsg]
            target.errors = nextErrors
            target.error = nextErrors.join('\n')
          }
          continue
        }

        const validAmountRows = rowIndices.filter(idx => {
          const amtNum = Number(parsed[idx].amount)
          return Boolean(parsed[idx].amount) && Number.isFinite(amtNum) && amtNum > 0
        })
        if (!validAmountRows.length) continue

        const updatedDueSet = updatedExistingPlanByContract.get(contract.id) || new Set<BillingContract['dueDates'][number]>()
        const untouchedSapSum = (contract.dueDates || [])
          .filter(d => !updatedDueSet.has(d))
          .reduce((sum, d) => sum + numeric(String(d.amount || '').replace(/,/g, '')), 0)
        const batchSum = validAmountRows.reduce((sum, idx) => sum + numeric(parsed[idx].amount), 0)
        const cumulativeTotal = Math.round((untouchedSapSum + batchSum) * 100) / 100
        const amountToBill = Math.round(numeric(String(contract.amountToBill || '').replace(/,/g, '')) * 100) / 100
        const rowCurrency = contract.currency || data?.currency || projectCurrency || 'INR'

        if (cumulativeTotal > amountToBill + 0.01) {
          const cumMsg = `Cumulative (${billingMoney(String(cumulativeTotal), rowCurrency)}) exceeds Amount to Be Billed (${billingMoney(String(amountToBill), rowCurrency)})`
          for (const idx of validAmountRows) {
            const target = parsed[idx]
            const nextErrors = [...(target.errors || []), cumMsg]
            target.errors = nextErrors
            target.error = nextErrors.join('\n')
          }
        } else if (cumulativeTotal < amountToBill - 0.01 && !contractsWithRowErrors.has(contract.id)) {
          const remaining = Math.round((amountToBill - cumulativeTotal) * 100) / 100
          const remMsg = `Remaining: ${billingMoney(String(remaining), rowCurrency)}`
          for (const idx of validAmountRows) {
            parsed[idx].warningNote = remMsg
          }
        }
      }

      if (!parsed.length) {
        setBulkRows([])
        setBulkFeedback(preserved.length > 0
          ? 'All rows in this result workbook already succeeded in SAP. Nothing left to upload.'
          : skippedExistingDueDates > 0 || skippedUntouchedPrepopulated > 0
            ? 'No new or modified billing due dates were found. Edit an "Open" row or enter a new due date below before uploading.'
            : 'No billing due date rows were found in the uploaded Excel file.')
        return
      }
      if (isStale()) return
      dueDatePreservedRows.current = preserved
      setDueDateSkippedSuccess(preserved.length)
      setBulkRows(parsed)
      if (liveRefreshFailed) {
        setBulkFeedback('Live SAP refresh failed — validated against cached billing data. Verify before uploading.')
      }
    } catch (reason) {
      if (isStale()) return
      setBulkFeedback(reason instanceof Error ? reason.message : 'Unable to read the uploaded Excel file.')
    } finally {
      if (dueDateParseSeqRef.current === parseSeq) setBulkValidating(false)
    }
  }

  const executeBulkDueDates = async (
    initialRows: BillingDueDateBulkRow[],
    targetIndices: number[],
    progressLabel = 'Posting billing due dates to SAP',
    keepWorkingOpen = false,
  ) => {
    if (!targetIndices.length) return

    setBulkProgressLabel(progressLabel)
    setBulkWorking(true)
    setBulkFeedback('')
    setBulkProgress(keepWorkingOpen ? 25 : 5)

    const targetSet = new Set(targetIndices)
    const nextRows = initialRows.map((row, idx) => {
      if (targetSet.has(idx)) return { ...row, status: undefined, reason: '' }
      if (row.error && !row.status) return { ...row, status: 'Failed' as const, reason: row.error }
      return { ...row }
    })
    const batchCurrency = data?.currency || projectCurrency || 'INR'
    const CHUNK_SIZE = 20
    let usedFallback = false

    try {
      let processed = 0
      const normItemNo = (v: string) => String(v || '').trim().replace(/^0+/, '') || '0'
      const updateIndices = targetIndices.filter(idx => nextRows[idx].action === 'update' && Boolean(nextRows[idx].billingPlanItem || nextRows[idx].sapPlanUri))
      const allCreateIndices = targetIndices.filter(idx => !updateIndices.includes(idx))
      const failedUpdateContracts = new Set<string>()

      // Step 1: Update modified "Open" SAP billing due dates via PATCH /api/billing-plans
      for (const rowIdx of updateIndices) {
        const row = nextRows[rowIdx]
        try {
          const updateRes = await projectService.updateBillingPlanItem({
            projectId,
            salesOrderItem: row.salesOrderItem,
            billingPlanItem: row.billingPlanItem || '',
            sapPlanUri: row.sapPlanUri || '',
            billingPlanBillingDate: row.billingDueDate,
            ...(row.billingType === 'fixed' || row.billingType === 'periodic'
              ? { billingPlanAmount: row.amount || '0', transactionCurrency: row.currency || batchCurrency }
              : {}),
            ...(row.billingType === 'periodic'
              ? {
                  billingPlanServiceStartDate: row.serviceStart,
                  billingPlanServiceEndDate: row.serviceEnd,
                }
              : {}),
          })
          nextRows[rowIdx].status = 'Success'
          nextRows[rowIdx].processingStatus = row.processingStatus || 'Open'
          nextRows[rowIdx].reason = updateRes?.message || 'Updated in SAP'
        } catch (updateErr) {
          failedUpdateContracts.add(normItemNo(row.salesOrderItem))
          const isUnknown = !(updateErr instanceof ApiError) || updateErr.status >= 500
          nextRows[rowIdx].status = isUnknown ? 'Unknown' : 'Failed'
          nextRows[rowIdx].reason = updateErr instanceof Error ? updateErr.message : 'SAP did not confirm this due date update.'
        }
        processed += 1
        setBulkRows([...nextRows])
        setBulkProgress(Math.round((processed / targetIndices.length) * 100))
      }

      const createIndices: number[] = []
      for (const rowIdx of allCreateIndices) {
        const row = nextRows[rowIdx]
        if (failedUpdateContracts.has(normItemNo(row.salesOrderItem))) {
          nextRows[rowIdx].status = 'Not attempted'
          nextRows[rowIdx].reason = 'Skipped because an Open due date update for this Billing Item failed or timed out in SAP.'
          processed += 1
        } else {
          createIndices.push(rowIdx)
        }
      }
      if (createIndices.length !== allCreateIndices.length) {
        setBulkRows([...nextRows])
        setBulkProgress(Math.round((processed / targetIndices.length) * 100))
      }

      // Step 2: Create brand-new billing due dates in SAP
      for (let offset = 0; offset < createIndices.length; offset += CHUNK_SIZE) {
        const chunkIndices = createIndices.slice(offset, offset + CHUNK_SIZE)
        const chunkPayload: CreateBillingDueDatesBatchItem[] = chunkIndices.map(rowIdx => {
          const row = nextRows[rowIdx]
          return {
            salesOrderItem: row.salesOrderItem,
            billingType: row.billingType as BillingType,
            billingPlanBillingDate: row.billingDueDate,
            billingPlanItemUsage: row.itemUsageCode,
            billingPlanItemDescription: row.note,
            billingPlanAmount: row.amount,
            transactionCurrency: row.currency || batchCurrency,
            billingPlanServiceStartDate: row.serviceStart,
            billingPlanServiceEndDate: row.serviceEnd,
          }
        })

        try {
          const response = await projectService.createBillingDueDatesBatch({
            projectId,
            transactionCurrency: batchCurrency,
            items: chunkPayload,
          })
          let hasUnknownOutcome = false
          chunkIndices.forEach((rowIdx, resultIdx) => {
            const outcome = response.results?.[resultIdx]
            if (outcome?.billingPlanItem) nextRows[rowIdx].billingPlanItem = outcome.billingPlanItem
            if (outcome?.status === 'success') {
              nextRows[rowIdx].status = 'Success'
              nextRows[rowIdx].processingStatus = 'Open'
              nextRows[rowIdx].reason = ''
            } else if (outcome?.status === 'notAttempted') {
              hasUnknownOutcome = true
              nextRows[rowIdx].status = 'Not attempted'
              nextRows[rowIdx].reason = outcome.reason || 'Not attempted because the previous SAP batch timed out or could not be verified. Click Verify & Retry to continue safely.'
            } else if (outcome?.status === 'unknown') {
              hasUnknownOutcome = true
              nextRows[rowIdx].status = 'Unknown'
              nextRows[rowIdx].reason = outcome.reason || 'Click Verify & Retry to check live SAP safely.'
            } else {
              nextRows[rowIdx].status = 'Failed'
              nextRows[rowIdx].reason = outcome?.reason || 'SAP rejected this billing due date.'
            }
          })
          processed += chunkIndices.length
          setBulkRows([...nextRows])
          setBulkProgress(Math.round((processed / targetIndices.length) * 100))
          if (hasUnknownOutcome) {
            for (const remainingRowIdx of createIndices.slice(offset + CHUNK_SIZE)) {
              nextRows[remainingRowIdx].status = 'Not attempted'
              nextRows[remainingRowIdx].reason = 'Not attempted because the previous SAP batch timed out or could not be verified. Click Verify & Retry to continue safely.'
            }
            setBulkRows([...nextRows])
            break
          }
        } catch (batchError) {
          if (batchError instanceof ApiError && batchError.status === 404 && offset === 0) {
            usedFallback = true
            break
          }
          const chunkMsg = batchError instanceof ApiError ? batchError.message : batchError instanceof Error ? batchError.message : 'SAP batch timed out or could not be confirmed. Click Verify & Retry to check live SAP safely.'
          chunkIndices.forEach(rowIdx => {
            nextRows[rowIdx].status = 'Unknown'
            nextRows[rowIdx].reason = chunkMsg
          })
          for (const remainingRowIdx of createIndices.slice(offset + CHUNK_SIZE)) {
            nextRows[remainingRowIdx].status = 'Not attempted'
            nextRows[remainingRowIdx].reason = 'Not attempted because the previous SAP batch timed out or could not be verified. Click Verify & Retry to continue safely.'
          }
          setBulkRows([...nextRows])
          setBulkFeedback(chunkMsg)
          break
        }
      }

      if (usedFallback && createIndices.length) {
        // Automatic fallback to live POST /api/billing-plans if backend does not yet expose /api/billing-plans/due-dates/batch.
        const todayIso = localIsoDate()
        const contractById = new Map(contracts.map(c => [normItemNo(c.id), c]))
        for (const rowIdx of createIndices) {
          const row = nextRows[rowIdx]
          const contract = contractById.get(normItemNo(row.salesOrderItem))
          try {
            await projectService.createBillingPlan({
              projectId,
              salesOrderId: contract?.salesOrderId || data?.salesOrder || '',
              billingType: row.billingType as BillingType,
              workPackageId: contract?.workPackages?.[0]?.id || '',
              customerPurchaseOrderDate: todayIso,
              expectedNetAmount: row.amount || contract?.amountToBill || '0',
              transactionCurrency: row.currency || batchCurrency,
              salesOrderItem: row.salesOrderItem,
              underlyingPurchaseOrderItem: '',
              salesOrderItemText: contract?.description || contract?.contractType || '',
              billingPlanBillingDate: row.billingDueDate,
              billingPlanAmount: row.amount || '0',
              billingPlanItemDescription: row.note,
              billingPlanItemUsage: row.itemUsageCode,
              billingPlanServiceStartDate: row.serviceStart,
              billingPlanServiceEndDate: row.serviceEnd,
            })
            nextRows[rowIdx].status = 'Success'
            nextRows[rowIdx].processingStatus = 'Open'
            nextRows[rowIdx].reason = ''
          } catch (itemError) {
            nextRows[rowIdx].status = 'Failed'
            nextRows[rowIdx].reason = itemError instanceof Error ? itemError.message : 'SAP rejected this billing due date.'
          }
          processed += 1
          setBulkRows([...nextRows])
          setBulkProgress(Math.round((processed / targetIndices.length) * 100))
        }
      }

      let refreshedContracts: BillingContract[] | undefined
      if (nextRows.some(row => row.status === 'Success')) {
        try {
          const refreshed = await projectService.getBilling(projectId)
          refreshedContracts = refreshed.contracts
          if (refreshedContracts?.length) {
            const consumedDueDateKeys = new Set<string>()
            for (const row of nextRows) {
              if (row.billingPlanItem && row.salesOrderItem) {
                consumedDueDateKeys.add(`${normItemNo(row.salesOrderItem)}::${normItemNo(row.billingPlanItem)}`)
              }
            }
            for (const row of nextRows) {
              if (row.status !== 'Success' || row.billingPlanItem) continue
              const contract = refreshedContracts.find(c => normItemNo(c.id) === normItemNo(row.salesOrderItem))
              if (!contract) continue
              const matchedIdx = (contract.dueDates || []).findIndex((dd, ddIdx) => {
                const key = `${normItemNo(contract.id)}::${dd.billingPlanItem ? normItemNo(dd.billingPlanItem) : ddIdx}`
                if (consumedDueDateKeys.has(key)) return false
                const sapDueIso = excelDateValue(dd.date || '') || dateInputValue(dd.date || '')
                if (sapDueIso !== row.billingDueDate) return false
                if (row.billingType === 'fixed' || row.billingType === 'periodic') {
                  if (Math.abs(numeric(dd.amount || '0') - numeric(row.amount || '0')) >= 0.01) return false
                }
                if (row.billingType === 'periodic') {
                  const sapStartIso = excelDateValue(dd.serviceStart || '') || dateInputValue(dd.serviceStart || '')
                  const sapEndIso = excelDateValue(dd.serviceEnd || '') || dateInputValue(dd.serviceEnd || '')
                  if (row.serviceStart && sapStartIso !== row.serviceStart) return false
                  if (row.serviceEnd && sapEndIso !== row.serviceEnd) return false
                }
                return true
              })
              if (matchedIdx >= 0) {
                const matchedDd = contract.dueDates[matchedIdx]
                const key = `${normItemNo(contract.id)}::${matchedDd.billingPlanItem ? normItemNo(matchedDd.billingPlanItem) : matchedIdx}`
                consumedDueDateKeys.add(key)
                row.billingPlanItem = matchedDd.billingPlanItem || ''
                row.processingStatus = normalizeBillingDueDateProcessingStatus(matchedDd.processingStatus) || 'Open'
              } else {
                row.processingStatus = 'Open'
              }
            }
          }
          window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: refreshed } }))
        } catch {
          // Keep result view intact even if live refresh takes longer.
        }
      }
      setBulkRows([...nextRows])
      downloadBulkResults(nextRows, refreshedContracts)
    } catch (reason) {
      setBulkFeedback(reason instanceof ApiError ? reason.message : reason instanceof Error ? reason.message : 'Unable to upload billing due dates to SAP.')
    } finally {
      setBulkWorking(false)
    }
  }

  const submitBulkDueDates = async () => {
    if (bulkWorking || bulkValidating || !bulkRows.length) return
    const isRetry = bulkRows.some(row => row.status)
    const targetIndices = bulkRows
      .map((row, idx) => ({ row, idx }))
      .filter(({ row }) => !row.error && (!isRetry || row.status === 'Failed' || row.status === 'Not attempted'))
      .map(({ idx }) => idx)
    if (!targetIndices.length) return
    await executeBulkDueDates(bulkRows, targetIndices, 'Posting billing due dates to SAP')
  }

  const isDueDateVerifyInSapRow = (row: BillingDueDateBulkRow) =>
    row.error === 'Verify in SAP' || Boolean(row.errors?.includes('Verify in SAP'))

  const verifyAndRetryBulkDueDates = async () => {
    if (bulkWorking || bulkValidating || !bulkRows.length) return
    const candidateIndices = bulkRows
      .map((row, idx) => ((!row.error && (row.status === 'Unknown' || row.status === 'Not attempted')) || isDueDateVerifyInSapRow(row) ? idx : -1))
      .filter(idx => idx >= 0)
    if (!candidateIndices.length) return

    setBulkProgressLabel('Verifying timed-out due dates against live SAP...')
    setBulkWorking(true)
    setBulkFeedback('')
    setBulkProgress(10)

    try {
      const refreshed = await projectService.getBilling(projectId)
      window.dispatchEvent(new CustomEvent('project-billing-refreshed', { detail: { projectId, billing: refreshed } }))
      const liveContracts = refreshed.contracts || []

      const normItemNo = (v: string) => String(v || '').trim().replace(/^0+/, '') || '0'
      const consumedDueDateKeys = new Set<string>()
      const reconciledRows = bulkRows.map(row => ({ ...row }))
      const stillPendingIndices: number[] = []
      let verifiedAlreadySaved = 0

      for (const idx of candidateIndices) {
        const row = reconciledRows[idx]
        if (isDueDateVerifyInSapRow(row)) {
          row.error = ''
          row.errors = undefined
        }
        const contract = liveContracts.find(c => normItemNo(c.id) === normItemNo(row.salesOrderItem))
        let matchedIdx = -1
        if (contract) {
          matchedIdx = contract.dueDates.findIndex((dd, ddIdx) => {
            const key = `${contract.id}::${dd.billingPlanItem || ddIdx}`
            if (consumedDueDateKeys.has(key)) return false
            if (row.action === 'update' && row.billingPlanItem) {
              const targetNorm = row.billingPlanItem.trim().replace(/^0+/, '') || '0'
              const ddNorm = (dd.billingPlanItem || '').trim().replace(/^0+/, '') || '0'
              if (ddNorm !== targetNorm) return false
            }
            const sapDueIso = excelDateValue(dd.date || '') || dateInputValue(dd.date || '')
            if (sapDueIso !== row.billingDueDate) return false
            if (row.billingType === 'fixed' || row.billingType === 'periodic') {
              const liveAmt = numeric(dd.amount || '0')
              const rowAmt = numeric(row.amount || '0')
              if (Math.abs(liveAmt - rowAmt) >= 0.01) return false
            }
            if (row.billingType === 'periodic') {
              const sapStartIso = excelDateValue(dd.serviceStart || '') || dateInputValue(dd.serviceStart || '')
              const sapEndIso = excelDateValue(dd.serviceEnd || '') || dateInputValue(dd.serviceEnd || '')
              if (row.serviceStart && sapStartIso !== row.serviceStart) return false
              if (row.serviceEnd && sapEndIso !== row.serviceEnd) return false
            }
            return true
          })
        }
        if (contract && matchedIdx >= 0) {
          const matchedDd = contract.dueDates[matchedIdx]
          consumedDueDateKeys.add(`${contract.id}::${matchedDd.billingPlanItem || matchedIdx}`)
          row.status = 'Success'
          row.billingPlanItem = matchedDd.billingPlanItem || row.billingPlanItem
          row.processingStatus = normalizeBillingDueDateProcessingStatus(matchedDd.processingStatus || row.processingStatus) || 'Open'
          row.reason = row.action === 'update' ? 'Verified in SAP (already updated)' : 'Verified in SAP (already created)'
          verifiedAlreadySaved += 1
        } else {
          stillPendingIndices.push(idx)
        }
      }

      const readyNonVerifyIndices = reconciledRows
        .map((row, idx) => (!row.error && !row.status && !candidateIndices.includes(idx) ? idx : -1))
        .filter(idx => idx >= 0)
      const combinedRetryIndices = [...stillPendingIndices, ...readyNonVerifyIndices]

      setBulkRows([...reconciledRows])

      if (!combinedRetryIndices.length) {
        setBulkProgress(100)
        downloadBulkResults(reconciledRows, liveContracts)
        setBulkWorking(false)
        setBulkFeedback(`All ${verifiedAlreadySaved} timed-out due date${verifiedAlreadySaved === 1 ? '' : 's'} were already created in SAP. No duplicate upload was needed.`)
        return
      }

      await executeBulkDueDates(
        reconciledRows,
        combinedRetryIndices,
        verifiedAlreadySaved > 0
          ? `Verified ${verifiedAlreadySaved} in SAP · Retrying ${combinedRetryIndices.length} pending due date${combinedRetryIndices.length === 1 ? '' : 's'}`
          : `Retrying ${combinedRetryIndices.length} pending due date${combinedRetryIndices.length === 1 ? '' : 's'} in SAP`,
        true,
      )
    } catch (reason) {
      setBulkWorking(false)
      setBulkFeedback(reason instanceof ApiError ? reason.message : reason instanceof Error ? reason.message : 'Unable to verify existing billing due dates in SAP right now.')
    }
  }

  const hasBulkResults = bulkRows.some(row => row.status)
  const validBulkCount = bulkRows.filter(row => !row.error).length
  const invalidBulkCount = bulkRows.length - validBulkCount
  const bulkVerifyRetryCount = hasBulkResults
    ? bulkRows.filter(row => !row.error && (row.status === 'Unknown' || row.status === 'Not attempted')).length
    : bulkRows.filter(isDueDateVerifyInSapRow).length
  const showBulkVerifyRetry = !bulkWorking && !bulkValidating && bulkVerifyRetryCount > 0
  const hasBulkFailedRows = hasBulkResults
    ? bulkRows.some(row => row.status === 'Failed')
    : bulkRows.some(row => Boolean(row.error) && !isDueDateVerifyInSapRow(row))
  const showBulkReupload = !bulkWorking && !bulkValidating && (hasBulkResults ? hasBulkFailedRows : (validBulkCount === 0 && hasBulkFailedRows))

  return <div className="billing-due-date-view">
    <div className="billing-due-bulk-toolbar">
      <div className="billing-due-bulk-heading">
        <strong>Bulk Billing Plan Dates</strong>
        <div
          className="billing-due-package-picker"
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setSuggestionsOpen(false)
          }}
          onKeyDown={event => {
            if (event.key === 'Escape' && suggestionsOpen) {
              event.preventDefault()
              event.currentTarget.querySelector('input')?.focus()
              setSuggestionsOpen(false)
            }
          }}
        >
          <input
            type="search"
            className="glass-dropdown-search"
            aria-label="Search work packages by name or ID"
            aria-controls={suggestionsOpen ? suggestionsId : undefined}
            autoComplete="off"
            placeholder="Search by name or ID"
            value={workPackageSearch}
            onFocus={() => setSuggestionsOpen(true)}
            onClick={() => setSuggestionsOpen(true)}
            onChange={event => {
              setWorkPackageSearch(event.target.value)
              setSuggestionsOpen(true)
            }}
          />
          {suggestionsOpen && <div id={suggestionsId} className="glass-dropdown-panel" role="group" aria-label="Matching work packages">
            <div className="glass-dropdown-list">
              {suggestions.map(label => <button
                key={label}
                type="button"
                className="glass-dropdown-option"
                onClick={event => {
                  setWorkPackageSearch(label)
                  event.currentTarget.closest('.billing-due-package-picker')?.querySelector('input')?.focus()
                  setSuggestionsOpen(false)
                }}
              ><span className="glass-dropdown-option-label">{label}</span></button>)}
              {!suggestions.length && <div className="glass-dropdown-empty" role="status">No matching work packages</div>}
            </div>
          </div>}
        </div>
      </div>
      {editing && <div className="billing-due-bulk-controls">
        <button type="button" onClick={openBulkModal} disabled={!contracts.length}>Bulk upload</button>
      </div>}
    </div>
    {sections.map(({ contract, matches }, index) => <div key={contract.id} hidden={!matches}>
      <BillingContractDueDates projectId={projectId} contract={contract} index={index} projectCurrency={projectCurrency} active={active} editing={editing} />
    </div>)}
    {!sections.some(section => section.matches) && <div className="card empty" role="status">
      {contracts.length ? 'No work packages match your search.' : 'No billing sections are available.'}
    </div>}
    {bulkOpen && <div className="work-package-modal-backdrop" role="presentation" onMouseDown={closeBulkModal}>
      <div className={`work-package-modal bulk-work-package-modal demand-bulk-modal${bulkRows.length ? ' has-preview' : ''}`} role="dialog" aria-modal="true" aria-labelledby="billing-due-bulk-title" onMouseDown={event => event.stopPropagation()}>
        <div className="work-package-modal-header">
          <div>
            <p className="work-package-step">Billing due dates</p>
            <h2 id="billing-due-bulk-title">Billing due dates bulk upload</h2>
          </div>
        </div>
        {!bulkRows.length && <div className="bulk-upload-toolbar">
          <label
            className="bulk-file-drop"
            onDragOver={event => { event.preventDefault(); event.currentTarget.classList.add('is-dragging') }}
            onDragLeave={event => event.currentTarget.classList.remove('is-dragging')}
            onDrop={event => {
              event.preventDefault()
              event.currentTarget.classList.remove('is-dragging')
              const file = event.dataTransfer.files?.[0]
              if (file && !bulkWorking && !bulkValidating) void parseBulkFile(file)
            }}
          >
            <span className="bulk-file-drop-icon" aria-hidden="true"><BulkCloudUploadIcon /></span>
            <strong>Upload Excel file</strong>
            <small>Choose the completed template (.xlsx)</small>
            <input type="file" accept=".xlsx,.xls" disabled={bulkWorking || bulkValidating} onChange={event => { void parseBulkFile(event.target.files?.[0]); event.target.value = '' }} />
          </label>
          <a className="bulk-sample-download" href="#download-billing-due-dates-template" onClick={event => { event.preventDefault(); void downloadTemplate() }}>
            <BulkDownloadIcon />
            <span>{downloadingTemplate ? 'Preparing template...' : 'Download sample Excel template'}</span>
          </a>
        </div>}
        {bulkFeedback && <p className="billing-action-feedback" role="alert">{bulkFeedback}</p>}
        {bulkRows.length > 0 && <>
          <div className="bulk-preview-heading demand-bulk-preview-heading">
            <div className="demand-bulk-preview-summary">
              <strong>{hasBulkResults ? 'Results' : 'Preview'} ({bulkRows.length} due date{bulkRows.length === 1 ? '' : 's'})</strong>
              <span className="demand-bulk-type-counts">
                New: {bulkRows.filter(r => r.action !== 'update').length} · Update: {bulkRows.filter(r => r.action === 'update').length} · Fixed Price: {bulkRows.filter(r => r.billingType === 'fixed').length} · T&amp;M: {bulkRows.filter(r => r.billingType === 'timeAndMaterials').length} · Periodic Service: {bulkRows.filter(r => r.billingType === 'periodic').length} · Usage Based: {bulkRows.filter(r => r.billingType === 'usageBased').length}{!bulkValidating && !hasBulkResults && invalidBulkCount > 0 ? ` · Ready: ${validBulkCount} · Errors: ${invalidBulkCount}` : ''}{dueDateSkippedSuccess > 0 ? ` · Success skipped: ${dueDateSkippedSuccess}` : ''}
              </span>
            </div>
            {(bulkValidating || hasBulkResults) && <span>
              {bulkValidating
                ? 'Validating rows against live SAP billing items...'
                : `${bulkRows.filter(r => r.status === 'Success').length} succeeded · ${bulkRows.filter(r => r.status === 'Failed').length} failed · ${bulkRows.filter(r => r.status === 'Unknown' || r.status === 'Not attempted').length} need verification`}
            </span>}
          </div>
          <div className="bulk-preview-table">
            <table>
              <thead>
                <tr>
                  <th>Row</th>
                  <th>Action</th>
                  <th>Billing Item</th>
                  <th>Work Package Name</th>
                  <th>Billing Type</th>
                  <th>Date</th>
                  <th>Amount</th>
                  <th>Service Start Date</th>
                  <th>Service End Date</th>
                  <th>Processing Status</th>
                  {hasBulkResults ? <><th>Plan Item #</th><th>Status</th><th>Reason</th></> : <th>Validation</th>}
                </tr>
              </thead>
              <tbody>
                {bulkRows.map((row, idx) => <tr key={`${row.excelRow}-${idx}`}>
                  <td>{row.excelRow}</td>
                  <td>{row.action === 'update' ? 'Update' : 'New'}</td>
                  <td>{row.billingItem || '—'}</td>
                  <td>{row.billingItemLabel || '—'}</td>
                  <td>{row.contractType}</td>
                  <td>{formatIsoAsDdMmYyyy(row.billingDueDate)}</td>
                  {row.amount?.trim() ? <td>{Number.isFinite(Number(row.amount)) ? billingMoney(row.amount, row.currency) : row.amount}</td> : (row.billingType === 'timeAndMaterials' || row.billingType === 'usageBased') ? <td className="not-applicable">N/A</td> : <td>—</td>}
                  {row.serviceStart?.trim() ? <td>{formatIsoAsDdMmYyyy(row.serviceStart)}</td> : (row.billingType === 'fixed' || row.billingType === 'timeAndMaterials' || row.billingType === 'usageBased') ? <td className="not-applicable">N/A</td> : <td>—</td>}
                  {row.serviceEnd?.trim() ? <td>{formatIsoAsDdMmYyyy(row.serviceEnd)}</td> : (row.billingType === 'fixed' || row.billingType === 'timeAndMaterials' || row.billingType === 'usageBased') ? <td className="not-applicable">N/A</td> : <td>—</td>}
                  <td>{row.processingStatus || 'New'}</td>
                  {hasBulkResults
                    ? <><td>{row.billingPlanItem || '—'}</td><td className={`bulk-result-status ${(row.status || '').toLowerCase()}`}>{row.status || '—'}</td><td className="bulk-result-reason">{row.reason ? <div className="bulk-validation-list">{row.reason.split('\n').map((line, lineIdx) => <span key={lineIdx}>{line}</span>)}</div> : '—'}</td></>
                    : bulkValidating
                      ? <td className="checking">Validating...</td>
                      : <td className={row.error ? 'invalid' : 'valid'}>{row.errors?.length ? <div className="bulk-validation-list">{row.errors.map((err, errIdx) => <span key={errIdx}>{err}</span>)}</div> : row.error || (row.action === 'update' ? `Ready (Update${row.changeSummary?.length ? `: ${row.changeSummary.join(', ')}` : ''}${row.warningNote ? ` · ${row.warningNote}` : ''})` : row.warningNote ? `Ready (${row.warningNote})` : 'Ready')}</td>}
                </tr>)}
              </tbody>
            </table>
          </div>
          {bulkWorking && <div className="bulk-progress" role="status">
            <div className="bulk-progress-label"><strong>{bulkProgressLabel}</strong><span>{bulkProgress}%</span></div>
            <div className="bulk-progress-track"><span style={{ width: `${bulkProgress}%` }} /></div>
          </div>}
        </>}
        <div className="form-actions">
          <button type="button" className="secondary" onClick={closeBulkModal} disabled={bulkWorking || bulkValidating}>Cancel</button>
          {bulkRows.length > 0 && <>
            <button type="button" className="secondary" onClick={() => downloadBulkResults()} disabled={bulkWorking || bulkValidating}>Download results</button>
            {showBulkReupload && <>
              <button type="button" className={showBulkVerifyRetry ? 'secondary' : 'primary'} disabled={bulkWorking || bulkValidating} onClick={event => (event.currentTarget.nextElementSibling as HTMLInputElement | null)?.click()}>Re-upload</button>
              <input type="file" accept=".xlsx,.xls" hidden disabled={bulkWorking || bulkValidating} onChange={event => { void parseBulkFile(event.target.files?.[0]); event.target.value = '' }} />
            </>}
            {showBulkVerifyRetry ? <button
              type="button"
              className="primary"
              onClick={() => void verifyAndRetryBulkDueDates()}
              disabled={bulkWorking || bulkValidating}
            >
              Verify &amp; Retry ({bulkVerifyRetryCount})
            </button> : (!showBulkReupload && (!hasBulkResults || bulkWorking || bulkValidating)) && (() => {
              const validRows = bulkRows.filter(r => !r.error)
              const hasUpdates = validRows.some(r => r.action === 'update')
              const hasCreates = validRows.some(r => r.action !== 'update')
              const submitLabel = bulkWorking
                ? 'Posting...'
                : bulkValidating
                  ? 'Validating...'
                  : hasUpdates && hasCreates
                    ? (invalidBulkCount > 0 ? `Save & create valid (${validBulkCount})` : 'Save & create due dates')
                    : hasUpdates
                      ? (invalidBulkCount > 0 ? `Update valid due dates (${validBulkCount})` : 'Update due dates')
                      : (invalidBulkCount > 0 ? `Create valid due dates (${validBulkCount})` : 'Create due dates')
              return <button
                type="button"
                className="primary"
                onClick={() => void submitBulkDueDates()}
                disabled={bulkWorking || bulkValidating || validBulkCount === 0}
              >
                {submitLabel}
              </button>
            })()}
          </>}
        </div>
      </div>
    </div>}
  </div>
}

type DueDateDraft = { billingType: CreateBillingPlanRequest['billingType']; date: string; itemUsage: string; note: string; amount: string; serviceStart: string; serviceEnd: string }
const emptyDueDateDraft = (): DueDateDraft => ({ billingType: 'fixed', date: '', itemUsage: '', note: '', amount: '', serviceStart: '', serviceEnd: '' })

type DueDateRow = BillingContract['dueDates'][number] & { draftId?: string; billingType: DueDateDraft['billingType'] }

function isProcessedBillingDueDate(row: DueDateRow) {
  return isProcessedBillingDueDateStatus(row.processingStatus)
}

function draftDueDateRows(dates: BillingContract['dueDates'], contractType: string): DueDateRow[] {
  return dates.map((date, index) => ({ ...date, draftId: `draft-${index}`, billingType: billingTypeFor(contractType) }))
}

function savedDueDateKey(row: BillingContract['dueDates'][number]) {
  return (row.billingPlanItem || row.sapPlanUri || '').trim()
}

function BillingContractDueDates({ projectId, contract, index, projectCurrency, active = true, editing = false, showDueDateCount = false, onDraftDueDatesChange }: { onDraftDueDatesChange?: Dispatch<SetStateAction<DueDateRow[]>>; projectId: string; contract: BillingContract; index: number; projectCurrency: string; active?: boolean; editing?: boolean; showDueDateCount?: boolean }) {
  const [localRows, setLocalRows] = useState<Array<typeof contract.dueDates[number] & { currency: string; draftId?: string; billingType: 'fixed' | 'timeAndMaterials' | 'periodic' | 'usageBased' }>>(() => contract.dueDates.map(item => ({ ...item, currency: projectCurrency, draftId: undefined as string | undefined, billingType: 'fixed' })))
  const isDraft = Boolean(onDraftDueDatesChange)
  const rows = isDraft ? draftDueDateRows(contract.dueDates, contract.contractType) : localRows
  const setRows = onDraftDueDatesChange ?? setLocalRows
  const [savedRows, setSavedRows] = useState<Array<typeof contract.dueDates[number] & { currency: string; draftId?: string; billingType: 'fixed' | 'timeAndMaterials' | 'periodic' | 'usageBased' }>>(() => contract.dueDates.map(item => ({ ...item, currency: projectCurrency, draftId: undefined as string | undefined, billingType: 'fixed' })))
  const [pendingDueDates, setPendingDueDates] = useState<Array<{ id: string; draft: DueDateDraft }>>([])
  const [selected, setSelected] = useState<number | null>(null)
  const [editingDueDates, setEditingDueDates] = useState(editing)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [working, setWorking] = useState(false)
  const [feedback, setFeedback] = useState('')
  const workPackageId = contract.workPackages[0]?.id || ''
  const contractType = contract.contractType.toLowerCase()
  const itemUsageOptions = contractType.includes('time') || contractType.includes('t&m')
    ? [{ value: '', label: 'Time and Expenses' }, { value: '1', label: 'Payment on Account' }, { value: '4', label: 'Down Payment Request' }]
    : contractType.includes('period')
      ? [{ value: '', label: 'Periodic Service' }, { value: '3', label: 'Usage-Based Billing' }]
      : contractType.includes('fixed')
        ? [{ value: '', label: 'Fixed Price' }, { value: '4', label: 'Down Payment Request' }]
        : [{ value: '', label: 'Usage Based' }]
  const itemUsageLabel = (value: string) => itemUsageOptions.find(option => option.value === value)?.label || value || '-'
  useEffect(() => { setEditingDueDates(editing) }, [editing])
  useEffect(() => {
    if (isDraft) return
    const billingType = billingTypeFor(contract.contractType)
    const current = contract.dueDates.map(item => ({ ...item, currency: projectCurrency, billingType }))
    setLocalRows(current)
    setSavedRows(current)
  }, [contract.dueDates, contract.contractType, isDraft, projectCurrency])
  useEffect(() => {
    const onDirtyCheck = (event: Event) => { if (active) (event as CustomEvent<WorkspaceDirtyRequest>).detail?.register(() => pendingDueDates.length > 0 || JSON.stringify(rows.filter(row => !row.draftId)) !== JSON.stringify(savedRows)) }
    window.addEventListener('workspace-dirty-request', onDirtyCheck)
    return () => window.removeEventListener('workspace-dirty-request', onDirtyCheck)
  }, [active, pendingDueDates, rows, savedRows])
  useEffect(() => {
    const handleEditMode = (event: Event) => { const enabled = Boolean((event as CustomEvent<boolean>).detail); setEditingDueDates(enabled); if (!enabled) setSelected(null) }
    const cancelEdit = () => { setLocalRows(savedRows); setPendingDueDates([]); setSelected(null) }
    const handleBillingPlanUpdate = (event: Event) => {
      const detail = (event as CustomEvent<BillingPlanItemUpdated>).detail
      if (detail.projectId !== projectId || detail.contractId !== contract.id) return
      setLocalRows(detail.dueDates)
      setSavedRows(detail.dueDates)
    }
    window.addEventListener('billing-edit-mode', handleEditMode)
    window.addEventListener('billing-cancel-edit', cancelEdit)
    window.addEventListener('billing-plan-item-updated', handleBillingPlanUpdate)
    return () => { window.removeEventListener('billing-edit-mode', handleEditMode); window.removeEventListener('billing-cancel-edit', cancelEdit); window.removeEventListener('billing-plan-item-updated', handleBillingPlanUpdate) }
  }, [projectId, contract.id, savedRows])
  useEffect(() => {
    if (!active || !editingDueDates || isDraft) return
    const onSave = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceSaveRequest>).detail
      const existingRows = rows.filter(row => !row.draftId)
      const currentKeys = new Set(existingRows.map(savedDueDateKey))
      const removedRows = savedRows.filter(row => savedDueDateKey(row) && !currentKeys.has(savedDueDateKey(row)))
      const removedKeys = new Set(removedRows.map(savedDueDateKey))
      const remainingSavedRows = savedRows.filter(row => !removedKeys.has(savedDueDateKey(row)))
      const savedByKey = new Map(remainingSavedRows.filter(savedDueDateKey).map(row => [savedDueDateKey(row), row]))
      const changedRows = existingRows.flatMap((row, index) => {
        const key = savedDueDateKey(row)
        const original = key ? savedByKey.get(key) : remainingSavedRows[index]
        if (!original) return []
        const fields = (value: typeof row) => JSON.stringify([value.date, value.itemUsage, value.note, value.amount, value.serviceStart, value.serviceEnd])
        return fields(row) !== fields(original) ? [{ row, original }] : []
      })
      detail?.register(async () => {
        for (const { row, original } of changedRows) {
          await projectService.updateBillingPlanItem({
            projectId,
            salesOrderItem: contract.id,
            billingPlanItem: row.billingPlanItem || '',
            sapPlanUri: row.sapPlanUri || '',
            billingPlanBillingDate: dateInputValue(row.date),
            ...(row.note !== original.note ? { billingPlanItemDescription: row.note || '' } : {}),
            ...(row.itemUsage !== original.itemUsage ? { billingPlanItemUsage: row.itemUsage } : {}),
            ...(row.amount !== original.amount ? { billingPlanAmount: row.amount || '0', transactionCurrency: row.currency || projectCurrency } : {}),
            ...(row.serviceStart !== original.serviceStart ? { billingPlanServiceStartDate: dateInputValue(row.serviceStart || '') } : {}),
            ...(row.serviceEnd !== original.serviceEnd ? { billingPlanServiceEndDate: dateInputValue(row.serviceEnd || '') } : {}),
          })
          setSavedRows(current => current.map(item => savedDueDateKey(item) === savedDueDateKey(row) ? { ...row } : item))
        }
        for (const row of removedRows) {
          await projectService.deleteBillingPlanItem({
            projectId,
            salesOrderItem: contract.id,
            billingPlanItem: row.billingPlanItem,
            sapPlanUri: row.sapPlanUri,
          })
          setSavedRows(current => current.filter(item => savedDueDateKey(item) !== savedDueDateKey(row)))
        }
        for (const pending of pendingDueDates) {
          const row = rows.find(item => item.draftId === pending.id)
          if (!row) continue
          await projectService.createBillingPlan(payloadFor({
            ...row,
            billingType: billingTypeFor(contract.contractType),
            date: dateInputValue(row.date),
            serviceStart: dateInputValue(row.serviceStart),
            serviceEnd: dateInputValue(row.serviceEnd),
          }))
          setPendingDueDates(current => current.filter(item => item.id !== pending.id))
          const savedRow = { ...row, draftId: undefined }
          setRows(current => current.map(row => row.draftId === pending.id ? savedRow : row))
          setSavedRows(current => [...current, savedRow])
        }
        if (changedRows.length || removedRows.length || pendingDueDates.length) {
          const billing = await projectService.getBilling(projectId).catch(() => null)
          const refreshed = billing?.contracts.find(item => item.id === contract.id)
          const refreshedRows = refreshed?.dueDates.filter(row => !removedKeys.has(savedDueDateKey(row)))
          const committedRows = refreshedRows && refreshedRows.length >= rows.length
            ? refreshedRows.map(row => ({ ...row, currency: projectCurrency, billingType: billingTypeFor(contract.contractType) }))
            : rows.map(row => ({ ...row, draftId: undefined }))
          setRows(committedRows)
          setSavedRows(committedRows)
          window.dispatchEvent(new CustomEvent<BillingPlanItemUpdated>('billing-plan-item-updated', { detail: { projectId, contractId: contract.id, dueDates: committedRows } }))
        }
        return changedRows.length > 0 || removedRows.length > 0 || pendingDueDates.length > 0
      }, () => {
        if (changedRows.some(({ row }) => !savedDueDateKey(row))) return 'Unable to update a due date because SAP did not return its billing plan item key. Reload the billing details and try again.'
        if (rows.some(row => !isProcessedBillingDueDate(row) && !dateInputValue(row.date))) return 'Enter a billing due date for each edited row.'
        const seenDates = new Set<string>()
        for (const row of rows) {
          const iso = dateInputValue(row.date)
          if (!iso) continue
          if (seenDates.has(iso)) return `Duplicate billing due date (${iso}) for this Billing Item / Work Package. Each row must have a unique date.`
          seenDates.add(iso)
        }
        return null
      })
    }
    window.addEventListener('workspace-save-request', onSave)
    return () => window.removeEventListener('workspace-save-request', onSave)
  }, [active, editingDueDates, isDraft, pendingDueDates, projectCurrency, rows, savedRows])
  const removeDueRow = (rowIndex: number) => {
    const row = rows[rowIndex]
    if (!active || !editingDueDates || !row || isProcessedBillingDueDate(row)) return
    if (!isDraft && !row.draftId && !savedDueDateKey(row)) {
      setFeedback('Unable to remove this due date because SAP did not return its billing plan item key.')
      return
    }
    if (row.draftId) setPendingDueDates(current => current.filter(item => item.id !== row.draftId))
    setRows(current => current.filter((_, itemIndex) => itemIndex !== rowIndex))
    setSelected(current => current === rowIndex ? null : current != null && current > rowIndex ? current - 1 : current)
  }
  const updateDueRow = (rowIndex: number, key: 'date' | 'itemUsage' | 'note' | 'amount' | 'serviceStart' | 'serviceEnd', value: string) => setRows(current => current.map((row, currentIndex) => currentIndex === rowIndex && !isProcessedBillingDueDate(row) ? { ...row, [key]: value } : row))
  const getTableHeaders = () => {
    if (contractType.includes('time') || contractType.includes('t&m')) {
      return ['Billing Due Date', 'Item Usage', 'Processing Status', 'Amount']
    }
    if (contractType.includes('period')) {
      return ['Billing Due Date', 'Item Usage', 'Note', 'Processing Status', 'Amount', 'Service Start', 'Service End']
    }
    if (contractType.includes('fixed')) {
      return ['Billing Due Date', 'Item Usage', 'Note', 'Processing Status', 'Amount']
    }
    if (contractType.includes('usage')) {
      return ['Billing Due Date', 'Processing Status']
    }
    return ['Billing Due Date', 'Item Usage', 'Note', 'Processing Status', 'Amount', 'Service Start', 'Service End']
  }
  const getHeaderClassNames = () => {
    if (contractType.includes('time') || contractType.includes('t&m')) {
      return ['', '', 'billing-due-status-heading', 'billing-due-amount-heading']
    }
    if (contractType.includes('period')) {
      return ['', '', '', 'billing-due-status-heading', 'billing-due-amount-heading', '', '']
    }
    if (contractType.includes('fixed')) {
      return ['', '', '', 'billing-due-status-heading', 'billing-due-amount-heading']
    }
    if (contractType.includes('usage')) {
      return ['', 'billing-due-status-heading']
    }
    return ['', '', '', 'billing-due-status-heading', 'billing-due-amount-heading', '', '']
  }
  const billingCurrency = contract.currency || projectCurrency
  const billingType = billingTypeFor(contract.contractType)
  const showPlanTotals = billingType !== 'usageBased' && billingType !== 'timeAndMaterials'
  const billingPlanAmount = rows.reduce((total, row) => total + numeric(row.amount), 0)
  const sortedDueDates = rows
    .map((row, index) => ({ row, index, date: dateInputValue(row.date) || '9999-99-99' }))
    .sort((left, right) => left.date.localeCompare(right.date))
  const renderRow = (dueDate: typeof rows[0], dueIndex: number) => {
    const processed = isProcessedBillingDueDate(dueDate)
    const rowEditable = editingDueDates && !processed
    const removeButton = active && rowEditable && (
      <button type="button" className="billing-due-remove-row" aria-label={`Remove billing due date ${dueIndex + 1}`} onClick={event => {
        event.stopPropagation()
        removeDueRow(dueIndex)
      }}>×</button>
    )
    const rowClassName = [selected === dueIndex && 'billing-row-selected', processed && 'billing-due-processed'].filter(Boolean).join(' ')
    const copyCheckbox = editingDueDates && active && (
      <input
        type="checkbox"
        className="billing-due-copy-checkbox"
        aria-label={`Select billing due date ${dueIndex + 1} to copy`}
        checked={selected === dueIndex}
        onChange={event => setSelected(event.target.checked ? dueIndex : null)}
      />
    )
    const dueDateInput = (value: string, label: string, onChange: (value: string) => void) => rowEditable ? <input aria-label={label} type="date" value={dateInputValue(value)} onChange={event => onChange(event.target.value)} /> : value || '-'
    if (contractType.includes('time') || contractType.includes('t&m')) {
      return <tr key={`${contract.id}-${dueIndex}`} className={rowClassName}>
        <td>{copyCheckbox}{dueDateInput(dueDate.date, `Billing due date ${dueIndex + 1}`, value => updateDueRow(dueIndex, 'date', value))}</td>
        <td>{rowEditable && (dueDate.draftId || dueDate.processingStatus.trim().toLowerCase() === 'open') ? <div className="billing-due-usage-dropdown" onClick={event => event.stopPropagation()}><GlassDropdown ariaLabel={`Item usage ${dueIndex + 1}`} value={dueDate.itemUsage} options={itemUsageOptions} searchable={false} openBelow onChange={value => updateDueRow(dueIndex, 'itemUsage', value)} /></div> : itemUsageLabel(dueDate.itemUsage)}</td>
        <td className="billing-due-status-cell"><span className={`billing-status ${dueDate.processingStatus.toLowerCase().includes('complete') || dueDate.processingStatus.toLowerCase().includes('invoiced') ? 'completed' : dueDate.processingStatus.toLowerCase().includes('requested') ? 'in-progress' : 'open'}`}>{dueDate.processingStatus}</span></td>
        <td className="billing-due-amount-cell">{(rowEditable || (!dueDate.itemUsage && !Number(dueDate.amount))) ? <span className="billing-due-amount-editor"><input aria-label={`Amount ${dueIndex + 1}`} type="number" min="0" step="any" disabled={!rowEditable || !dueDate.draftId || !dueDate.itemUsage} value={dueDate.itemUsage || Number(dueDate.amount) ? dueDate.amount : ''} onChange={event => updateDueRow(dueIndex, 'amount', event.target.value)} /><span>{dueDate.currency || projectCurrency}</span></span> : billingMoney(dueDate.amount, projectCurrency)}{removeButton}</td>
      </tr>
    }
    if (contractType.includes('period')) {
      return <tr key={`${contract.id}-${dueIndex}`} className={rowClassName}>
        <td>{copyCheckbox}{dueDateInput(dueDate.date, `Billing due date ${dueIndex + 1}`, value => updateDueRow(dueIndex, 'date', value))}</td>
        <td>{rowEditable && (dueDate.draftId || dueDate.processingStatus.trim().toLowerCase() === 'open') ? <div className="billing-due-usage-dropdown" onClick={event => event.stopPropagation()}><GlassDropdown ariaLabel={`Item usage ${dueIndex + 1}`} value={dueDate.itemUsage} options={itemUsageOptions} searchable={false} openBelow onChange={value => updateDueRow(dueIndex, 'itemUsage', value)} /></div> : itemUsageLabel(dueDate.itemUsage)}</td>
        <td>{rowEditable ? <textarea aria-label={`Note ${dueIndex + 1}`} value={dueDate.note || ''} onChange={event => updateDueRow(dueIndex, 'note', event.target.value)} /> : dueDate.note || '-'}</td>
        <td className="billing-due-status-cell"><span className={`billing-status ${dueDate.processingStatus.toLowerCase().includes('complete') || dueDate.processingStatus.toLowerCase().includes('invoiced') ? 'completed' : dueDate.processingStatus.toLowerCase().includes('requested') ? 'in-progress' : 'open'}`}>{dueDate.processingStatus}</span></td>
        <td className="billing-due-amount-cell">{rowEditable ? <input aria-label={`Amount ${dueIndex + 1}`} type="number" min="0" step="any" value={dueDate.amount || ''} onChange={event => updateDueRow(dueIndex, 'amount', event.target.value)} /> : billingMoney(dueDate.amount, projectCurrency)}</td>
        <td>{dueDateInput(dueDate.serviceStart, `Service start ${dueIndex + 1}`, value => updateDueRow(dueIndex, 'serviceStart', value))}</td>
        <td>{dueDateInput(dueDate.serviceEnd, `Service end ${dueIndex + 1}`, value => updateDueRow(dueIndex, 'serviceEnd', value))}{removeButton}</td>
      </tr>
    }
    if (contractType.includes('fixed')) {
      return <tr key={`${contract.id}-${dueIndex}`} className={rowClassName}>
        <td>{copyCheckbox}{dueDateInput(dueDate.date, `Billing due date ${dueIndex + 1}`, value => updateDueRow(dueIndex, 'date', value))}</td>
        <td>{rowEditable && (dueDate.draftId || dueDate.processingStatus.trim().toLowerCase() === 'open') ? <div className="billing-due-usage-dropdown" onClick={event => event.stopPropagation()}><GlassDropdown ariaLabel={`Item usage ${dueIndex + 1}`} value={dueDate.itemUsage} options={itemUsageOptions} searchable={false} openBelow onChange={value => updateDueRow(dueIndex, 'itemUsage', value)} /></div> : itemUsageLabel(dueDate.itemUsage)}</td>
        <td>{rowEditable ? <textarea aria-label={`Note ${dueIndex + 1}`} value={dueDate.note || ''} onChange={event => updateDueRow(dueIndex, 'note', event.target.value)} /> : dueDate.note || '-'}</td>
        <td className="billing-due-status-cell"><span className={`billing-status ${dueDate.processingStatus.toLowerCase().includes('complete') || dueDate.processingStatus.toLowerCase().includes('invoiced') ? 'completed' : dueDate.processingStatus.toLowerCase().includes('requested') ? 'in-progress' : 'open'}`}>{dueDate.processingStatus}</span></td>
        <td className="billing-due-amount-cell">{rowEditable ? <input aria-label={`Amount ${dueIndex + 1}`} type="number" min="0" step="any" value={dueDate.amount || ''} onChange={event => updateDueRow(dueIndex, 'amount', event.target.value)} /> : billingMoney(dueDate.amount, projectCurrency)}{removeButton}</td>
      </tr>
    }
    if (contractType.includes('usage')) {
      return <tr key={`${contract.id}-${dueIndex}`} className={rowClassName}>
        <td>{copyCheckbox}{dueDateInput(dueDate.date, `Billing due date ${dueIndex + 1}`, value => updateDueRow(dueIndex, 'date', value))}</td>
        <td className="billing-due-status-cell"><span className={`billing-status ${dueDate.processingStatus.toLowerCase().includes('complete') || dueDate.processingStatus.toLowerCase().includes('invoiced') ? 'completed' : dueDate.processingStatus.toLowerCase().includes('requested') ? 'in-progress' : 'open'}`}>{dueDate.processingStatus}</span>{removeButton}</td>
      </tr>
    }
    return null
  }
  const payloadFor = (item: DueDateDraft): CreateBillingPlanRequest => ({ projectId, salesOrderId: contract.salesOrderId, billingType: item.billingType, workPackageId, customerPurchaseOrderDate: localIsoDate(), expectedNetAmount: item.amount || contract.amountToBill || '0', transactionCurrency: projectCurrency, salesOrderItem: contract.id || String(index + 1), underlyingPurchaseOrderItem: '', salesOrderItemText: contract.description || contract.contractType, billingPlanBillingDate: item.date, billingPlanAmount: item.amount || '0', billingPlanItemDescription: item.note, billingPlanItemUsage: item.itemUsage, billingPlanServiceStartDate: item.serviceStart, billingPlanServiceEndDate: item.serviceEnd })
  const openCreate = () => { window.dispatchEvent(new Event('billing-request-edit')); if (isDraft ? !contractType : !workPackageId) { setFeedback(isDraft ? 'Select a contract type in Billing first.' : 'This contract has no work package to bill.'); return }; const id = `due-${Date.now()}-${Math.random().toString(36).slice(2)}`; const newDraft: DueDateDraft = emptyDueDateDraft(); if (!isDraft) setPendingDueDates(current => [...current, { id, draft: newDraft }]); setRows(current => [...current, { date: '', itemUsage: '', note: '', processingStatus: 'Open', amount: '0', currency: projectCurrency, serviceStart: '', serviceEnd: '', draftId: id, billingType: 'fixed' }]) }
  const openCopy = () => { if (selected == null || !rows[selected]) return; window.dispatchEvent(new Event('billing-request-edit')); const row = rows[selected]; const id = `due-${Date.now()}-${Math.random().toString(36).slice(2)}`; const newDraft: DueDateDraft = { billingType: row.serviceStart || row.serviceEnd ? 'periodic' : 'fixed', date: dateInputValue(row.date), itemUsage: row.itemUsage || '', note: row.note || '', amount: row.amount || '', serviceStart: dateInputValue(row.serviceStart), serviceEnd: dateInputValue(row.serviceEnd) }; if (!isDraft) setPendingDueDates(current => [...current, { id, draft: newDraft }]); setRows(current => [...current, { date: newDraft.date, itemUsage: newDraft.itemUsage, note: newDraft.note, processingStatus: 'Open', amount: newDraft.amount || '0', currency: projectCurrency, serviceStart: newDraft.serviceStart, serviceEnd: newDraft.serviceEnd, draftId: id, billingType: newDraft.billingType }]) }
const bulkUpload = async (file?: File) => { if (!file) return; setWorking(true); setFeedback(''); try { const XLSX = await loadXlsx(); const book = XLSX.read(await file.arrayBuffer(), { type: 'array' }); const values = XLSX.utils.sheet_to_json<Array<string | number>>(book.Sheets[book.SheetNames[0]], { header: 1, defval: '' }); const drafts = values.slice(1).filter(row => row.some(value => String(value).trim())).map(row => ({ date: String(row[0] || ''), itemUsage: String(row[1] || ''), note: String(row[2] || ''), amount: String(row[3] || ''), serviceStart: String(row[4] || ''), serviceEnd: String(row[5] || ''), billingType: (['fixed', 'timeAndMaterials', 'periodic', 'usageBased'].includes(String(row[6])) ? String(row[6]) : 'fixed') as DueDateDraft['billingType'] })); if (drafts.some(item => !item.date || !workPackageId)) throw new Error(!workPackageId ? 'This contract has no work package to bill.' : 'Every billing due date needs a date.'); const pending = drafts.map(item => ({ id: `due-${Date.now()}-${Math.random().toString(36).slice(2)}`, draft: item })); setPendingDueDates(current => [...current, ...pending]); setRows(current => [...current, ...pending.map(({ id, draft: item }) => ({ date: item.date, itemUsage: item.itemUsage, note: item.note, processingStatus: 'Open', amount: item.amount || '0', currency: projectCurrency, serviceStart: item.serviceStart, serviceEnd: item.serviceEnd, draftId: id, billingType: item.billingType }))]); setBulkOpen(false); setFeedback(`${drafts.length} due date(s) added to the edit session. Save the project to send them to SAP.`) } catch (reason) { setFeedback(reason instanceof Error ? reason.message : reason instanceof ApiError ? reason.message : 'Unable to process the billing-plan spreadsheet.') } finally { setWorking(false) } }
  return <section className={`billing-contract-section${editingDueDates && active ? ' editing-due-dates' : ''}`}><div className="billing-contract-heading"><div className="billing-contract-summary">
    <h3>{showDueDateCount ? `Billing Due Dates (${rows.length})` : <>
      <span className="billing-contract-type">{contract.contractType}</span>{index + 1}. &nbsp;
      {contract.workPackages.filter(({ name, id }) => name || id).map(({ name, id }, packageIndex) => (
        <span key={id || packageIndex}>{packageIndex > 0 && ', '}{name}{id && <span className="billing-contract-package-id">{name ? ` (${id})` : id}</span>}</span>
      ))}
      {!contract.workPackages.some(({ name, id }) => name || id) && '-'}
    </>}</h3>
    {!showDueDateCount && <div className={`billing-contract-amounts${showPlanTotals ? '' : ' single-amount'}`}>
      <div className="billing-contract-amount">Amount to Be Billed: <span className="billing-contract-amount-value">{billingMoney(contract.amountToBill, billingCurrency)}</span></div>
      {showPlanTotals && <>
        <div className="billing-contract-amount">Billing Plan Amount: <span className="billing-contract-amount-value">{billingMoney(billingPlanAmount, billingCurrency)}</span></div>
        <div className="billing-contract-amount">Remaining Amount: <span className="billing-contract-amount-value">{billingMoney(numeric(contract.amountToBill) - billingPlanAmount, billingCurrency)}</span></div>
      </>}
    </div>}
  </div>{editingDueDates && <div className="billing-due-actions"><button type="button" onClick={openCopy} disabled={selected == null}><b aria-hidden="true">⧰</b>Copy</button><button type="button" className="create" onClick={openCreate}><b aria-hidden="true">＋</b>Create</button></div>}</div><DataTable headers={getTableHeaders()} headerClassNames={getHeaderClassNames()}>{rows.length ? sortedDueDates.map(({ row, index }) => renderRow(row, index)) : <tr><td colSpan={getTableHeaders().length} className="sap-empty-row-cell">{isDraft ? 'No billing due dates added.' : 'No billing due dates were returned for this contract.'}</td></tr>}</DataTable>{feedback && <p className="billing-action-feedback">{feedback}</p>}{bulkOpen && <div className="work-package-modal-backdrop"><div className="work-package-modal billing-due-modal"><div className="work-package-modal-header"><div><p className="work-package-step">Billing plan items</p><h2>Bulk upload due dates</h2></div><button className="text-button" onClick={() => setBulkOpen(false)}>Close</button></div><p className="bulk-upload-note">Upload Excel columns: Billing Due Date, Item Usage, Note, Amount, Service Start, Service End, Billing Type.</p><div className="bulk-upload-actions"><label className="primary">Choose Excel File<input type="file" accept=".xlsx,.xls" disabled={working} onChange={event => bulkUpload(event.target.files?.[0])} /></label></div>{feedback && <p className="billing-action-feedback">{feedback}</p>}<div className="form-actions"><button className="secondary" onClick={() => setBulkOpen(false)} disabled={working}>Cancel</button></div></div></div>}</section>
}
export function Approvals({ onMessage, responsibilities }: { onMessage: (state: DialogState) => void; responsibilities: ProjectWorkspaceResponse['responsibilities'] }) {
  const approvalRows = responsibilities
    .filter(item => item.roleId !== 'YP_RL_0001' && item.roleName.trim().toLowerCase() !== 'project manager')
    .slice(0, 4)
  const approvedRows = approvalRows.slice(0, 2)
  return <><div className="card approval-card"><h2>Approval hierarchy</h2><DataTable headers={['Level', 'Role', 'Approver', 'Status']}>{approvalRows.length ? approvalRows.map((item, index) => <tr key={`${item.roleId}-${item.workerId}-${index}`}><td>{index + 1}</td><td>{item.roleName || item.roleId || '-'}</td><td>{item.workerName || item.workerId || 'Unassigned'}</td><td><span className={`status ${index < 2 ? 'active' : 'open'}`}>{index < 2 ? 'Approved' : 'Not approved'}</span></td></tr>) : <tr><td colSpan={4} className="sap-empty-row-cell">No approval responsibilities were returned by SAP.</td></tr>}</DataTable><div className="form-actions"><button className="primary" onClick={() => onMessage({ type: 'warning', title: 'Submit for approval?', message: 'The workflow endpoint has not been supplied yet.', onConfirm: () => undefined })}>Submit for approval</button></div></div><div className="card approval-card approval-history"><h2>Approval History</h2><DataTable headers={['Level', 'Role', 'Approver', 'Action', 'Date / Time', 'Comments']}><tr><td>â€”</td><td>System</td><td>System</td><td>Project submitted</td><td>31/08/2026, 14:41:41</td><td>Project submitted for approval</td></tr>{approvedRows.map((item, index) => <tr key={`history-${item.roleId}-${item.workerId}-${index}`}><td>{index + 1}</td><td>{item.roleName || item.roleId || '-'}</td><td>{item.workerName || item.workerId || 'Unassigned'}</td><td>Approved</td><td>{`31/08/2026, 14:41:4${index + 2}`}</td><td>{`Approved at Level ${index + 1}`}</td></tr>)}</DataTable></div></>
}
