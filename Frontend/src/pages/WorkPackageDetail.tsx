import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { DialogState } from '../components/dialogs/Dialog'
import { ApiError } from '../config/api'
import { DataTable } from '../components/tables/DataTable'
import { SettingsIcon } from '../components/SettingsIcon'
import { isInternalProject, limitedMap, prioritizeDetails, projectService, type CreateDemandRequest as DemandRequest, type Option, type ProjectMasterData, type SapDemandDeleteKey, type WorkPackageDemandDetailsResponse } from '../services/projectService'
import type { SelectedWorkPackage } from './ProjectWorkspace'
import { formatMargin } from '../utils/formatMargin'
import { calculatedMargin, convertAmount as convertAmountWithRates, convertedMoneyWithRates, currencyCode, groupTeamRows, isBillable, plannedDemandCost, summarizeWorkPackageBudget, teamGroupKey, type ExchangeRateValue } from '../utils/workPackageBudget'
import { ProjectAttachments } from './ProjectAttachments'
import './ProjectWorkspace.css'

const settlementRuleBaseUrl = import.meta.env.VITE_SAP_SETTLEMENT_RULE_URL?.trim().split('#')[0] ||
  'https://my434938.s4hana.cloud.sap/ui'

function settlementRuleUrl(projectId: string, workPackageId: string) {
  const parameters = new URLSearchParams({
    CostAcctgSettlmtRuleDspMode: 'UPDA',
    ProjectInternalID: projectId,
    WBSElement: workPackageId,
    'sap-app-origin-hint': '',
  })
  return `${settlementRuleBaseUrl}#CostAccountingSettlementRule-maintain?${parameters}`
}

type DemandRateDraft = { amount: string; currency: string }
type CreateDemandRequest = DemandRequest & { savedTeamRevenueRate?: DemandRateDraft; revenueRateDraft?: DemandRateDraft; costRateDraft?: DemandRateDraft; standardCost?: { costPerHour: number | string | null; currency: string } }

type DemandType = CreateDemandRequest['type']
type DemandOptionType = 'team' | 'additional' | 'expense' | 'service'
const DemandExchangeRates = createContext<{ projectCurrency: string; rates: Record<string, ExchangeRateValue> }>({ projectCurrency: '', rates: {} })
type WorkspaceSaveRequest = { register: (save: () => Promise<boolean | void>) => void }
type WorkspaceDirtyRequest = { register: (check: () => boolean) => void }
const blank = (type: DemandType, workPackage?: SelectedWorkPackage | null): CreateDemandRequest => ({ projectId: workPackage?.projectId || '', workPackageId: workPackage?.id || '', workPackageName: workPackage?.name || '', workPackageType: workPackage?.type || '', type, resourceId: '', effort: '', skills: '', deliveryServiceOrg: '', expenseRevenue: '', billingControlCategory: workPackage?.type === 'service' ? 'Non-Billable' : 'Billable', workitem: '', expenseCost: '', currency: workPackage?.currency || '' })
const labels: Record<DemandType, string> = { team: 'Team', additional: 'Additional Resources', expense: 'Expenses' }
type DetailColumn = { key: string; label: string; optionLabel?: string }
const customerDemandColumnKeys = new Set(['revenuePerHour', 'revenuePerUnit', 'revenue', 'margin', 'billing'])

const internalDemandColumnWidths: Record<string, number> = {
  role: 13, type: 17, deliveryOrganization: 14, workItem: 10,
  effort: 7, staffedResource: 10, staffedEffort: 7, unit: 9, standardCost: 9,
  costPerHour: 10, costPerUnit: 12, cost: 12, billing: 13,
}

function demandColumnWidths(columns: DetailColumn[], widths: Record<string, string>, internal: boolean, fallback: string) {
  if (!internal) return columns.map(column => widths[column.key] || fallback)
  if (columns.some(column => column.key === 'expenseType')) {
    const expenseWidths: Record<string, string> = { expenseType: '230px', action: '32px' }
    return columns.map(column => expenseWidths[column.key] || 'auto')
  }
  const total = columns.reduce((sum, column) => sum + (internalDemandColumnWidths[column.key] || 0), 0)
  return columns.map(column => column.key === 'action'
    ? '32px'
    : `${100 * (internalDemandColumnWidths[column.key] || 0) / total}%`)
}

function useDetailColumns(columns: DetailColumn[]) {
  const signature = columns.map(column => column.key).join('|')
  const [visibleKeys, setVisibleKeys] = useState<string[]>(() => columns.map(column => column.key))
  const [orderedKeys, setOrderedKeys] = useState<string[]>(() => columns.map(column => column.key))
  const [modalOpen, setModalOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [draftVisible, setDraftVisible] = useState<string[]>([])
  const [draftOrder, setDraftOrder] = useState<string[]>([])
  useEffect(() => {
    const keys = signature ? signature.split('|') : []
    setVisibleKeys(keys)
    setOrderedKeys(keys)
  }, [signature])
  const orderedColumns = orderedKeys.map(key => columns.find(column => column.key === key)).filter((column): column is DetailColumn => Boolean(column))
  const shownColumns = orderedColumns.filter(column => visibleKeys.includes(column.key))
  const openSettings = () => { setDraftVisible([...visibleKeys]); setDraftOrder([...orderedKeys]); setSearch(''); setModalOpen(true) }
  const closeSettings = (save: boolean) => {
    if (save) { setVisibleKeys(draftVisible); setOrderedKeys(draftOrder) }
    setModalOpen(false)
  }
  const toggleDraft = (key: string) => setDraftVisible(current => current.includes(key) ? current.filter(item => item !== key) : [...current, key])
  const moveDraft = (from: string, to: string) => setDraftOrder(current => { const next = [...current]; const fromIndex = next.indexOf(from); const toIndex = next.indexOf(to); if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return current; next.splice(fromIndex, 1); next.splice(toIndex, 0, from); return next })
  const searched = draftOrder.map(key => columns.find(column => column.key === key)).filter((column): column is DetailColumn => column !== undefined && (column.optionLabel || column.label).toLowerCase().includes(search.trim().toLowerCase()))
  const settingsButton = <button type="button" className="billing-column-settings detail-column-settings app-settings-button" onClick={openSettings} aria-label={`Select and reorder ${columns.length ? 'table' : 'detail'} fields`} title="Table settings"><SettingsIcon /></button>
  const settingsDialog = modalOpen && typeof document !== 'undefined' && createPortal(<div className="column-modal-backdrop" role="presentation" onMouseDown={() => closeSettings(false)}><div className="column-modal billing-column-modal demand-column-modal" role="dialog" aria-modal="true" aria-label="Choose and order table columns" onMouseDown={event => event.stopPropagation()}><div className="column-modal-header"><h2>Columns</h2><button className="column-reset" type="button" onClick={() => { setDraftVisible(columns.map(column => column.key)); setDraftOrder(columns.map(column => column.key)); setSearch('') }}>Reset</button></div><div className="column-search"><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search columns" autoFocus /><svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18"><circle cx="10.8" cy="10.8" r="6.8" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="m16 16 4.2 4.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg></div><label className="column-select-all"><input type="checkbox" checked={draftVisible.length === columns.length} onChange={event => setDraftVisible(event.target.checked ? columns.map(column => column.key) : [])} /><strong>Select All</strong><span>Columns ({draftVisible.length}/{columns.length})</span></label><div className="column-list">{searched.map(column => <div className={`column-choice${draftVisible.includes(column.key) ? ' selected' : ''}`} key={column.key} draggable onDragStart={event => { event.dataTransfer.setData('text/plain', column.key); event.dataTransfer.effectAllowed = 'move' }} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); moveDraft(event.dataTransfer.getData('text/plain'), column.key) }}><label><input type="checkbox" checked={draftVisible.includes(column.key)} onChange={() => toggleDraft(column.key)} /><span>{column.optionLabel || column.label}</span></label></div>)}{!searched.length && <div className="column-empty">No matching columns</div>}</div><div className="column-modal-actions"><button className="primary" type="button" onClick={() => closeSettings(true)}>OK</button><button className="text-button" type="button" onClick={() => closeSettings(false)}>Cancel</button></div></div></div>, document.body)
  return { shownColumns, settingsButton, settingsDialog }
}
const roleNames: Record<string, string> = {
  T001: 'Resource-Time',
  T002: 'Sr Tech Architect',
  T003: 'Technical Architect',
  T004: 'Java FS Sr Developer',
  T005: 'Java Full Stack Lead',
  T006: 'Java Full Stack Dev',
  T007: 'App Architect',
  T008: 'Sr App Architect',
  T009: 'Slowflake Architect',
  T010: 'BigData Sr Developer',
  T011: 'BigData Lead Dev',
  T013: 'Technical Director',
}
const roleNameFor = (item: CreateDemandRequest) => {
  const code = String(item.roleName || item.resourceId || '').trim().toUpperCase()
  return roleNames[code] || item.roleName || item.resourceId || 'Resource-Time'
}

type StaffedResource = { id: string; name: string; effort: string; allocation?: string; billing?: string; assignmentPeriod?: string }

function allocateWholeEffort(total: number, members: CreateDemandRequest[]) {
  const wholeTotal = Math.round(total)
  const existingTotal = members.reduce((sum, member) => sum + Math.max(0, numeric(member.effort)), 0)
  const shares = members.map(member => existingTotal > 0
    ? Math.max(0, numeric(member.effort)) / existingTotal
    : 1 / Math.max(members.length, 1))
  const exact = shares.map(share => wholeTotal * share)
  const allocated = exact.map(Math.floor)
  let remainder = wholeTotal - allocated.reduce((sum, value) => sum + value, 0)
  const priority = exact.map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (let index = 0; index < remainder; index += 1) allocated[priority[index % priority.length].index] += 1
  return allocated
}

function allocatePositiveWholeEffort(total: number, members: CreateDemandRequest[]) {
  const wholeTotal = Math.round(total)
  if (!members.length || wholeTotal < members.length) return undefined
  const remainder = wholeTotal - members.length
  const existingTotal = members.reduce((sum, member) => sum + Math.max(0, numeric(member.effort)), 0)
  const shares = members.map(member => existingTotal > 0
    ? Math.max(0, numeric(member.effort)) / existingTotal
    : 1 / members.length)
  const exact = shares.map(share => remainder * share)
  const allocated = exact.map(value => 1 + Math.floor(value))
  let left = wholeTotal - allocated.reduce((sum, value) => sum + value, 0)
  const priority = exact.map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (let index = 0; index < left; index += 1) allocated[priority[index % priority.length].index] += 1
  return allocated
}

function groupAdditionalRows(items: CreateDemandRequest[]) {
  const groups = new Map<string, CreateDemandRequest>()
  for (const item of items) {
    const key = JSON.stringify([
      item.resourceId || item.roleName,
      item.deliveryServiceOrg || item.deliveryServiceOrgName,
      item.workitem || '',
      item.billingControlCategory?.toLowerCase().includes('non') ? 'Non-Billable' : 'Billable',
      item.currency,
    ])
    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, { ...item })
      continue
    }
    // SAP can return empty planning rows before the row with the saved rates.
    const rateSource = numeric(existing.effort) <= 0 && numeric(item.effort) > 0 ? item : existing
    groups.set(key, {
      ...existing,
      costPerHour: rateSource.costPerHour,
      revenuePerHour: rateSource.revenuePerHour,
      costCurrency: rateSource.costCurrency,
      revenueCurrency: rateSource.revenueCurrency,
      resourceDemandId: [existing.resourceDemandId, item.resourceDemandId].filter(Boolean).join('|') || undefined,
      sapDeleteKeys: [...(existing.sapDeleteKeys || []), ...(item.sapDeleteKeys || [])],
      effort: String(numeric(existing.effort) + numeric(item.effort)),
      expenseCost: String(numeric(existing.expenseCost) + numeric(item.expenseCost)),
      expenseRevenue: String(numeric(existing.expenseRevenue) + numeric(item.expenseRevenue)),
    })
  }
  return [...groups.values()]
}

function groupExpenseRows(items: CreateDemandRequest[]) {
  const groups = new Map<string, CreateDemandRequest>()
  for (const item of items) {
    const localCreateId = item.resourceDemandId?.split('|').find(id => id.startsWith('pending-create-') || id.startsWith('saved-local-')) || ''
    const key = JSON.stringify([
      item.resourceId || item.roleName,
      item.deliveryServiceOrg,
      item.billingControlCategory?.toLowerCase().includes('non') ? 'Non-Billable' : 'Billable',
      item.currency,
      localCreateId,
    ])
    const existing = groups.get(key)
    if (!existing) {
      groups.set(key, { ...item })
      continue
    }

    groups.set(key, {
      ...existing,
      resourceDemandId: [existing.resourceDemandId, item.resourceDemandId].filter(Boolean).join('|') || undefined,
      sapDeleteKeys: [...(existing.sapDeleteKeys || []), ...(item.sapDeleteKeys || [])],
      expenseCost: String(numeric(existing.expenseCost) + numeric(item.expenseCost)),
      expenseRevenue: String(numeric(existing.expenseRevenue) + numeric(item.expenseRevenue)),
    })
  }
  return [...groups.values()]
}

function EditableCell({ editable, value, onChange, type = 'text', step = 'any' }: { editable: boolean; value: string; onChange: (value: string) => void; type?: 'text' | 'number'; step?: number | 'any' }) {
  const displayValue = type === 'number' && value !== '' && Number.isFinite(Number(value)) ? String(Math.round(Number(value) * 100) / 100) : value
  return editable ? <input className="team-cell-input" type={type} step={type === 'number' ? step : undefined} value={displayValue} onChange={event => onChange(event.target.value)} /> : <>{displayValue ? type === 'number' ? formatNumber(Number(displayValue)) : displayValue : '-'}</>
}

function ExpenseAmountInput({ label, value, currency, onChange }: { label: string; value: string; currency: string; onChange: (value: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  return <span className="expense-money-edit">
    <input
      className="team-cell-input demand-money-input"
      type="text"
      inputMode="decimal"
      aria-label={label}
      value={draft ?? value}
      onBlur={() => setDraft(null)}
      onChange={event => {
        const next = event.target.value.replace(/[^0-9.-]/g, '')
        if (!/^-?\d*(\.\d*)?$/.test(next)) return
        setDraft(next)
        onChange(next)
      }}
    />
    <span className="expense-money-currency">{currency}</span>
  </span>
}

function DemandRateInput({ item, label, onChange, cost = false }: { item: CreateDemandRequest; label: string; cost?: boolean; onChange: (rate: DemandRateDraft | undefined) => void }) {
  const { projectCurrency, rates } = useContext(DemandExchangeRates)
  const amount = cost ? item.costPerHour : item.type === 'expense' ? item.expenseRevenue : item.savedTeamRevenueRate?.amount ?? item.revenuePerHour
  const storedCurrency = cost ? item.costCurrency : item.savedTeamRevenueRate?.currency || item.revenueCurrency
  const displayed = convertedMoney(numeric(amount), storedCurrency || item.currency, projectCurrency, rates, projectCurrency)
  const displayedAmount = String(Math.round(displayed.amount * 100) / 100)
  const draft = cost ? item.costRateDraft : item.revenueRateDraft
  const displayedDraft = draft && convertedMoney(numeric(draft.amount), draft.currency, projectCurrency, rates, projectCurrency)
  const currency = displayedDraft?.currency || displayed.currency
  const draftAmount = draft && displayedDraft && draft.currency !== displayedDraft.currency && draft.amount !== ''
    ? String(Math.round(displayedDraft.amount * 100) / 100)
    : draft?.amount
  return <span className="expense-money-edit demand-rate-edit">
    <input
      aria-label={label}
      className="team-cell-input demand-money-input"
      type="number"
      min="0"
      step="any"
      value={draftAmount ?? displayedAmount}
      onChange={event => {
        const value = event.target.value
        onChange(value !== '' && Number(value) === Number(displayedAmount) && currency === displayed.currency && (!cost || Boolean(amount)) ? undefined : { amount: value, currency })
      }}
    />
    <span className="expense-money-currency">{currency}</span>
  </span>
}

function WorkItemPicker({ editable, value, options, onChange }: { editable: boolean; value: string; options: WorkPackageDemandDetailsResponse['workItems']; onChange: (value: string) => void }) {
  const choices = [...new Map(options.filter(item => item.workItem && item.workItem !== 'USR1').map(item => [item.workItem, item])).values()]
  const selected = choices.find(item => item.workItem === value)
  if (!editable) return <>{selected?.workItemName?.trim() || '-'}</>
  return <SearchableTableDropdown
    value={value}
    options={[
      { value: '', label: 'Select work item' },
      ...choices.map(item => ({
        value: item.workItem,
        label: item.workItemName?.trim() ? `${item.workItem} - ${item.workItemName.trim()}` : item.workItem,
      })),
    ]}
    placeholder="Select work item"
    searchPlaceholder="Search work items..."
    emptyMessage="No work items found"
    onChange={onChange}
  />
}



function SearchableTableDropdown({ value, options, placeholder, searchPlaceholder, emptyMessage, onChange, onOpen, panelWidth, disabled = false }: { value: string; options: Array<{ value: string; label: string }>; placeholder: string; searchPlaceholder: string; emptyMessage: ReactNode; onChange: (value: string) => void; onOpen?: () => void; panelWidth?: number; disabled?: boolean }) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [panelStyle, setPanelStyle] = useState<CSSProperties>({})
  const selected = options.find(option => option.value === value)
  const query = search.trim().toLowerCase()
  const filteredOptions = options.filter(option => !query || option.value.toLowerCase().includes(query) || option.label.toLowerCase().includes(query))

  useEffect(() => {
    if (!open) return
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !panelRef.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('mousedown', closeOnOutsideClick)
    return () => document.removeEventListener('mousedown', closeOnOutsideClick)
  }, [open])

  useLayoutEffect(() => {
    if (!open) return
    const positionPanel = () => {
      const rect = rootRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(Math.max(rect.width, panelWidth || 220), window.innerWidth - 16)
      const left = Math.min(rect.left, window.innerWidth - width - 8)
      const availableBelow = window.innerHeight - rect.bottom
      const opensUpward = availableBelow < 280 && rect.top > availableBelow
      setPanelStyle({
        position: 'fixed',
        width,
        left: Math.max(8, left),
        top: opensUpward ? undefined : rect.bottom + 4,
        bottom: opensUpward ? window.innerHeight - rect.top + 4 : undefined,
      })
    }
    positionPanel()
    searchInputRef.current?.focus({ preventScroll: true })
    window.addEventListener('resize', positionPanel)
    window.addEventListener('scroll', positionPanel, true)
    return () => {
      window.removeEventListener('resize', positionPanel)
      window.removeEventListener('scroll', positionPanel, true)
    }
  }, [open, panelWidth])

  return <>
    <div className={`role-search-dropdown${open ? ' open' : ''}`} ref={rootRef}>
      <button type="button" className="role-search-trigger" disabled={disabled} onClick={() => { if (!open) onOpen?.(); setOpen(!open); setSearch('') }} aria-haspopup="listbox" aria-expanded={open}>
        <span title={selected?.label}>{selected?.label || placeholder}</span><span className="role-search-trigger-arrow" aria-hidden="true" />
      </button>
    </div>
    {open && createPortal(<div className="role-search-panel" role="listbox" ref={panelRef} style={panelStyle}>
      <input ref={searchInputRef} type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder={searchPlaceholder} aria-label={searchPlaceholder} />
      <div className="role-search-options">
        {filteredOptions.map(option => <button key={option.value} type="button" className={option.value === value ? 'active' : ''} onClick={() => { onChange(option.value); setOpen(false) }}>{option.label}</button>)}
        {!filteredOptions.length && <span className="role-search-empty">{emptyMessage}</span>}
      </div>
    </div>, document.body)}
  </>
}

function RoleSelect({ editable, item, options, onChange, onOpen }: { editable: boolean; item: CreateDemandRequest; options: Option[]; onChange: (code: string) => void; onOpen: () => void }) {
  const rawValue = String(item.roleName || item.resourceId || '').trim()
  const availableOptions = options.length ? options : Object.entries(roleNames).map(([code, name]) => ({ code, name }))
  const selected = availableOptions.find(option => option.code === rawValue || option.name.toLowerCase() === rawValue.toLowerCase())
  if (!editable) return <>{selected?.name || roleNameFor(item)}</>
  return <SearchableTableDropdown value={selected?.code || rawValue} onChange={onChange} onOpen={onOpen} placeholder="Select role" searchPlaceholder="Search roles..." emptyMessage="No matching roles" options={availableOptions.map(option => ({ value: option.code, label: option.name }))} />
}

function DeliveryOrganizationSelect({ editable, value, options, onOpen, onChange }: { editable: boolean; value: string; options: Array<{ code: string; name: string }>; onOpen: () => void; onChange: (value: string) => void }) {
  const selected = options.find(option => option.code === value)
  if (!editable) return <>{selected?.name || value || '-'}</>
  return <SearchableTableDropdown onOpen={onOpen} value={value} onChange={onChange} placeholder="Select organization" searchPlaceholder="Search organizations..." emptyMessage="No matching organizations" panelWidth={230} options={options.map(option => ({ value: option.code, label: option.name || option.code }))} />
}

type WorkPackageFunction = Awaited<ReturnType<typeof projectService.getWorkPackageFunctions>>[number]

function BlockedFunctionsDialog({ functions, selected, mode, editable, onEdit, onSave, onClose }: {
  functions: WorkPackageFunction[]
  selected: string[]
  mode: 'summary' | 'edit'
  editable: boolean
  onEdit: () => void
  onSave: (ids: string[]) => void
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [checked, setChecked] = useState(selected)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  const picking = mode === 'edit'
  const rows = picking ? functions : functions.filter(item => selected.includes(item.id))
  return <dialog ref={dialog} className="work-package-functions-dialog" aria-labelledby="work-package-functions-title"
    onCancel={event => { event.preventDefault(); onClose() }}>
    <h3 id="work-package-functions-title">{picking ? 'Block Functions' : 'Blocked Functions'}</h3>
    {picking && <div className="work-package-functions-tools">
      <span aria-live="polite">Selected: {checked.length}</span>
      <button type="button" className="work-package-functions-link" onClick={() => setChecked(functions.map(item => item.id))}>Select All</button>
      <button type="button" className="work-package-functions-link" onClick={() => setChecked([])}>Clear</button>
    </div>}
    <ul>
      {rows.map(item => <li key={item.id}>
        {picking ? <label>
          <input type="checkbox" checked={checked.includes(item.id)} onChange={event => {
            const blocked = event.target.checked
            setChecked(current => blocked ? [...current, item.id] : current.filter(id => id !== item.id))
          }} />
          {item.name}
        </label> : <span>{item.name}</span>}
      </li>)}
    </ul>
    <footer>
      {picking
        ? <button type="button" className="primary" onClick={() => onSave(checked)}>Save</button>
        : editable && <button type="button" className="primary" onClick={onEdit}>Edit</button>}
      <button type="button" className="secondary" onClick={onClose}>{picking ? 'Cancel' : 'Close'}</button>
    </footer>
  </dialog>
}

export function WorkPackageDetail({ selectedWorkPackage, onBack, onMessage, editingMode = false, assignedWorkItemsDraft }: { selectedWorkPackage: SelectedWorkPackage | null; onBack: () => void; onMessage: (state: DialogState) => void; editingMode?: boolean; assignedWorkItemsDraft?: WorkPackageDemandDetailsResponse['workItems'] }) {
  const [openType, setOpenType] = useState<DemandType | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [items, setItems] = useState<Record<DemandType, CreateDemandRequest[]>>({ team: [], additional: [], expense: [] })
  const [exchangeRatesLoading, setExchangeRatesLoading] = useState(false)
  const [exchangeRates, setExchangeRates] = useState<Record<string, ExchangeRateValue>>({})
  const [rowsFor, setRowsFor] = useState<string | null>(null)
  const [serviceReady, setServiceReady] = useState(false)
  const [loading, setLoading] = useState(Boolean(selectedWorkPackage))
  const [loadError, setLoadError] = useState('')
  const [expensesAvailable, setExpensesAvailable] = useState(true)
  const [serviceDetails, setServiceDetails] = useState<WorkPackageDemandDetailsResponse['serviceDetails']>(null)
  const [serviceRate, setServiceRate] = useState<{ key: string; amount: number; currency: string; unit: string } | null>(null)
  const [serviceRateDraft, setServiceRateDraft] = useState<{ key: string; amount: string } | null>(null)
  const [servicePricingProject, setServicePricingProject] = useState<{ companyCode: string; organization: string; customerCode: string } | null>(null)
  const [serviceUnits, setServiceUnits] = useState<Option[]>([])
  const [serviceUnitId, setServiceUnitId] = useState(selectedWorkPackage?.unitId || '')
  const [originalServiceUnitId, setOriginalServiceUnitId] = useState(selectedWorkPackage?.unitId || '')
  const [serviceQuantity, setServiceQuantity] = useState(String(selectedWorkPackage?.unitQuantity || ''))
  const [originalServiceQuantity, setOriginalServiceQuantity] = useState(String(selectedWorkPackage?.unitQuantity || ''))
  const [editing, setEditing] = useState(false)
  const [packageFunctions, setPackageFunctions] = useState<WorkPackageFunction[]>([])
  const [blockedFunctionsDraft, setBlockedFunctionsDraft] = useState<string[] | null>(null)
  const [functionsDialog, setFunctionsDialog] = useState<'summary' | 'edit' | null>(null)
  const [functionsStatus, setFunctionsStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [functionsReload, setFunctionsReload] = useState(0)
  const functionsProjectId = selectedWorkPackage?.projectId
  const functionsPackageId = selectedWorkPackage?.id
  const blockedFunctionIds = blockedFunctionsDraft ?? packageFunctions.filter(item => item.blocked).map(item => item.id)

  useEffect(() => {
    setPackageFunctions([])
    setBlockedFunctionsDraft(null)
    setFunctionsDialog(null)
    setFunctionsStatus('loading')
    if (!functionsProjectId || !functionsPackageId) return
    const controller = new AbortController()
    projectService.getWorkPackageFunctions(functionsProjectId, functionsPackageId, controller.signal)
      .then(rows => {
        if (controller.signal.aborted) return
        setPackageFunctions(rows)
        setFunctionsStatus('ready')
      })
      .catch(() => {
        if (!controller.signal.aborted) setFunctionsStatus('error')
      })
    return () => controller.abort()
  }, [functionsProjectId, functionsPackageId, functionsReload])
  const [saving, setSaving] = useState(false)
  const [recalculating, setRecalculating] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [description, setDescription] = useState(selectedWorkPackage?.description || '')
  const [originalDescription, setOriginalDescription] = useState(selectedWorkPackage?.description || '')
  const [editSnapshot, setEditSnapshot] = useState<Record<DemandType, CreateDemandRequest[]> | null>(null)
  const [deliveryOrganizationDivisions, setDeliveryOrganizationDivisions] = useState<NonNullable<ProjectMasterData['deliveryOrganizationDivisions']>>([])
  const [deliveryOrganizations, setDeliveryOrganizations] = useState<Array<{ code: string; name: string }>>([])
  const projectPricingOrg = servicePricingProject?.organization || ''
  const servicePricingCompany = servicePricingProject?.companyCode || ''
  const servicePricingCustomer = servicePricingProject?.customerCode || ''
  const servicePricingOrg = deliveryOrganizations.find(option => option.name === projectPricingOrg)?.code
    || (/^[a-z0-9_-]+$/i.test(projectPricingOrg) ? projectPricingOrg : '')
  const serviceRateKey = JSON.stringify([selectedWorkPackage?.id, serviceUnitId, servicePricingOrg, servicePricingCompany, servicePricingCustomer])
  const activeServiceRate = serviceRate?.key === serviceRateKey ? serviceRate : null
  const editedServiceRate = serviceRateDraft?.key === serviceRateKey ? serviceRateDraft.amount : undefined
  const [teamRoles, setTeamRoles] = useState<Option[]>([])
  const [additionalResourceTypes, setAdditionalResourceTypes] = useState<Option[]>([])
  const refreshMasterOptions = () => {
    void projectService.getMasterData(true).then(data => {
      setDeliveryOrganizationDivisions(data.deliveryOrganizationDivisions || [])
      setDeliveryOrganizations(data.orgIds || [])
      setExpenseTypes(data.expenseTypes || [])
      setServiceUnits(data.serviceUnits || [])
    }).catch(() => {
      onMessage({ type: 'error', title: 'Refresh failed', message: 'Unable to refresh master data from SAP.' })
    })
  }
  const demandOptionsRequest = useRef<Record<DemandOptionType, number>>({ team: 0, additional: 0, expense: 0, service: 0 })
  const refreshedDemandOptions = useRef<Record<DemandOptionType, boolean>>({ team: false, additional: false, expense: false, service: false })
  const refreshDemandOptions = async (type: DemandOptionType) => {
    const requestId = ++demandOptionsRequest.current[type]
    try {
      const options = await projectService.getDemandOptions(type)
      if (requestId !== demandOptionsRequest.current[type]) return
      refreshedDemandOptions.current[type] = true
      if (type === 'team') setTeamRoles(options)
      else if (type === 'additional') setAdditionalResourceTypes(options)
      else if (type === 'expense') setExpenseTypes(options)
      else setServiceUnits(options)
    } catch {
      if (requestId !== demandOptionsRequest.current[type]) return
      onMessage({ type: 'error', title: 'Demand options refresh failed', message: 'Unable to refresh demand options from SAP.' })
    }
  }
  const [expenseTypes, setExpenseTypes] = useState<Option[]>([])
  const [workItems, setWorkItems] = useState<WorkPackageDemandDetailsResponse['workItems']>([])
  const visibleWorkItems = assignedWorkItemsDraft ?? workItems
  const rowKey = JSON.stringify([selectedWorkPackage?.projectId, selectedWorkPackage?.id, reloadTick])
  const [emergencyFor, setEmergencyFor] = useState<string | null>(null)
  const requiresServiceRate = Boolean(selectedWorkPackage?.type === 'service' && serviceUnitId &&
    servicePricingCompany && servicePricingOrg && servicePricingCustomer)
  const ratesReady = !loading && rowsFor === rowKey && (!requiresServiceRate || serviceReady)
  const rowsLoading = !loadError && (rowsFor !== rowKey || (!editing && !ratesReady && emergencyFor !== rowKey))
  const loadedWorkPackageId = useRef<string | null>(null)
  // The workspace delays row navigation for text selection. Count that time too.
  const openingRow = useRef<{ label: string; at: number } | null>(null)
  useEffect(() => {
    const remember = (event: MouseEvent | KeyboardEvent) => {
      if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return
      const row = event.target instanceof Element && event.target.closest('.work-package-row')
      if (row) openingRow.current = { label: row.getAttribute('aria-label') || '', at: event.timeStamp }
    }
    document.addEventListener('click', remember, true)
    document.addEventListener('keydown', remember, true)
    return () => {
      document.removeEventListener('click', remember, true)
      document.removeEventListener('keydown', remember, true)
    }
  }, [])
  const exchangeRateRequestKey = useRef('')
  const draftWorkItemsByPackage = useRef(new Map<string, WorkPackageDemandDetailsResponse['workItems']>())
  const [draftWorkPackage, setDraftWorkPackage] = useState<SelectedWorkPackage | null>(null)
  const editingRef = useRef(editing)
  const startEditingRef = useRef<() => void>(() => undefined)
  const discardEditingRef = useRef<() => void>(() => undefined)
  const saveEditingRef = useRef<() => Promise<boolean>>(async () => false)
  editingRef.current = editing
  const projectCurrency = currencyCode(selectedWorkPackage?.currency)
  const sourceCurrencies = [...new Set([
    ...items.team.flatMap(item => [item.savedTeamRevenueRate?.currency,item.costCurrency || item.currency, item.revenueCurrency || item.currency, item.standardCost?.currency]),
    ...items.additional.flatMap(item => [item.costCurrency || item.currency, item.revenueCurrency || item.currency, item.standardCost?.currency]),
    ...items.expense.flatMap(item => [item.costCurrency || item.currency, item.revenueCurrency || item.currency]),
    serviceDetails?.currency,
    activeServiceRate?.currency,
  ].map(currencyCode).filter((code): code is string => Boolean(code) && code !== projectCurrency))].sort()
  const exchangeRateRequestKeyValue = `${projectCurrency}|${sourceCurrencies.join(',')}`
  useEffect(() => {
    if (!projectCurrency || exchangeRateRequestKey.current === exchangeRateRequestKeyValue) return
    exchangeRateRequestKey.current = exchangeRateRequestKeyValue
    activeProjectCurrency = projectCurrency
    let cancelled = false
    if (!sourceCurrencies.length) {
      setExchangeRates({})
      setExchangeRatesLoading(false)
      activeExchangeRates = {}
      return
    }
    setExchangeRatesLoading(true)
    projectService.getCurrencyExchangeRates(projectCurrency, sourceCurrencies)
      .then(result => {
        if (cancelled) return
        const rates = Object.fromEntries(result.rates.map(rate => [currencyCode(rate.sourceCurrency), { rate: Number(rate.exchangeRate), quotation: rate.quotation }]))
        activeExchangeRates = rates
        setExchangeRates(rates)
      })
      .catch(error => {
        if (cancelled) return
        console.warn('SAP currency exchange-rate lookup failed', error)
        activeExchangeRates = {}
        setExchangeRates({})
      })
      .finally(() => { if (!cancelled) setExchangeRatesLoading(false) })
    return () => { cancelled = true }
  }, [exchangeRateRequestKeyValue, projectCurrency])
  const created = async (item: CreateDemandRequest) => {
    const rowId = `pending-create-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const draft = {
      ...item,
      currency: projectCurrency || item.currency,
      costCurrency: item.costCurrency || item.currency || projectCurrency,
      revenueCurrency: item.revenueCurrency || item.currency || projectCurrency,
    }
    let prepared = draft.type === 'team' ? withDefaultBillingCategory(draft) : draft
    if (prepared.resourceId && prepared.deliveryServiceOrg && selectedWorkPackage) {
      const costLookup = projectService.getDemandCostRate({
        includeStandardCost: prepared.type !== 'expense',
        projectId: selectedWorkPackage.projectId,
        workPackageStartDate: selectedWorkPackage.startDate,
        workPackageEndDate: selectedWorkPackage.endDate,
        workPackageId: selectedWorkPackage.id,
        wbsElementExternalID: selectedWorkPackage.wbsElementExternalID,
        workItem: prepared.workitem,
        activityType: prepared.resourceId,
        deliveryServiceOrg: prepared.deliveryServiceOrg,
        companyCode: selectedWorkPackage.companyCode,
        intercompanyOnly: prepared.type === 'expense',
      })
      const revenueLookup = prepared.type === 'expense' || (prepared.type === 'team' && !isBillable(prepared))
        ? Promise.resolve(null)
        : projectService.recalculateDemandRevenueRates({
          projectId: selectedWorkPackage.projectId,
          workPackageStartDate: selectedWorkPackage.startDate,
          workPackageEndDate: selectedWorkPackage.endDate,
          customer: selectedWorkPackage.customerCode || '',
          salesOrganization: selectedWorkPackage.companyCode?.trim(),
          rows: [{ type: prepared.type, material: prepared.resourceId, deliveryServiceOrg: prepared.deliveryServiceOrg || '', workItem: prepared.workitem || '', workPackage: selectedWorkPackage.id }],
        })
      const [costResult, revenueResult] = await Promise.allSettled([costLookup, revenueLookup])
      if (costResult.status === 'fulfilled') prepared.standardCost = costResult.value?.standardCost
      if (costResult.status === 'fulfilled' && costResult.value?.costPerHour != null) {
        const costRate = costResult.value
        prepared = { ...prepared, costPerHour: String(costRate.costPerHour), costCurrency: costRate.currency || prepared.costCurrency || prepared.currency, expenseCost: String(Number(costRate.costPerHour) * (prepared.type === 'expense' ? 1 : Number(prepared.effort || 0))) }
      } else if (costResult.status === 'rejected') {
        console.warn('Demand cost rate lookup failed', costResult.reason)
      }
      if (prepared.type === 'team' && !isBillable(prepared)) {
        prepared = { ...prepared, revenuePerHour: '0', revenueCurrency: prepared.revenueCurrency || prepared.currency, expenseRevenue: '0' }
      } else if (revenueResult.status === 'fulfilled' && revenueResult.value) {
        const revenueRate = revenueResult.value.rates[0]
        if (revenueRate) {
          const revenuePerHour = String(revenueRate.rate)
          prepared = { ...prepared, revenuePerHour, revenueCurrency: revenueRate.currency || prepared.revenueCurrency || prepared.currency, expenseRevenue: String(revenueRate.rate * numeric(prepared.effort)) }
        }
      } else if (revenueResult.status === 'rejected') {
        console.warn('Demand revenue rate lookup failed', revenueResult.reason)
      }
    }
    const savedItem = withDefaultBillingCategory({ ...prepared, resourceDemandId: rowId })
    setItems(current => {
      const next = [...current[item.type], savedItem]
      return { ...current, [item.type]: next }
    })
  }
  const updateDemand = (type: DemandType, index: number, item: CreateDemandRequest) => setItems(current => {
    const next = current[type].map((existing, itemIndex) => itemIndex === index ? item : existing)
    return { ...current, [type]: next }
  })
	const replaceDemands = (type: DemandType, nextItems: CreateDemandRequest[]) => {
		if ((type !== 'team' && type !== 'additional') || !selectedWorkPackage) {
			setItems(current => ({ ...current, [type]: nextItems }))
			return
		}
		const previousItems = items[type]
		const changed = nextItems.flatMap((item, index) => {
			const previous = previousItems[index]
			if (!previous || (previous.resourceId === item.resourceId && previous.deliveryServiceOrg === item.deliveryServiceOrg && previous.workitem === item.workitem)) return []
			return [{ item, index }]
		})
		const changedIndexes = new Set(changed.map(({ index }) => index))
		const refreshedItems = nextItems.map((item, index) => changedIndexes.has(index)
			? { ...item, standardCost: undefined, costRateDraft: undefined, costPerHour: '', costCurrency: '', expenseCost: '0' }
			: item)
		setItems(current => ({ ...current, [type]: refreshedItems }))
		void limitedMap(changed, async ({ item, index }) => {
			const activityType = String(item.resourceId || '').trim()
			const deliveryServiceOrg = String(item.deliveryServiceOrg || '').trim()
			const companyCode = String(selectedWorkPackage.companyCode || '').trim()
			if (!activityType || !deliveryServiceOrg) return
			try {
				const [costResult, revenueResult] = await Promise.allSettled([
					projectService.getDemandCostRate({
						includeStandardCost: true,
						projectId: selectedWorkPackage.projectId,
						workPackageStartDate: selectedWorkPackage.startDate,
						workPackageEndDate: selectedWorkPackage.endDate,
						workPackageId: selectedWorkPackage.id,
						wbsElementExternalID: selectedWorkPackage.wbsElementExternalID,
						workItem: item.workitem,
						activityType,
						deliveryServiceOrg,
						companyCode,
					}),
					type === 'team' && !isBillable(item)
						? Promise.resolve(null)
						: projectService.recalculateDemandRevenueRates({
							projectId: selectedWorkPackage.projectId,
							workPackageStartDate: selectedWorkPackage.startDate,
							workPackageEndDate: selectedWorkPackage.endDate,
							customer: selectedWorkPackage.customerCode || '',
							salesOrganization: selectedWorkPackage.companyCode?.trim(),
							rows: [{ type, material: activityType, deliveryServiceOrg, workItem: item.workitem || '', workPackage: selectedWorkPackage.id }],
						}),
				])
				setItems(current => {
					const currentItem = current[type][index]
					if (!currentItem || currentItem.resourceId !== item.resourceId || currentItem.deliveryServiceOrg !== item.deliveryServiceOrg || currentItem.workitem !== item.workitem) return current
					const sectionItems = [...current[type]]
					let refreshedItem = currentItem
					if (costResult.status === 'fulfilled') {
						const rate = costResult.value
						refreshedItem = rate?.costPerHour == null
							? { ...refreshedItem, standardCost: rate?.standardCost, costRateDraft: undefined, costPerHour: '', costCurrency: '', expenseCost: '0' }
							: { ...refreshedItem, standardCost: rate.standardCost, costPerHour: String(rate.costPerHour), costCurrency: rate.currency || refreshedItem.costCurrency || refreshedItem.currency, expenseCost: String(Number(rate.costPerHour) * numeric(refreshedItem.effort)) }
					}
					if (type === 'team' && !isBillable(item)) {
						refreshedItem = { ...refreshedItem, revenuePerHour: '0', expenseRevenue: '0' }
					} else if (revenueResult.status === 'fulfilled') {
						const rate = revenueResult.value?.rates[0]
						if (rate) refreshedItem = { ...refreshedItem, revenuePerHour: String(rate.rate), revenueCurrency: rate.currency || refreshedItem.revenueCurrency || refreshedItem.currency, expenseRevenue: String(rate.rate * numeric(refreshedItem.effort)) }
					}
					sectionItems[index] = refreshedItem
					return { ...current, [type]: sectionItems }
				})
			} catch (error) {
				console.warn('SAP demand cost-rate refresh failed', error)
			}
		})
	}
  useEffect(() => {
    projectService.getMasterData().then(data => { setDeliveryOrganizationDivisions(data.deliveryOrganizationDivisions || []); setDeliveryOrganizations(data.orgIds || []); if (!refreshedDemandOptions.current.team) setTeamRoles(data.teamRoles || []); if (!refreshedDemandOptions.current.additional) setAdditionalResourceTypes(data.additionalResourceTypes || []); if (!refreshedDemandOptions.current.expense) setExpenseTypes(data.expenseTypes || []); if (!refreshedDemandOptions.current.service) setServiceUnits(data.serviceUnits || []) }).catch(() => { setDeliveryOrganizationDivisions([]); setDeliveryOrganizations([]); setTeamRoles([]); setAdditionalResourceTypes([]); setExpenseTypes([]); setServiceUnits([]) })
  }, [])
  useEffect(() => {
    if (!selectedWorkPackage) return
    if (loadedWorkPackageId.current === selectedWorkPackage.id) return
    const opening = openingRow.current
    openingRow.current = null
    const openedAt = opening?.label.endsWith(', ' + selectedWorkPackage.id) ? opening.at : performance.now()
    let fallback: (() => void) | undefined
    let expired = false
    setEmergencyFor(null)
    const revealTimer = window.setTimeout(() => {
      if (cancelled) return
      expired = true
      setEmergencyFor(rowKey)
      if (fallback) fallback()
      else {
        setItems({ team: [], additional: [], expense: [] })
        setLoadError('Unable to load this work package data from SAP.')
      }
    }, Math.max(0, openedAt + 15000 - performance.now()))
    loadedWorkPackageId.current = null
    setEditing(false)
    setEditSnapshot(null)
    setDescription(selectedWorkPackage.description || '')
    setOriginalDescription(selectedWorkPackage.description || '')
    setServicePricingProject(null)
    setServiceRate(null)
    setServiceRateDraft(null)
    let cancelled = false
    setRowsFor(null)
    setServiceReady(false)
    const release = prioritizeDetails()
    const controller = new AbortController()
    setLoading(true)
    setLoadError('')
    setServiceDetails(null)
    setWorkItems([])
    const workspaceRead = projectService.getDetailWorkspace(selectedWorkPackage.projectId, controller.signal).catch(() => null)
    projectService.getWorkPackageDemandDetails(selectedWorkPackage, controller.signal, true)
      .then(async data => {
        if (cancelled) return
        const showRows = (demands: CreateDemandRequest[]) => {
          setItems({
            team: demands.filter(item => item.type === 'team').map(item => withDefaultBillingCategory({ ...item, currency: selectedWorkPackage.currency, costCurrency: item.costCurrency || item.currency || selectedWorkPackage.currency, revenueCurrency: item.revenueCurrency || item.currency || selectedWorkPackage.currency, staffedResources: item.staffedResources?.map(resource => ({ ...resource, assignmentPeriod: `${selectedWorkPackage.startDate || '-'} - ${selectedWorkPackage.endDate || '-'}` })) })),
            additional: demands.filter(item => item.type === 'additional').map(item => withDefaultBillingCategory({ ...item, currency: selectedWorkPackage.currency, costCurrency: item.costCurrency || item.currency || selectedWorkPackage.currency, revenueCurrency: item.revenueCurrency || item.currency || selectedWorkPackage.currency })),
            expense: demands.filter(item => item.type === 'expense').map(item => withDefaultBillingCategory({ ...item, currency: selectedWorkPackage.currency, costCurrency: item.costCurrency || item.currency || selectedWorkPackage.currency, revenueCurrency: item.revenueCurrency || item.currency || selectedWorkPackage.currency })),
          })
        }
        fallback = () => {
          setLoadError('')
          showRows(data.team.map(restoreAdditionalResourceRates))
          setRowsFor(rowKey)
        }
        if (expired) fallback()
        setExpensesAvailable(data.expensesAvailable)
        setWorkItems(draftWorkItemsByPackage.current.get(selectedWorkPackage.id) || data.workItems || [])
        const workspace = await workspaceRead
        if (cancelled) return
        const currentWorkPackage = workspace?.workPackages.find(item => item.id === selectedWorkPackage.id)
        const packageContext = {
          ...selectedWorkPackage,
          startDate: currentWorkPackage?.startDate || selectedWorkPackage.startDate,
          endDate: currentWorkPackage?.endDate || selectedWorkPackage.endDate,
          customerCode: workspace?.project.customerCode.trim() || selectedWorkPackage.customerCode,
        }
        let rateFailed = false
        const failed = () => { rateFailed = true }
        const [costedDemands, savedRates] = data.team.length ? await Promise.all([
          loadStandardCosts(data.team, packageContext, failed, true),
          loadSavedTeamRevenueRates(data.team, packageContext, failed),
        ]) : [[], []]
        const demands = costedDemands.map((item, index) => ({ ...item, savedTeamRevenueRate: savedRates[index] }))
        if (cancelled) return
        const currentDescription = currentWorkPackage?.description ?? selectedWorkPackage.description ?? ''
        setDescription(currentDescription)
        setOriginalDescription(currentDescription)
        // A service price can still be pending. Never replace settled rows with a preview.
        if (selectedWorkPackage.type !== 'service' || rateFailed) window.clearTimeout(revealTimer)
        if (rateFailed) setEmergencyFor(rowKey)
        fallback = () => {}
        setLoadError('')
        showRows(demands)
        setRowsFor(rowKey)
        setExpensesAvailable(data.expensesAvailable)
        setServiceDetails(data.serviceDetails ?? null)
        setServicePricingProject(workspace ? {
          companyCode: workspace.project.contractingCompanyCode.trim(),
          organization: workspace.project.orgId.trim(),
          customerCode: workspace.project.customerCode.trim(),
        } : null)
        const loadedServiceUnitId = currentWorkPackage?.unitId || selectedWorkPackage.unitId || ''
        const loadedServiceQuantity = String(currentWorkPackage?.unitQuantity ?? selectedWorkPackage.unitQuantity ?? data.serviceDetails?.quantity ?? '')
        setServiceUnitId(loadedServiceUnitId)
        setOriginalServiceUnitId(loadedServiceUnitId)
        setServiceQuantity(loadedServiceQuantity)
        setOriginalServiceQuantity(loadedServiceQuantity)
        if (!rateFailed) loadedWorkPackageId.current = selectedWorkPackage.id
        setDraftWorkPackage({
          ...selectedWorkPackage,
          internalProject: workspace ? isInternalProject(workspace.project) : selectedWorkPackage.internalProject,
          projectName: workspace?.project.name || selectedWorkPackage.projectName,
          description: currentDescription,
        })
      })
      .catch(error => {
        if (!cancelled) setLoadError(error instanceof ApiError ? error.message : 'Unable to load this work package data from SAP.')
      })
      .finally(() => { release(); if (!cancelled) setLoading(false) })
    return () => { cancelled = true; window.clearTimeout(revealTimer); controller.abort(); release() }
  }, [reloadTick, selectedWorkPackage?.projectId, selectedWorkPackage?.id, selectedWorkPackage?.name, selectedWorkPackage?.description, selectedWorkPackage?.currency])
  const selectedWpIdForBulk = selectedWorkPackage?.id || ''
  const selectedWpProjectIdForBulk = selectedWorkPackage?.projectId || ''
  useEffect(() => {
    const onDemandSetBulkUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string; workPackageIds?: string[] }>).detail
      if (!selectedWpIdForBulk) return
      const sameProject = !detail?.projectId || detail.projectId === selectedWpProjectIdForBulk
      const wpAffected = !detail?.workPackageIds?.length || detail.workPackageIds.some(id => id.trim().toUpperCase() === selectedWpIdForBulk.trim().toUpperCase())
      if (sameProject && wpAffected) {
        loadedWorkPackageId.current = null
        setReloadTick(tick => tick + 1)
      }
    }
    window.addEventListener('demand-set-bulk-updated', onDemandSetBulkUpdated)
    return () => window.removeEventListener('demand-set-bulk-updated', onDemandSetBulkUpdated)
  }, [selectedWpIdForBulk, selectedWpProjectIdForBulk])
  useEffect(() => {
    const onAssignedWorkItemsChange = (event: Event) => {
      const detail = (event as CustomEvent<{ workPackageId?: string; workItems?: WorkPackageDemandDetailsResponse['workItems'] }>).detail
      if (detail?.workPackageId && Array.isArray(detail.workItems)) {
        draftWorkItemsByPackage.current.set(detail.workPackageId, detail.workItems)
      }
      if (detail?.workPackageId === selectedWorkPackage?.id && Array.isArray(detail.workItems)) {
        setWorkItems(detail.workItems)
      }
    }
    window.addEventListener('work-package-work-items-draft-changed', onAssignedWorkItemsChange)
    return () => window.removeEventListener('work-package-work-items-draft-changed', onAssignedWorkItemsChange)
  }, [selectedWorkPackage?.id])
  const saveInFlight = useRef(false)
  const canEditRates = ratesReady && !!selectedWorkPackage && loadedWorkPackageId.current === selectedWorkPackage.id
  useEffect(() => {
    if (!editingMode && editingRef.current) { discardEditingRef.current(); return }
    if (editingMode && !editingRef.current && canEditRates) startEditingRef.current()
  }, [editingMode, canEditRates, selectedWorkPackage?.id])
  useEffect(() => {
    const onSave = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceSaveRequest>).detail
      if (selectedWorkPackage && editingMode && !canEditRates) {
        detail?.register(async () => { throw new Error('Wait for work package rates before saving.') })
        return
      }
      if (editingRef.current) detail?.register(async () => await saveEditingRef.current())
    }
    window.addEventListener('workspace-save-request', onSave)
    return () => window.removeEventListener('workspace-save-request', onSave)
  }, [editingMode, canEditRates, selectedWorkPackage])
  useEffect(() => {
    const onDirtyCheck = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceDirtyRequest>).detail
      detail?.register(() => Boolean(editSnapshot && (
        description !== originalDescription ||
        serviceUnitId !== originalServiceUnitId || serviceQuantity !== originalServiceQuantity || editedServiceRate !== undefined ||
        (['team', 'additional', 'expense'] as DemandType[]).some(type => JSON.stringify(items[type]) !== JSON.stringify(editSnapshot[type]))
      )))
    }
    window.addEventListener('workspace-dirty-request', onDirtyCheck)
    return () => window.removeEventListener('workspace-dirty-request', onDirtyCheck)
  }, [description, editSnapshot, editedServiceRate, items, originalDescription, serviceQuantity, originalServiceQuantity, serviceUnitId, originalServiceUnitId])
  useEffect(() => {
    const workPackage = selectedWorkPackage
    if (loading || workPackage?.type !== 'service' || loadedWorkPackageId.current !== workPackage.id || !serviceUnitId
      || !servicePricingCompany || !servicePricingOrg || !servicePricingCustomer) return
    let cancelled = false
    setServiceReady(false)
    projectService.recalculateDemandRevenueRates({
      projectId: workPackage.projectId,
      workPackageStartDate: workPackage.startDate,
      workPackageEndDate: workPackage.endDate,
      salesOrganization: servicePricingCompany,
      customer: servicePricingCustomer,
      rows: [{ type: 'service', material: serviceUnitId, deliveryServiceOrg: servicePricingOrg, workItem: '', workPackage: workPackage.id }],
    }).then(({ rates: [rate] }) => {
      if (!cancelled) setServiceReady(true)
      if (!cancelled) setServiceRate(rate ? { key: serviceRateKey, amount: rate.unitRate, currency: rate.currency || workPackage.currency, unit: rate.unit } : null)
    }).catch(() => {
      if (!cancelled) setServiceRate(null)
    })
    return () => { cancelled = true }
  }, [loading, selectedWorkPackage, servicePricingCompany, servicePricingCustomer, servicePricingOrg, serviceRateKey, serviceUnitId])
  const hideRevenue = (
    draftWorkPackage?.id === selectedWorkPackage?.id ? draftWorkPackage?.internalProject : undefined
  ) ?? selectedWorkPackage?.internalProject ?? false

  if (!selectedWorkPackage) return <><div className="breadcrumb">Project Management / Work Package Detail</div><div className="card empty"><strong>Select a work package first</strong><span>Open a project, then select a work-package row to manage its roles, resources, and expenses.</span><button className="secondary" type="button" onClick={onBack}>Go to Project Workspace</button></div></>
  const currency = selectedWorkPackage.currency
  const serviceRateCurrency = activeServiceRate?.currency || currency
  const serviceRateUnit = serviceUnitId === originalServiceUnitId ? serviceDetails?.unit || activeServiceRate?.unit || 'AU' : activeServiceRate?.unit || 'AU'
  const rateAmount = editedServiceRate === undefined ? activeServiceRate?.amount : Number(editedServiceRate)
  const calculatedServiceRevenue = rateAmount != null && Number.isFinite(rateAmount) && serviceQuantity.trim()
    ? rateAmount * numeric(serviceQuantity)
    : null
  const useCalculatedServiceRevenue = calculatedServiceRevenue !== null && (
    editedServiceRate !== undefined || serviceQuantity !== originalServiceQuantity || serviceUnitId !== originalServiceUnitId || numeric(serviceDetails?.revenue) === 0
  )
  const displayedServiceDetails = useCalculatedServiceRevenue
    ? { service: serviceDetails?.service || '', quantity: serviceQuantity, unit: serviceRateUnit, revenue: calculatedServiceRevenue, currency: serviceRateCurrency }
    : serviceDetails
  const { plannedEffort, costTotals, revenueTotals, margin } = summarizeWorkPackageBudget(
    [...items.team, ...items.additional, ...items.expense], currency,
    selectedWorkPackage.type === 'service', displayedServiceDetails, exchangeRates,
  )
  const projectStage = selectedWorkPackage.projectStage || ''
  const executionStage = /execution/i.test(projectStage)
  const serviceAndQuantityEditable = /in\s+progress|contract\s+preparation/i.test(projectStage)
  const quantityEditable = executionStage || serviceAndQuantityEditable
  const startEditing = () => { if (!canEditRates) return; setEditSnapshot({ team: items.team.map(item => ({ ...item })), additional: items.additional.map(item => ({ ...item })), expense: items.expense.map(item => ({ ...item })) }); setOriginalDescription(description); setOriginalServiceUnitId(serviceUnitId); setOriginalServiceQuantity(serviceQuantity); setEditing(true) }
  const discardEditing = () => { setBlockedFunctionsDraft(null); setFunctionsDialog(null); setServiceRateDraft(null); if (editSnapshot) setItems(editSnapshot); setDescription(originalDescription); setServiceUnitId(originalServiceUnitId); setServiceQuantity(originalServiceQuantity); setEditSnapshot(null); setEditing(false) }
  const cancelEditing = () => window.dispatchEvent(new Event('workspace-cancel-click'))
  const finishSuccessfulSave = () => { setOriginalDescription(description); setOriginalServiceUnitId(serviceUnitId); setOriginalServiceQuantity(serviceQuantity) }
  const deleteDemandRows = (type: DemandType, selectedRows: CreateDemandRequest[]) => {
    if (!selectedRows.length) return
    const keyMap = new Map<string, SapDemandDeleteKey>()
    for (const row of selectedRows) {
      for (const key of row.sapDeleteKeys || []) keyMap.set(JSON.stringify(key), key)
    }
    const keys = [...keyMap.values()]
    const selectedKeySignatures = new Set(keys.map(key => JSON.stringify(key)))
    const selectedIds = new Set(selectedRows.flatMap(row => (row.resourceDemandId || '').split('|').filter(Boolean)))
    const removeSelected = () => {
      const isSelected = (item: CreateDemandRequest) => {
        const ids = (item.resourceDemandId || '').split('|').filter(Boolean)
        return ids.some(id => selectedIds.has(id)) || (item.sapDeleteKeys || []).some(key => selectedKeySignatures.has(JSON.stringify(key)))
      }
      setItems(current => ({ ...current, [type]: current[type].filter(item => !isSelected(item)) }))
      setEditSnapshot(current => current ? ({ ...current, [type]: current[type].filter(item => !isSelected(item)) }) : current)
    }
    const executeDelete = async () => {
      setDeleting(true)
      try {
        if (keys.length) await projectService.deleteDemands(type, keys)
        removeSelected()
        onMessage({ type: 'success', title: 'Demand rows deleted', message: keys.length ? `${keys.length} SAP demand record${keys.length === 1 ? '' : 's'} deleted successfully.` : 'The selected unsaved demand rows were removed.' })
      } catch (error) {
        const details = error instanceof ApiError && typeof error.details === 'object' && error.details ? error.details as { deletedKeys?: unknown[] } : null
        const partialCount = details?.deletedKeys?.length || 0
        onMessage({ type: partialCount ? 'warning' : 'error', title: partialCount ? 'Some demand rows were deleted' : 'Demand deletion failed', message: partialCount ? `${partialCount} of ${keys.length} SAP demand records were deleted. Reload this work package before making further changes.` : apiErrorMessage(error) })
      } finally {
        setDeleting(false)
      }
    }
    onMessage({
      type: 'warning',
      title: 'Confirm deletion',
      message: `Delete ${selectedRows.length} row${selectedRows.length === 1 ? '' : 's'} from ${type === 'team' ? 'Team Role' : type === 'additional' ? 'Additional Resources' : 'Expenses'}?`,
      confirmLabel: 'Delete',
      onConfirm: () => { void executeDelete() },
    })
  }
  const recalculate = async () => {
    const workPackage = selectedWorkPackage || draftWorkPackage
    if (!workPackage || recalculating || saving || !canEditRates || saveInFlight.current) {
      onMessage({ type: 'info', title: 'Recalculation unavailable', message: saving || saveInFlight.current
        ? 'A save is in progress. Wait for it to finish.'
        : recalculating ? 'Recalculation is already running.' : 'Wait for the work package and rates to load.' })
      return
    }
    const rowRefs = (['team', 'additional', 'expense'] as DemandType[]).flatMap(type =>
      items[type].map((item, index) => ({ type, index, item })),
    )
    const checksService = workPackage.type === 'service'
    const quantity = Number(serviceQuantity)
    const hasServicePricingContext = Boolean(servicePricingCompany && servicePricingOrg && servicePricingCustomer)
    const canPriceService = checksService && hasServicePricingContext && Boolean(serviceUnitId) && Boolean(serviceQuantity.trim()) && Number.isFinite(quantity) && quantity >= 0
    if (!rowRefs.length && !checksService) {
      const message = 'This work package has no demand line items.'
      onMessage({ type: 'info', title: 'Nothing to recalculate', message })
      return
    }
    setRecalculating(true)
    try {
      const [revenueResult, costResultsResult, serviceRateResult] = await Promise.allSettled([
        rowRefs.length ? projectService.recalculateDemandRevenueRates({
          projectId: workPackage.projectId,
          workPackageStartDate: workPackage.startDate,
          workPackageEndDate: workPackage.endDate,
          customer: workPackage.customerCode || '',
          salesOrganization: workPackage.companyCode?.trim(),
          rows: rowRefs.map(({ type, item }) => ({
            type,
            material: item.resourceId || '',
            deliveryServiceOrg: item.deliveryServiceOrg || '',
            workItem: item.workitem || '',
            workPackage: workPackage.id,
            billable: type !== 'team' || isBillable(item),
          })),
        }) : { rates: [] },
        distinctCosts(rowRefs.map(({ type, item }) => item.resourceId && item.deliveryServiceOrg
        ? {
            includeStandardCost: type !== 'expense',
            projectId: workPackage.projectId,
            workPackageStartDate: workPackage.startDate,
            workPackageEndDate: workPackage.endDate,
            workPackageId: workPackage.id,
            wbsElementExternalID: workPackage.wbsElementExternalID,
            workItem: item.workitem,
            activityType: item.resourceId || '',
            deliveryServiceOrg: item.deliveryServiceOrg || '',
            companyCode: workPackage.companyCode,
            intercompanyOnly: type === 'expense',
          }
        : null)),
        canPriceService ? projectService.recalculateDemandRevenueRates({
          projectId: workPackage.projectId,
          workPackageStartDate: workPackage.startDate,
          workPackageEndDate: workPackage.endDate,
          salesOrganization: servicePricingCompany,
          customer: servicePricingCustomer,
          rows: [{ type: 'service', material: serviceUnitId, deliveryServiceOrg: servicePricingOrg, workItem: '', workPackage: workPackage.id }],
        }) : { rates: [] },
      ])
      const costResults = costResultsResult.status === 'fulfilled' ? costResultsResult.value : []
      setItems(current => {
        const next: Record<DemandType, CreateDemandRequest[]> = {
          team: current.team.map(item => ({ ...item })),
          additional: current.additional.map(item => ({ ...item })),
          expense: current.expense.map(item => ({ ...item })),
        }
        rowRefs.forEach(({ type, index }, rateIndex) => {
          const item = next[type][index]
          if (!item) return
          const costResult = costResults[rateIndex]
			let refreshedItem = item
          if (type === 'expense' && costResult?.status === 'fulfilled') {
            const rate = costResult.value
            refreshedItem = rate?.costPerHour == null
              ? { ...item, standardCost: undefined }
              : { ...item, expenseCost: String(rate.costPerHour), costCurrency: rate.currency || item.costCurrency || item.currency }
          } else if (type !== 'expense' && costResult?.status === 'fulfilled') {
            const costRate = costResult.value
				refreshedItem = costRate?.costPerHour == null
              ? { ...refreshedItem, standardCost: costRate?.standardCost, costRateDraft: undefined, costPerHour: '', costCurrency: '', expenseCost: '0' }
              : {
                  ...refreshedItem,
                  costRateDraft: undefined,
                  standardCost: costRate.standardCost,
                  costPerHour: String(costRate.costPerHour),
                  costCurrency: costRate.currency || refreshedItem.costCurrency || refreshedItem.currency,
                  expenseCost: String(Number(costRate.costPerHour) * numeric(item.effort)),
                }
          }
			const rate = revenueResult.status === 'fulfilled' ? revenueResult.value.rates[rateIndex] : null
          if (type === 'team' && !isBillable(item)) {
            next.team[index] = { ...refreshedItem, revenuePerHour: '0', expenseRevenue: '0' }
            return
          }
          // The backend normalizes additional-resource `rate` to the SAP price
          // per activity unit. Keep the draft calculation on that one canonical
          // value so the amount shown before Save matches the persisted SAP amount.
          next[type][index] = rate
            ? withDemandRevenue({ ...refreshedItem, revenueRateDraft: undefined }, String(rate.rate), rate.currency || refreshedItem.revenueCurrency || refreshedItem.currency)
            : refreshedItem
        })
        return next
      })
      const messages: NonNullable<DialogState['messages']> = []
      const missingCostRates = new Set<string>()
      const failedCostLookups = new Set<string>()
      rowRefs.forEach(({ type, item }, index) => {
        const result = costResults[index]
        const name = type === 'team' ? roleNameFor(item) : item.roleName || item.resourceId || labels[type]
        if (result?.status === 'rejected') failedCostLookups.add(name)
        if (type !== 'expense' && result?.status === 'fulfilled' && result.value && result.value.costPerHour == null) missingCostRates.add(name)
      })
      const matchedRate = costResults.some(result => result.status === 'fulfilled' && result.value?.costPerHour != null)
        || (revenueResult.status === 'fulfilled' && revenueResult.value.rates.some(Boolean))
      if (matchedRate) messages.push({ type: 'success', text: 'Cost and revenue recalculation completed.' })
      if (checksService && !hasServicePricingContext) {
        messages.push({ type: 'warning', text: 'Service pricing requires a company code, service organization, and customer in Project Details.' })
      } else if (checksService && !canPriceService) {
        messages.push({ type: 'warning', text: 'Select a service and enter a valid quantity to recalculate service revenue.' })
      } else if (canPriceService && serviceRateResult.status === 'fulfilled') {
        const [rate] = serviceRateResult.value.rates
        if (rate) {
          setServiceRate({ key: serviceRateKey, amount: rate.unitRate, currency: rate.currency || workPackage.currency, unit: rate.unit })
          messages.push({ type: 'success', text: 'Service revenue estimate recalculated.' })
        } else {
          messages.push({ type: 'warning', text: 'No pricing rate was found for the selected service and work package dates.' })
        }
      } else if (canPriceService && serviceRateResult.status === 'rejected') {
        messages.push({ type: 'error', text: `Service revenue rates could not be retrieved. ${apiErrorMessage(serviceRateResult.reason)}` })
      }
      if (revenueResult.status === 'rejected') {
        messages.push({ type: 'error', text: `Revenue rates could not be retrieved. ${apiErrorMessage(revenueResult.reason)}` })
      }
      for (const name of missingCostRates) messages.push({ type: 'warning', text: `No cost rate found for ${name}.` })
      for (const name of failedCostLookups) messages.push({ type: 'warning', text: `Could not retrieve the cost rate for ${name}.` })
      if (!messages.length) messages.push({ type: 'warning', text: 'No matching pricing rates were found.' })
      onMessage({ type: 'info', title: 'Recalculation results', message: '', messages })
    } catch (error) {
      const message = error instanceof Error ? error.message : apiErrorMessage(error)
      onMessage({ type: 'error', title: 'Demand rate recalculation failed', message })
    } finally {
      setRecalculating(false)
    }
  }
  const saveEditing = async (): Promise<boolean> => {
    const workPackage = selectedWorkPackage || draftWorkPackage
    if (!canEditRates || !editSnapshot || !workPackage) throw new Error('Wait for work package rates before saving.')
    if (recalculating || saving || saveInFlight.current) throw new Error('Wait for the current save or recalculation to finish.')
    if (editedServiceRate !== undefined && (!/^\d+(?:\.\d+)?$/.test(editedServiceRate) || !Number.isFinite(Number(editedServiceRate)) || !servicePricingCompany || !servicePricingOrg || !servicePricingCustomer)) {
      const message = 'Enter a valid service revenue rate. Project Details must include a company code, service organization, and customer.'
      onMessage({ type: 'error', title: 'Service rate could not be saved', message })
      throw new Error(message)
    }
    const editableFields: Array<keyof CreateDemandRequest> = ['resourceId', 'roleName', 'deliveryServiceOrg', 'workitem', 'effort', 'skills', 'expenseRevenue', 'expenseCost', 'billingControlCategory']
    const originalFor = (item: CreateDemandRequest, type: DemandType) => {
      if (item.resourceDemandId?.split('|').some(id => id.startsWith('pending-create-'))) return undefined
      return editSnapshot[type].find(original =>
        item.resourceDemandId ? original.resourceDemandId === item.resourceDemandId : !original.resourceDemandId && original.resourceId === item.resourceId && original.deliveryServiceOrg === item.deliveryServiceOrg && original.workitem === item.workitem,
      )
    }
    const rateChanges = new Map<string, Parameters<typeof projectService.saveDemandRevenueRate>[0]>()
    const costChanges = new Map<string, Parameters<typeof projectService.saveDemandCostRate>[0]>()
    const savedCosts = new Map<string, Awaited<ReturnType<typeof projectService.saveDemandCostRate>>>()
    const costKey = (item: CreateDemandRequest) => JSON.stringify([item.resourceId, item.deliveryServiceOrg, item.workitem || ''])
    const demandTypes: DemandType[] = ['team', 'additional', 'expense']
    for (const type of demandTypes) {
      for (const item of items[type]) {
        const original = originalFor(item, type)
        if (item.costRateDraft) {
          const draft = item.costRateDraft
          const key = costKey(item)
          const previous = costChanges.get(key)
          const savedUnit = item.unitOfMeasure?.trim()
          const costUnit = type === 'additional'
            ? savedUnit && !/^activity unit$/i.test(savedUnit) ? savedUnit : 'AU'
            : 'H'
          if (!item.resourceId || !item.deliveryServiceOrg || !/^\d+(?:\.\d+)?$/.test(draft.amount) || !Number.isFinite(Number(draft.amount)) || !/^[A-Z]{3}$/.test(draft.currency)) {
            throw new Error('Enter a non-negative cost rate and select an activity type and delivery organization.')
          }
          if (previous && (Number(previous.rate) !== Number(draft.amount) || previous.currency !== draft.currency)) {
            throw new Error('Enter one cost rate for rows with the same activity, delivery organization, and work item.')
          }
          costChanges.set(key, {
            projectId: workPackage.projectId,
            workPackageStartDate: workPackage.startDate,
            workPackageEndDate: workPackage.endDate,
            workPackageId: workPackage.id,
            wbsElementExternalID: workPackage.wbsElementExternalID,
            activityType: item.resourceId,
            deliveryServiceOrg: item.deliveryServiceOrg,
            workItem: item.workitem,
            companyCode: workPackage.companyCode,
            rate: draft.amount,
            currency: draft.currency,
            unit: costUnit,
          })
        }
        if (item.revenueRateDraft !== undefined) {
          // An existing demand always uses its pre-edit pricing combination.
          const source = original || item
          const draft = item.revenueRateDraft
          const projectCurrency = currencyCode(workPackage.currency) || draft.currency
          const convertedDraft = convertedMoney(numeric(draft.amount), draft.currency, projectCurrency)
          if (convertedDraft.currency !== projectCurrency) {
            throw new Error(`The exchange rate for ${draft.currency} to ${projectCurrency} is unavailable.`)
          }
          const change = {
            material: source.resourceId?.trim() || '',
            deliveryServiceOrg: source.deliveryServiceOrg?.trim() || '',
            customer: workPackage.customerCode?.trim() || '',
            workPackage: workPackage.id,
            workPackageStartDate: workPackage.startDate,
            workPackageEndDate: workPackage.endDate,
            rate: draft.currency === projectCurrency || !/^\d+(?:\.\d+)?$/.test(draft.amount)
              ? draft.amount
              : String(Math.round(convertedDraft.amount * 100) / 100),
            currency: projectCurrency,
            unit: source.unitOfMeasure || (type === 'team' ? 'H' : undefined),
          }
          const key = JSON.stringify([change.material, change.deliveryServiceOrg])
          const previous = rateChanges.get(key)
          const message = !change.material || !change.deliveryServiceOrg || !change.customer
            ? 'A material, delivery service organization, and customer are required to save a revenue rate.'
            : !/^\d+(?:\.\d+)?$/.test(change.rate) || !Number.isFinite(Number(change.rate)) || !/^[A-Z]{3}$/.test(change.currency)
              ? 'Enter a non-negative revenue rate and a valid currency.'
              : previous && (Number(previous.rate) !== Number(change.rate) || previous.currency !== change.currency)
                ? 'Enter one revenue rate for rows with the same material and delivery service organization.'
                : ''
          if (message) throw new Error(message)
          rateChanges.set(key, change)
        }
      }
    }
    const applyCost = (item: CreateDemandRequest, useDraft = false): CreateDemandRequest => {
      const key = costKey(item)
      const saved = savedCosts.get(key)
      const draft = useDraft ? costChanges.get(key) : undefined
      const amount = saved?.costPerHour ?? draft?.rate
      if (item.type === 'expense' || amount == null) return item
      return {
        ...item,
        costRateDraft: undefined,
        costPerHour: String(amount),
        costCurrency: saved?.currency || draft?.currency || item.currency,
        expenseCost: String(numeric(amount) * numeric(item.effort)),
      }
    }
    const applySavedRate = (row: CreateDemandRequest): CreateDemandRequest => {
      const item = applyCost(row, true)
      const key = JSON.stringify([item.resourceId?.trim() || '', item.deliveryServiceOrg?.trim() || ''])
      const rate = rateChanges.get(key)
      const demand = item.revenueRateDraft ? { ...item, revenueRateDraft: undefined } : item
      if (!rate || (demand.type === 'team' && !isBillable(demand))) return demand
      return withDemandRevenue(demand, rate.rate, rate.currency)
    }
    const recalculatedItems = {
      team: items.team.map(applySavedRate),
      additional: items.additional.map(applySavedRate),
      expense: items.expense.map(applySavedRate),
    }
    const creates: Array<{ type: DemandType; item: CreateDemandRequest; draft?: DemandRateDraft }> = []
    const updates = new Map<string, { type: DemandType; original: CreateDemandRequest; entries: Array<{ item: CreateDemandRequest; fields: Partial<CreateDemandRequest> }> }>()
    for (const type of demandTypes) {
      for (const [index, item] of recalculatedItems[type].entries()) {
        const original = originalFor(items[type][index], type)
        if (!original) {
          creates.push({ type, item, draft: items[type][index].revenueRateDraft })
          continue
        }
        const fields = Object.fromEntries(editableFields.filter(field => item[field] !== original[field]).map(field => [field, item[field]])) as Partial<CreateDemandRequest>
        const savedKey = original.sapDeleteKeys?.length === 1 ? original.sapDeleteKeys[0] : undefined
        const key = JSON.stringify([
          type,
          savedKey?.projectId || original.projectId,
          savedKey?.workPackageId || original.workPackageId,
          savedKey?.workPackageName || original.workPackageName,
          savedKey?.resourceId || original.resourceId || original.roleName,
          savedKey?.workitem ?? original.workitem ?? '',
          savedKey?.deliveryServiceOrg ?? original.deliveryServiceOrg ?? '',
        ].map(value => String(value ?? '').trim()))
        const group = updates.get(key) || { type, original, entries: [] }
        group.entries.push({ item, fields })
        updates.set(key, group)
      }
    }
    const updateGroups = [...updates.values()].filter(group => group.entries.some(entry => Object.keys(entry.fields).length)).map(group => {
      const changedFields = new Set<keyof CreateDemandRequest>(group.entries.flatMap(entry => Object.keys(entry.fields) as Array<keyof CreateDemandRequest>))
      const targetResourceId = String(group.entries[0]?.item.resourceId || group.entries[0]?.item.roleName || '').trim().toUpperCase()
      if (group.type === 'team' && targetResourceId === 'T002') changedFields.add('effort')
      const fields: Partial<CreateDemandRequest> = {}
      for (const field of changedFields) {
        if (field === 'effort' || field === 'expenseRevenue' || field === 'expenseCost') {
          Object.assign(fields, { [field]: String(group.entries.reduce((total, entry) => total + numeric(entry.item[field]), 0)) })
        } else {
          const changedEntry = group.entries.find(entry => Object.hasOwn(entry.fields, field))
          if (changedEntry) Object.assign(fields, { [field]: changedEntry.item[field] })
        }
      }
      return { ...group, fields, targetResourceId }
    })
    const invalidTeamEffort = creates.some(({ type, item }) => type === 'team' && item.resourceId?.trim().toUpperCase() === 'T002' && (!Number.isInteger(numeric(item.effort)) || numeric(item.effort) <= 0))
      || updateGroups.some(group => group.type === 'team' && group.targetResourceId === 'T002' && (!Number.isInteger(numeric(group.fields.effort)) || numeric(group.fields.effort) <= 0))
    if (invalidTeamEffort) {
      onMessage({ type: 'error', title: 'Valid effort required', message: 'Sr Tech Architect (T002) requires planned effort of at least 1 whole hour. Enter a positive whole number in Effort (Planned), then save again.' })
      return false
    }
    let updatedCount = 0
    let createdCount = 0
    const createdRows = new Map<CreateDemandRequest, CreateDemandRequest>()
    let writesComplete = false
    saveInFlight.current = true
    setSaving(true)
    try {
      // Pricing must be saved before SAP receives any recalculated demand amounts.
      for (const change of rateChanges.values()) await projectService.saveDemandRevenueRate({ ...change, projectId: workPackage.projectId })
      for (const [key, change] of costChanges) savedCosts.set(key, await projectService.saveDemandCostRate(change))
      const descriptionChanged = description !== originalDescription
      const serviceUnitChanged = serviceAndQuantityEditable && serviceUnitId !== originalServiceUnitId
      const serviceQuantityChanged = quantityEditable && serviceQuantity !== originalServiceQuantity
      if (descriptionChanged || serviceUnitChanged || serviceQuantityChanged) await projectService.updateWorkPackage(workPackage.projectId, workPackage.id, {
        workPackageName: workPackage.name,
        ...(descriptionChanged ? { description } : {}),
        ...(serviceUnitChanged ? { unitId: serviceUnitId } : {}),
        ...(serviceQuantityChanged ? { unitQuantity: serviceQuantity } : {}),
      })
      if (editedServiceRate !== undefined) {
        await projectService.saveDemandRevenueRate({
          projectId: workPackage.projectId,
          material: serviceUnitId,
          deliveryServiceOrg: servicePricingOrg,
          customer: servicePricingCustomer,
          workPackage: workPackage.id,
          workPackageStartDate: workPackage.startDate,
          workPackageEndDate: workPackage.endDate,
          rate: editedServiceRate,
          currency: serviceRateCurrency,
          unit: serviceRateUnit,
          perUnit: true,
        })
        setServiceRate({ key: serviceRateKey, amount: Number(editedServiceRate), currency: serviceRateCurrency, unit: serviceRateUnit })
        setServiceRateDraft(null)
      }
      for (const { type, item, draft: revenueRateDraft } of creates) {
        await projectService.createDemand({ ...item, resourceDemandId: undefined, projectId: workPackage.projectId, workPackageId: workPackage.id, workPackageName: workPackage.name, workPackageType: workPackage.type })
        createdCount += 1
        const savedItem = {
          ...item,
          resourceDemandId: item.resourceDemandId?.replace('pending-create-', 'saved-local-'),
          sapDeleteKeys: [{
            projectId: workPackage.projectId,
            workPackageId: workPackage.id,
            workPackageName: workPackage.name,
            resType: type === 'team' ? '0ACT' : type === 'additional' ? '0ADL' : '0EXP',
            resourceId: item.resourceId || item.roleName || '',
            workitem: item.workitem || '',
            deliveryServiceOrg: item.deliveryServiceOrg || '',
          }],
        }
        createdRows.set(item, savedItem)
        setItems(current => ({ ...current, [type]: current[type].map(existing => existing.resourceDemandId === item.resourceDemandId ? { ...savedItem, revenueRateDraft } : existing) }))
        setEditSnapshot(current => current ? { ...current, [type]: [...current[type], savedItem] } : current)
      }
      for (const group of updateGroups) {
        await projectService.updateDemand({ type: group.type, original: group.original, fields: group.fields })
        updatedCount += 1
      }
      const functionChanges = packageFunctions
        .map(item => ({ id: item.id, blocked: blockedFunctionIds.includes(item.id), original: item.blocked }))
        .filter(change => change.blocked !== change.original)
        .map(({ id, blocked }) => ({ id, blocked }))
      if (functionChanges.length) {
        await projectService.updateWorkPackageFunctions(workPackage.projectId, workPackage.id, functionChanges)
        setPackageFunctions(current => current.map(item => ({ ...item, blocked: blockedFunctionIds.includes(item.id) })))
        setBlockedFunctionsDraft(null)
      }
      if (!functionChanges.length && !updatedCount && !createdCount && !rateChanges.size && !costChanges.size && !descriptionChanged && !serviceUnitChanged && !serviceQuantityChanged && editedServiceRate === undefined) {
        return false
      }
      const touched = new Set<string>()
      for (const group of updateGroups) {
        touched.add(demandKey(group.original))
        for (const { item } of group.entries) touched.add(demandKey(item))
      }
      for (const { item } of creates) touched.add(demandKey(item))
      for (const row of demandTypes.flatMap(type => recalculatedItems[type])) {
        if (costChanges.has(costKey(row)) || rateChanges.has(JSON.stringify([row.resourceId?.trim() || '', row.deliveryServiceOrg?.trim() || '']))) {
          touched.add(demandKey(row))
        }
      }
      // No writes inside this callback. Compare the unmodified SAP amounts
      // before restoring the confirmed pricing response used by develop.
      writesComplete = true
      const { refreshed, refreshedItems, differences, wp, rate, functions } = await confirmRead(async () => {
        const [refreshed, workspace, service, functions] = await Promise.all([
          projectService.getWorkPackageDemandDetails(workPackage, undefined, false, true),
          descriptionChanged || serviceUnitChanged || serviceQuantityChanged ? projectService.getWorkspace(workPackage.projectId) : undefined,
          editedServiceRate !== undefined ? projectService.recalculateDemandRevenueRates({
            projectId: workPackage.projectId, workPackageStartDate: workPackage.startDate, workPackageEndDate: workPackage.endDate,
            salesOrganization: servicePricingCompany, customer: servicePricingCustomer,
            rows: [{ type: 'service', material: serviceUnitId, deliveryServiceOrg: servicePricingOrg, workItem: '', workPackage: workPackage.id }],
          }) : undefined,
          functionChanges.length ? projectService.getWorkPackageFunctions(workPackage.projectId, workPackage.id, new AbortController().signal) : undefined,
        ])
        const refreshedItems: Record<DemandType, CreateDemandRequest[]> = {
          team: refreshed.team.filter(item => item.type === 'team').map(item => withDefaultBillingCategory({ ...item, currency: workPackage.currency, costCurrency: item.costCurrency || item.currency || workPackage.currency, revenueCurrency: item.revenueCurrency || item.currency || workPackage.currency, staffedResources: item.staffedResources?.map(resource => ({ ...resource, assignmentPeriod: `${workPackage.startDate || '-'} - ${workPackage.endDate || '-'}` })) })),
          additional: refreshed.team.filter(item => item.type === 'additional').map(item => withDefaultBillingCategory({ ...item, currency: workPackage.currency, costCurrency: item.costCurrency || item.currency || workPackage.currency, revenueCurrency: item.revenueCurrency || item.currency || workPackage.currency })),
          expense: refreshed.team.filter(item => item.type === 'expense').map(item => withDefaultBillingCategory({ ...item, currency: workPackage.currency, costCurrency: item.costCurrency || item.currency || workPackage.currency, revenueCurrency: item.revenueCurrency || item.currency || workPackage.currency })),
        }
        let failed = false
        const fail = () => { failed = true }
        const [team, additional, savedRates] = await Promise.all([
          loadStandardCosts(retainRateCurrencies(refreshedItems.team, recalculatedItems.team), workPackage, fail),
          loadStandardCosts(retainRateCurrencies(refreshedItems.additional, recalculatedItems.additional), workPackage, fail),
          loadSavedTeamRevenueRates(refreshedItems.team, workPackage, fail),
        ])
        refreshedItems.team = team.map((item, index) => ({ ...item, savedTeamRevenueRate: savedRates[index] }))
        refreshedItems.additional = additional
        refreshedItems.expense = retainRateCurrencies(refreshedItems.expense, recalculatedItems.expense)
        const wp = workspace?.workPackages.find(row => row.id === workPackage.id)
        const rate = service?.rates[0]
        const differences = demandDifferences(recalculatedItems, refreshedItems, touched)
        const check = (field: string, expected: unknown, actual: unknown, precision?: number) => {
          if (precision === undefined ? expected !== actual : !sapNumberEqual(expected, actual, precision)) {
            differences.push({ field, expected, actual })
          }
        }
        if (failed) check('rateLookupComplete', true, false)
        for (const group of updateGroups) {
          if (!('skills' in group.fields || 'billingControlCategory' in group.fields)) continue
          const targets = new Set(group.entries.map(({ item }) => demandKey(item)))
          const rows = refreshedItems[group.type].filter(item => targets.has(demandKey(item)))
          if ('skills' in group.fields && rows.some(row => (row.skills || '').trim() !== (group.fields.skills || '').trim())) {
            check('skills', '[redacted]', '[different]')
          }
          if ('billingControlCategory' in group.fields) {
            const billable = isBillable({ ...group.original, ...group.fields })
            if (rows.some(row => isBillable(row) !== billable)) check('billingControlCategory', billable, !billable)
          }
        }
        if (descriptionChanged && wp?.description !== description) check('description', '[redacted]', '[different]')
        if (serviceUnitChanged) check('unitId', serviceUnitId, wp?.unitId)
        if (serviceQuantityChanged) check('unitQuantity', serviceQuantity, wp?.unitQuantity, 3)
        if (editedServiceRate !== undefined) {
          check('serviceRevenueRate', editedServiceRate, rate?.rate, 6)
          check('serviceRateCurrency', serviceRateCurrency, rate?.currency)
        }
        for (const change of functionChanges) check('blocked', change.blocked, functions?.find(row => row.id === change.id)?.blocked)
        for (const row of refreshedItems.team) {
          const change = rateChanges.get(JSON.stringify([row.resourceId?.trim() || '', row.deliveryServiceOrg?.trim() || '']))
          if (change && isBillable(row)) {
            check('savedTeamRevenueRate.amount', change.rate, row.savedTeamRevenueRate?.amount, 6)
            check('savedTeamRevenueRate.currency', change.currency, row.savedTeamRevenueRate?.currency)
          }
        }
        for (const [key, change] of costChanges) {
          const saved = savedCosts.get(key)
          check('costPerHour', change.rate, saved?.costPerHour, 6)
          check('costCurrency', change.currency, saved?.currency)
        }
        return { refreshed, refreshedItems, differences, wp, rate, functions }
      })
      if (!differences.length) {
        refreshedItems.team = refreshedItems.team.map(item => applyCost(item))
        refreshedItems.additional = refreshedItems.additional.map(item => applyCost(item))
      }
      setItems(refreshedItems)
      setEditSnapshot({ team: refreshedItems.team.map(item => ({ ...item })), additional: refreshedItems.additional.map(item => ({ ...item })), expense: refreshedItems.expense.map(item => ({ ...item })) })
      setExpensesAvailable(refreshed.expensesAvailable)
      setServiceDetails(refreshed.serviceDetails ?? null)
      setWorkItems(refreshed.workItems || [])
      window.dispatchEvent(new CustomEvent('verified-work-package', { detail: { projectId: workPackage.projectId, workPackageId: workPackage.id, refreshed } }))
      if (differences.length) {
        if (wp && descriptionChanged) { setDescription(wp.description); setOriginalDescription(wp.description) }
        if (wp && serviceUnitChanged) { setServiceUnitId(wp.unitId); setOriginalServiceUnitId(wp.unitId) }
        if (wp && serviceQuantityChanged) { setServiceQuantity(wp.unitQuantity); setOriginalServiceQuantity(wp.unitQuantity) }
        if (functions) setPackageFunctions(functions)
        if (editedServiceRate !== undefined) setServiceRate(rate ? { key: serviceRateKey, amount: Number(rate.rate), currency: rate.currency, unit: serviceRateUnit } : null)
        for (const difference of differences) console.warn('SAP save verification', difference)
        throw verificationWarning('SAP returned different values for ' + [...new Set(differences.map(d => d.field))].join(', ') + '. The latest SAP data is shown. Review it before making further changes.')
      }
      finishSuccessfulSave()
      const rolesWithoutCostRates = items.team
        .filter(item => !String(applyCost(item).costPerHour ?? '').trim())
        .map(roleNameFor)
      if (rolesWithoutCostRates.length) {
        // The workspace save coordinator shows its success notice after this
        // callback returns, so queue the rate warning to appear immediately
        // after that notice is set.
        window.setTimeout(() => onMessage({
          type: 'warning',
          title: 'Cost rate missing',
          message: `There are no cost rates for ${[...new Set(rolesWithoutCostRates)].join(', ')}.`,
        }), 0)
      }
      return true
    } catch (error) {
      if (error instanceof Error && error.name === 'SapReadbackWarning') throw error
      if (writesComplete) {
        // The server acknowledged every write. A failed read must not leave
        // the original drafts queued for another submit.
        const acknowledged = (item: CreateDemandRequest) => applyCost(createdRows.get(item) || item)
        const baseline = {
          team: recalculatedItems.team.map(acknowledged),
          additional: recalculatedItems.additional.map(acknowledged),
          expense: recalculatedItems.expense.map(acknowledged),
        }
        setItems(baseline)
        setEditSnapshot(structuredClone(baseline))
        finishSuccessfulSave()
        throw verificationWarning('SAP accepted the updates, but the fresh read failed. Displayed amounts are unverified. Refresh to check them before making new edits.')
      }
      throw error
    } finally {
      saveInFlight.current = false
      setSaving(false)
    }
  }
  startEditingRef.current = startEditing
  discardEditingRef.current = discardEditing
  saveEditingRef.current = saveEditing
  const selectedService = serviceUnits.find(unit => unit.code === serviceUnitId)
  const serviceName = selectedService?.name || serviceDetails?.service || serviceUnitId || '-'
  const durationField = <span>Duration: <b>{selectedWorkPackage.startDate || '-'} - {selectedWorkPackage.endDate || '-'}</b></span>
  const projectStageField = <>Project Stage: <b>{selectedWorkPackage.projectStage || '-'}</b></>
  const internalProjectName = selectedWorkPackage.projectName ||
    (draftWorkPackage?.projectId === selectedWorkPackage.projectId ? draftWorkPackage.projectName : undefined) ||
    selectedWorkPackage.projectId

  return <><div className="breadcrumb">Project Management / Work Package Detail</div><div className={`work-package-summary${hideRevenue ? ' internal-work-package-summary' : ''}`}><div className="work-package-summary-title"><h1>{selectedWorkPackage.name || 'Work Package Details'} <span>({selectedWorkPackage.id})</span></h1>{!hideRevenue && <strong className={margin != null && margin < 0 ? 'negative' : ''}>{margin == null ? 'N/A' : formatMargin(margin)} <small>Margin (Planned)</small></strong>}</div><div className="work-package-summary-metrics">{hideRevenue ? <>
    <div className="internal-work-package-header-group"><span>Internal Project: <b>{internalProjectName}</b></span>{durationField}</div>
    <div className="internal-work-package-header-group"><a className="sap-summary-link" href={settlementRuleUrl(selectedWorkPackage.projectId, selectedWorkPackage.id)} target="_blank" rel="noopener noreferrer">Maintain Settlement Rule</a><span>{projectStageField}</span></div>
  </> : durationField}<span>Effort (Planned): <b>{formatNumber(plannedEffort)} h</b></span><span>Cost (Planned): <b>{formatCurrencyTotals(costTotals, currency)}</b></span>{!hideRevenue && <span>{useCalculatedServiceRevenue ? 'Revenue (Estimated): ' : 'Revenue (Planned): '}<b>{formatCurrencyTotals(revenueTotals, currency, selectedWorkPackage.type === 'service')}</b></span>}</div>{!hideRevenue && <div className="work-package-project-stage">{projectStageField}</div>}</div>{exchangeRatesLoading && <div className="sap-detail-loading" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading currency rates from SAP...</span></div>}{!hideRevenue && <div className="work-package-detail-navigation"><span>{selectedWorkPackage.type === 'resource' ? 'Resource Based (Time)' : 'Service Based (Unit)'}</span></div>}{loadError && <div className="card work-package-load-error">{loadError}</div>}<section className="card work-package-information"><div className="card-header"><h2>Information</h2></div><div className="work-package-information-fields"><div className="work-package-description-field"><label htmlFor="work-package-description">Description:</label>{editing ? <textarea id="work-package-description" value={description} maxLength={100000} onChange={event => setDescription(event.target.value)} /> : <div id="work-package-description" className="work-package-description-value">{description || '-'}</div>}{editing && <small>{100000 - description.length} characters remaining</small>}</div><div className="work-package-blocked-functions">
  <span>Blocked Functions:</span>
  {functionsStatus === 'error' ? <button type="button" className="work-package-functions-link" onClick={() => setFunctionsReload(count => count + 1)}>Retry loading</button>
    : functionsStatus === 'loading' ? <span role="status">Loading…</span>
    : <button type="button" className="work-package-functions-link"
      disabled={saving || !packageFunctions.length || (!blockedFunctionIds.length && !editing)}
      onClick={() => setFunctionsDialog(blockedFunctionIds.length ? 'summary' : 'edit')}>
      {blockedFunctionIds.length ? `${blockedFunctionIds.length} ${blockedFunctionIds.length === 1 ? 'Function' : 'Functions'}` : 'Select'}
    </button>}
  {functionsDialog && <BlockedFunctionsDialog key={functionsDialog} functions={packageFunctions}
    selected={blockedFunctionIds} mode={functionsDialog} editable={editing && !saving}
    onEdit={() => setFunctionsDialog('edit')} onClose={() => setFunctionsDialog(null)}
    onSave={ids => { setBlockedFunctionsDraft(ids); setFunctionsDialog(null) }} />}
</div><div className="work-package-bulk-action"><button className="secondary" type="button" onClick={() => window.dispatchEvent(new CustomEvent('open-demand-set-bulk-upload'))}>Bulk upload</button></div></div></section>{selectedWorkPackage.type === 'service' && <section className="card service-details-section"><div className="card-header"><h2>Service Details</h2></div><div className={`service-details-grid${hideRevenue ? ' internal-service-details-grid' : ''}`}><div><span>Service:</span>{editing && serviceAndQuantityEditable ? <select onFocus={() => refreshDemandOptions("service")} onPointerDown={() => refreshDemandOptions("service")} aria-label="Service" value={serviceUnitId} onChange={event => setServiceUnitId(event.target.value)} disabled={loading || saving}><option value="">Select service</option>{serviceUnitId && !serviceUnits.some(unit => unit.code === serviceUnitId) && <option value={serviceUnitId}>{serviceName}</option>}{serviceUnits.map(unit => <option key={unit.code} value={unit.code}>{unit.name}</option>)}</select> : <strong>{loading ? 'Loading...' : serviceName}</strong>}</div><div><span>Quantity:</span>{editing && quantityEditable ? <><input aria-label="Quantity" type="number" min="0" step="any" value={serviceQuantity} onChange={event => setServiceQuantity(event.target.value)} disabled={loading || saving} /><small>{serviceDetails?.unit || ''}</small></> : <strong>{loading ? 'Loading...' : (serviceQuantity || serviceDetails?.quantity || '-')} <small>{serviceDetails?.unit || ''}</small></strong>}</div>{!hideRevenue && <><div><label htmlFor="service-revenue-rate" title={serviceRateUnit === 'H' ? undefined : `Price per ${serviceRateUnit}`}>Revenue / {serviceRateUnit === 'H' ? 'Hr' : 'Unit'}:</label>{editing && quantityEditable
      ? <input id="service-revenue-rate" type="number" min="0" step="any" disabled={!serviceUnitId || saving || recalculating} value={editedServiceRate ?? activeServiceRate?.amount ?? ''} onChange={event => {
        const amount = event.target.value
        setServiceRateDraft(amount === '' && !activeServiceRate || amount !== '' && Number(amount) === activeServiceRate?.amount ? null : { key: serviceRateKey, amount })
      }} />
      : <strong>{activeServiceRate ? activeServiceRate.amount.toLocaleString(undefined, { maximumFractionDigits: 10 }) : '-'}</strong>}<small>{serviceRateCurrency}</small></div><div><span>{useCalculatedServiceRevenue ? 'Estimated Revenue:' : 'Revenue:'}</span><strong>{loading ? 'Loading...' : displayedServiceDetails?.revenue != null ? formatPlannedConvertedMoney(numeric(displayedServiceDetails.revenue), displayedServiceDetails.currency || currency, currency, true) : '-'}</strong></div></>}</div></section>}<DemandExchangeRates.Provider value={{ projectCurrency, rates: exchangeRates }}><DemandSection hideRevenue={hideRevenue} type="team" items={items.team} loading={rowsLoading} editing={canEditRates && (editing || editingMode)} executionMode={executionStage} deliveryOrganizations={deliveryOrganizations} teamRoles={teamRoles} refreshDemandOptions={refreshDemandOptions} refreshMasterOptions={refreshMasterOptions} additionalResourceTypes={additionalResourceTypes} expenseTypes={expenseTypes} workItems={visibleWorkItems} onItemsChange={nextItems => replaceDemands('team', nextItems)} onItemChange={(index, item) => updateDemand('team', index, item)} onCreate={() => setOpenType('team')} onDelete={deleteDemandRows} deleting={deleting} /><DemandSection hideRevenue={hideRevenue} type="additional" items={items.additional} loading={rowsLoading} editing={canEditRates && (editing || editingMode)} executionMode={executionStage} deliveryOrganizations={deliveryOrganizations} teamRoles={teamRoles} refreshDemandOptions={refreshDemandOptions} refreshMasterOptions={refreshMasterOptions} additionalResourceTypes={additionalResourceTypes} expenseTypes={expenseTypes} workItems={visibleWorkItems} onItemsChange={nextItems => replaceDemands('additional', nextItems)} onItemChange={(index, item) => updateDemand('additional', index, item)} onCreate={() => setOpenType('additional')} onDelete={deleteDemandRows} deleting={deleting} /><DemandSection hideRevenue={hideRevenue} type="expense" items={items.expense} loading={rowsLoading} editing={canEditRates && (editing || editingMode)} executionMode={executionStage} deliveryOrganizations={deliveryOrganizations} teamRoles={teamRoles} refreshDemandOptions={refreshDemandOptions} refreshMasterOptions={refreshMasterOptions} additionalResourceTypes={additionalResourceTypes} expenseTypes={expenseTypes} workItems={visibleWorkItems} unavailable={!expensesAvailable} onItemsChange={nextItems => replaceDemands('expense', nextItems)} onItemChange={(index, item) => updateDemand('expense', index, item)} onCreate={() => setOpenType('expense')} onDelete={deleteDemandRows} deleting={deleting} /></DemandExchangeRates.Provider>{hideRevenue && <ProjectAttachments
    key={`${selectedWorkPackage.projectId}/${selectedWorkPackage.id}`}
    projectId={selectedWorkPackage.projectId}
    workPackageId={selectedWorkPackage.id}
    canEdit={(editing || editingMode) && canEditRates && !saving}
    onMessage={onMessage}
  />}<div className={`project-bottom-actions work-package-bottom-actions${saving ? ' is-saving' : ''}`}>
    {!editing ? <button className="primary" type="button" onClick={() => { if (canEditRates) window.dispatchEvent(new Event('workspace-edit-click')) }}>Edit</button> : <><button className="primary demand-recalculate-button" type="button" onClick={recalculate} disabled={saving || recalculating}>{recalculating ? 'Recalculating...' : 'Recalculate'}</button><button className="primary" type="button" onClick={() => { if (canEditRates) window.dispatchEvent(new Event('workspace-save-click')) }} disabled={saving || recalculating}>{saving ? 'Saving...' : 'Save'}</button><button className="secondary" type="button" onClick={cancelEditing} disabled={saving || recalculating}>Cancel</button></>}</div>{openType && <DemandModal hideRevenue={hideRevenue} deliveryOrganizationDivisions={deliveryOrganizationDivisions} type={openType} workPackage={selectedWorkPackage} workItems={workItems} teamRoles={teamRoles} refreshDemandOptions={refreshDemandOptions} refreshMasterOptions={refreshMasterOptions} additionalResourceTypes={additionalResourceTypes} expenseTypes={expenseTypes} onClose={() => setOpenType(null)} onCreated={created} onMessage={onMessage} />}</>
}

function DemandSection({ hideRevenue, type, items, loading, editing, executionMode, deliveryOrganizations, teamRoles, refreshDemandOptions, refreshMasterOptions, additionalResourceTypes, expenseTypes, workItems, unavailable = false, deleting, onItemsChange, onItemChange, onCreate, onDelete }: { refreshMasterOptions: () => void; hideRevenue: boolean; type: DemandType; items: CreateDemandRequest[]; loading: boolean; editing: boolean; executionMode: boolean; deliveryOrganizations: Array<{ code: string; name: string }>; teamRoles: Option[]; refreshDemandOptions: (type: DemandOptionType) => void; additionalResourceTypes: Option[]; expenseTypes: Option[]; workItems: WorkPackageDemandDetailsResponse['workItems']; unavailable?: boolean; deleting: boolean; onItemsChange: (items: CreateDemandRequest[]) => void; onItemChange: (index: number, item: CreateDemandRequest) => void; onCreate: () => void; onDelete: (type: DemandType, items: CreateDemandRequest[]) => void }) {
  const exchangeRates = useContext(DemandExchangeRates)
  const columns: DetailColumn[] = type === 'additional' ? [{key:'type',label:'Type'},{key:'deliveryOrganization',label:'Delivery Organization'},{key:'workItem',label:'Work Item'},{key:'effort',label:'Quantity'},{key:'unit',label:'Unit of Measure'},{key:'standardCost',label:'Standard Cost'},{key:'costPerUnit',label:'Cost / Unit'},{key:'revenuePerUnit',label:'Revenue / Unit'},{key:'cost',label:'Cost (Planned)'},{key:'revenue',label:'Revenue (Planned)'},{key:'margin',label:'Margin'},{key:'billing',label:'Billing Control Category'},{key:'action',label:'',optionLabel:'Remove row'}] : [{key:'expenseType',label:'Expense Type'},{key:'cost',label:'Cost'},{key:'revenue',label:'Revenue'},{key:'margin',label:'Margin'},{key:'billing',label:'Billing Control Category'},{key:'action',label:'',optionLabel:'Remove row'}]
  const { shownColumns, settingsButton, settingsDialog } = useDetailColumns(hideRevenue ? columns.filter(column => !customerDemandColumnKeys.has(column.key)) : columns)
  const actionColumn = columns.find(column => column.key === 'action')!
  const renderedColumns = editing ? [...shownColumns.filter(column => column.key !== 'action'), actionColumn] : shownColumns.filter(column => column.key !== 'action')
  const headers = renderedColumns.map(column => column.label)
  const numericColumns = new Set(type === 'additional' ? ['effort', 'standardCost', 'costPerUnit', 'revenuePerUnit', 'cost', 'revenue', 'margin'] : ['cost', 'revenue', 'margin'])
  const sectionWidths: Record<string, string> = type === 'additional'
    ? { type: 'auto', deliveryOrganization: 'auto', workItem: '132px', effort: '70px', unit: '77px', standardCost: '110px', costPerUnit: editing ? '140px' : '120px', revenuePerUnit: editing ? '140px' : '120px', cost: 'auto', revenue: 'auto', margin: '80px', billing: '138px', action: '32px' }
    : { expenseType: 'auto', cost: 'auto', revenue: 'auto', margin: '80px', billing: '138px', action: '32px' }
  const emptyMessage = loading ? 'Loading data from SAP...' : unavailable ? 'SAP DemandSet read is not implemented for this tenant (HTTP 501).' : `${labels[type]} have not been planned yet.`
  if (type === 'team') return <GroupedTeamSection hideRevenue={hideRevenue} items={items} loading={loading} editing={editing} deleting={deleting} executionMode={executionMode} deliveryOrganizations={deliveryOrganizations} teamRoles={teamRoles} refreshDemandOptions={refreshDemandOptions} refreshMasterOptions={refreshMasterOptions} workItems={workItems} emptyMessage={emptyMessage} onItemsChange={onItemsChange} onCreate={onCreate} onDelete={selected => onDelete(type, selected)} />
  const displayItems = type === 'additional' ? groupAdditionalRows(items) : type === 'expense' ? groupExpenseRows(items) : items
  const changeDisplayedItem = (index: number, updatedItem: CreateDemandRequest) => {
    if (type !== 'additional' && type !== 'expense') {
      onItemChange(index, updatedItem)
      return
    }

    const groupedItem = displayItems[index]
    const memberIds = new Set((groupedItem.resourceDemandId || '').split('|').filter(Boolean))
    const sameGroup = (item: CreateDemandRequest) => type === 'additional'
      ? item.resourceId === groupedItem.resourceId && item.deliveryServiceOrg === groupedItem.deliveryServiceOrg && (item.workitem || '') === (groupedItem.workitem || '') && item.billingControlCategory === groupedItem.billingControlCategory && item.currency === groupedItem.currency
      : item.resourceId === groupedItem.resourceId && item.deliveryServiceOrg === groupedItem.deliveryServiceOrg && item.billingControlCategory === groupedItem.billingControlCategory && item.currency === groupedItem.currency
    const members = items.filter(item => memberIds.size
      ? Boolean(item.resourceDemandId && memberIds.has(item.resourceDemandId))
      : sameGroup(item))
    if (!members.length) return

    const quantityChanged = type === 'additional' && numeric(updatedItem.effort) !== numeric(groupedItem.effort)
    const amountFields = type === 'expense' ? ['expenseCost', 'expenseRevenue'] as const : []
    const oldAmounts = Object.fromEntries(amountFields.map(field => [field, numeric(groupedItem[field])]))
    const allocatedAmounts = { expenseCost: 0, expenseRevenue: 0 }
    let allocatedEffort = 0
    const updatedItems = items.map(item => {
      if (!members.includes(item)) return item
      let effort = item.effort
      if (quantityChanged) {
        const memberIndex = members.indexOf(item)
        const oldTotal = members.reduce((total, member) => total + numeric(member.effort), 0)
        const isLast = memberIndex === members.length - 1
        const share = oldTotal > 0 ? numeric(item.effort) / oldTotal : 1 / members.length
        const nextEffort = isLast
          ? numeric(updatedItem.effort) - allocatedEffort
          : numeric(updatedItem.effort) * share
        effort = String(Number(nextEffort.toFixed(6)))
        allocatedEffort += numeric(effort)
      }
      const nextItem = {
        ...item,
        resourceId: updatedItem.resourceId,
        roleName: updatedItem.roleName,
        deliveryServiceOrg: updatedItem.deliveryServiceOrg,
        deliveryServiceOrgName: updatedItem.deliveryServiceOrgName,
        workitem: updatedItem.workitem,
        billingControlCategory: updatedItem.billingControlCategory,
        effort,
        revenueRateDraft: updatedItem.revenueRateDraft,
        costRateDraft: updatedItem.costRateDraft,
      }
      if (quantityChanged) {
        nextItem.expenseCost = String(numeric(item.costPerHour) * numeric(effort))
        nextItem.expenseRevenue = String(numeric(item.revenuePerHour) * numeric(effort))
      }
      for (const field of amountFields) {
        if (updatedItem[field] === groupedItem[field]) continue
        const oldTotal = oldAmounts[field]
        const share = oldTotal !== 0 ? numeric(item[field]) / oldTotal : 1 / members.length
        const total = numeric(updatedItem[field])
        const amount = item === members[members.length - 1] ? total - allocatedAmounts[field] : total * share
        allocatedAmounts[field] += amount
        nextItem[field] = updatedItem[field] === '' ? '' : String(amount)
      }
      return nextItem
    })
    onItemsChange(updatedItems)
  }
  const addLabel = type === 'additional' ? 'Add Additional Resource' : 'Add Expense'
  return <section className={`card sap-detail-section${editing ? ' editing' : ''} ${type}-demand-section${hideRevenue ? ' internal-demand-section' : ''}`}><div className="card-header"><h2>{labels[type]}</h2><div className="detail-section-header-actions"><div className="work-package-actions">{editing && <button className="primary" type="button" onClick={onCreate}>{addLabel}</button>}</div>{settingsButton}</div></div><div className="sap-detail-table"><DataTable headers={headers} headerClassNames={renderedColumns.map(column => `${numericColumns.has(column.key) ? 'demand-numeric-heading ' : ''}demand-heading-${column.key}`)} columnWidths={demandColumnWidths(renderedColumns, sectionWidths, hideRevenue, '8%')}>{displayItems.length && !loading ? displayItems.map((item, index) => {
    const billingCell = <BillingCategorySelect value={item.billingControlCategory} editing={editing && !executionMode} onChange={value => changeDisplayedItem(index, { ...item, billingControlCategory: value })} />
    const actionCell = editing && <button className="demand-row-remove" type="button" onClick={() => onDelete(type, [item])} aria-label={`Delete ${labels[type]} row ${index + 1}`}>&times;</button>
    const moneyCell = (field: 'expenseCost' | 'expenseRevenue') => {
      if (editing && type === 'expense' && field === 'expenseRevenue' && item.deliveryServiceOrg) {
        return <DemandRateInput item={item} label="Expense revenue" onChange={rate => changeDisplayedItem(index, { ...item, revenueRateDraft: rate })} />
      }
      const sourceCurrency = field === 'expenseCost' ? item.costCurrency || item.currency : item.revenueCurrency || item.currency
      const { projectCurrency, rates } = exchangeRates
      const targetCurrency = projectCurrency || item.currency || sourceCurrency || ''
      const display = convertedMoney(numeric(item[field]), sourceCurrency || targetCurrency, targetCurrency, rates, projectCurrency)
      const displayedAmount = display.amount
      return editing && type === 'expense'
      ? <ExpenseAmountInput
          label={field === 'expenseCost' ? 'Expense cost' : 'Expense revenue'}
          value={item[field] ? String(Number(displayedAmount.toFixed(2))) : ''}
          currency={display.currency}
          onChange={value => {
            const nativeValue = convertAmount(numeric(value), display.currency, sourceCurrency || display.currency, rates, projectCurrency)
            changeDisplayedItem(index, { ...item, [field]: value === '' ? '' : String(nativeValue) })
          }}
        />
      : formatPlannedMoney(String(displayedAmount), display.currency)
    }
    const deliveryCell = type === 'additional' ? <DeliveryOrganizationSelect onOpen={refreshMasterOptions} editable={editing && !executionMode} value={item.deliveryServiceOrg || ''} options={deliveryOrganizations} onChange={value => { const option = deliveryOrganizations.find(candidate => candidate.code === value); changeDisplayedItem(index, { ...item, deliveryServiceOrg: value, deliveryServiceOrgName: option?.name || value }) }} /> : null
    const additionalTypeName = additionalResourceTypes.find(option => option.code === item.resourceId)?.name || item.roleName || item.resourceId || '-'
    const expenseTypeName = expenseTypes.find(option => option.code === item.resourceId)?.name || item.roleName || item.resourceId || '-'
    const additionalTypeCell = editing && !executionMode ? <SearchableTableDropdown value={item.resourceId || ''} onOpen={() => refreshDemandOptions('additional')} options={additionalResourceTypes.map(option => ({ value: option.code, label: `${option.code} - ${option.name}` }))} placeholder="Select type" searchPlaceholder="Search types..." emptyMessage="No resource types found" onChange={value => { const option = additionalResourceTypes.find(candidate => candidate.code === value); changeDisplayedItem(index, { ...item, resourceId: value, roleName: option?.name || value }) }} /> : additionalTypeName
    const expenseTypeCell = editing ? <SearchableTableDropdown value={item.resourceId || ''} onOpen={() => refreshDemandOptions("expense")} options={expenseTypes.map(option => ({ value: option.code, label: `${option.code} - ${option.name}` }))} placeholder="Select expense type" searchPlaceholder="Search expense types..." emptyMessage="No expense types found" onChange={value => { const option = expenseTypes.find(candidate => candidate.code === value); changeDisplayedItem(index, { ...item, resourceId: value, roleName: option?.name || value }) }} /> : expenseTypeName
    const convertedCost = convertedMoney(numeric(item.expenseCost), item.costCurrency || item.currency, item.currency)
    const convertedRevenue = convertedMoney(numeric(item.expenseRevenue), item.revenueCurrency || item.currency, item.currency)
    const convertedMargin = formatRowMargin(String(convertedCost.amount), String(convertedRevenue.amount), convertedCost.currency, convertedRevenue.currency)
    const cellMap: Record<string, ReactNode> = type === 'additional' ? { type:additionalTypeCell, deliveryOrganization:deliveryCell, workItem:<WorkItemPicker editable={editing} value={item.workitem || ''} options={workItems} onChange={value => changeDisplayedItem(index, { ...item, workitem: value })} />, effort:editing ? <EditableCell editable value={item.effort || ''} type="number" onChange={value => changeDisplayedItem(index, { ...item, effort: value })} /> : item.effort || '-', unit:item.unitOfMeasure || 'Activity unit', standardCost:formatStandardCost(item, exchangeRates), costPerUnit:editing && item.deliveryServiceOrg ? <DemandRateInput cost item={item} label="Cost per unit" onChange={rate => changeDisplayedItem(index, { ...item, costRateDraft: rate })} /> : formatConvertedMoney(numeric(item.costPerHour), item.costCurrency || item.currency, item.currency), revenuePerUnit:editing && item.deliveryServiceOrg ? <DemandRateInput item={item} label="Revenue per unit" onChange={rate => changeDisplayedItem(index, { ...item, revenueRateDraft: rate })} /> : formatConvertedMoney(numeric(item.revenuePerHour), item.revenueCurrency || item.currency, item.currency), cost:moneyCell('expenseCost'), revenue:moneyCell('expenseRevenue'), margin:convertedMargin, billing:billingCell, action:actionCell } : { expenseType:expenseTypeCell, cost:moneyCell('expenseCost'), revenue:moneyCell('expenseRevenue'), margin:convertedMargin, billing:billingCell, action:actionCell }
    return <tr key={`${type}-${item.resourceDemandId || 'row'}-${index}`}>{renderedColumns.map(column => <td key={column.key} className={`demand-cell-${column.key}`}>{cellMap[column.key]}</td>)}</tr>
  }) : <tr><td className="sap-empty-row-cell" colSpan={Math.max(headers.length,1)}>{loading ? <span className="sap-detail-loading" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading data from SAP...</span></span> : emptyMessage}</td></tr>}</DataTable></div>{settingsDialog}</section>
}

function GroupedTeamSection({ hideRevenue, items, loading, editing, deleting, executionMode, deliveryOrganizations, teamRoles, refreshDemandOptions, refreshMasterOptions, workItems, emptyMessage, onItemsChange, onCreate, onDelete }: { refreshMasterOptions: () => void; hideRevenue: boolean; items: CreateDemandRequest[]; loading: boolean; editing: boolean; deleting: boolean; executionMode: boolean; deliveryOrganizations: Array<{ code: string; name: string }>; teamRoles: Option[]; refreshDemandOptions: (type: DemandOptionType) => void; workItems: WorkPackageDemandDetailsResponse['workItems']; emptyMessage: string; onItemsChange: (items: CreateDemandRequest[]) => void; onCreate: () => void; onDelete: (items: CreateDemandRequest[]) => void }) {
  const exchangeRates = useContext(DemandExchangeRates)
  const [selectedResources, setSelectedResources] = useState<{ resources: StaffedResource[]; plannedEffort: number } | null>(null)
  const groups = groupTeamRows(items).map(item => {
    const memberIds = new Set((item.resourceDemandId || '').split('|').filter(Boolean))
    const members = items.filter(member => memberIds.size
      ? Boolean(member.resourceDemandId && memberIds.has(member.resourceDemandId))
      : teamGroupKey(member) === teamGroupKey(item))
    return { item, members, resources: item.staffedResources || [] }
  })
  const columns: DetailColumn[] = [{key:'role',label:'Role'},{key:'deliveryOrganization',label:'Delivery Organization'},{key:'workItem',label:'Work Item'},{key:'effort',label:'Effort (Planned)'},{key:'staffedResource',label:'Staffed Resource'},{key:'staffedEffort',label:'Effort (Staffed)'},{key:'standardCost',label:'Standard Cost'},{key:'costPerHour',label:'Cost / Hr'},{key:'revenuePerHour',label:'Revenue / Hr'},{key:'cost',label:'Cost (Planned)'},{key:'revenue',label:'Revenue (Planned)'},{key:'margin',label:'Margin'},{key:'billing',label:'Billing Control Category'},{key:'action',label:'',optionLabel:'Remove row'}]
  const { shownColumns, settingsButton, settingsDialog } = useDetailColumns(hideRevenue ? columns.filter(column => !customerDemandColumnKeys.has(column.key)) : columns)
  const actionColumn = columns.find(column => column.key === 'action')!
  const renderedColumns = editing ? [...shownColumns.filter(column => column.key !== 'action'), actionColumn] : shownColumns.filter(column => column.key !== 'action')
  const headers = renderedColumns.map(column => column.label)
  const teamWidths: Record<string, string> = {
    role: '150px', deliveryOrganization: '154px', workItem: '116px', effort: '92px', staffedResource: '94px', staffedEffort: '76px',
    standardCost: '90px', costPerHour: '124px', revenuePerHour: '142px', cost: 'auto', revenue: 'auto', margin: '70px', billing: '124px', action: '32px',
  }
  const numericColumns = new Set(['effort', 'staffedEffort', 'standardCost', 'costPerHour', 'revenuePerHour', 'cost', 'revenue', 'margin'])
  return <>
    <section className={`card sap-detail-section team-demand-section${editing ? ' editing' : ''}${hideRevenue ? ' internal-demand-section' : ''}`}>
      <div className="card-header"><h2>Team</h2><div className="detail-section-header-actions"><div className="work-package-actions">{editing && <button className="primary" type="button" onClick={onCreate}>Add Team Role</button>}</div>{settingsButton}</div></div>
      <div className="sap-detail-table"><DataTable headers={headers} headerClassNames={renderedColumns.map(column => `${numericColumns.has(column.key) ? 'demand-numeric-heading ' : ''}demand-heading-${column.key}`)} columnWidths={demandColumnWidths(renderedColumns, teamWidths, hideRevenue, '7%')}>
        {groups.length && !loading ? groups.map(({ item, members, resources }, groupIndex) => {
          const assigned = resources.length > 0
          const editAll = editing && !assigned && !executionMode
          const change = (fields: Partial<CreateDemandRequest>) => {
            const targetResourceId = String(fields.resourceId ?? item.resourceId ?? '').trim().toUpperCase()
            const needsValidWholeEffort = targetResourceId === 'T002'
              && members.some(member => !Number.isInteger(numeric(member.effort)) || numeric(member.effort) <= 0)
            const targetEffort = fields.effort ?? (needsValidWholeEffort ? String(Math.round(numeric(item.effort))) : undefined)
            const effortChanged = targetEffort != null && (needsValidWholeEffort || numeric(targetEffort) !== numeric(item.effort))
            if (effortChanged && targetResourceId === 'T002' && !Number.isInteger(numeric(targetEffort))) return
            const wholeEfforts = effortChanged && targetResourceId === 'T002'
              ? allocatePositiveWholeEffort(numeric(targetEffort), members) || allocateWholeEffort(numeric(targetEffort), members)
              : undefined
            let allocatedEffort = 0
            const updatedItems = items.map(current => {
              if (!members.includes(current)) return current
              const memberIndex = members.indexOf(current)
              const oldEffort = numeric(item.effort)
              const share = oldEffort > 0 ? numeric(current.effort) / oldEffort : 1 / Math.max(members.length, 1)
              const memberEffort = effortChanged
                ? wholeEfforts
                  ? wholeEfforts[memberIndex]
                  : memberIndex === members.length - 1 ? numeric(targetEffort) - allocatedEffort : numeric(targetEffort) * share
                : numeric(current.effort)
              if (effortChanged) allocatedEffort += memberEffort
              const next = { ...current, ...fields }
              if (effortChanged) {
                next.effort = String(Number(memberEffort.toFixed(6)))
                next.expenseCost = String(numeric(item.costPerHour) * memberEffort)
                next.expenseRevenue = String(numeric(item.revenuePerHour) * memberEffort)
              } else {
                if (fields.expenseCost != null && members.length > 1) next.expenseCost = String(numeric(fields.expenseCost) * (numeric(item.expenseCost) ? numeric(current.expenseCost) / numeric(item.expenseCost) : 1 / members.length))
                if (fields.expenseRevenue != null && members.length > 1) next.expenseRevenue = String(numeric(fields.expenseRevenue) * (numeric(item.expenseRevenue) ? numeric(current.expenseRevenue) / numeric(item.expenseRevenue) : 1 / members.length))
              }
              return next
            })
            onItemsChange(updatedItems)
          }
          const staffedResource = resources.length === 1 ? <span>{resources[0].name}</span> : resources.length > 1 ? <button type="button" className="staffed-resource-count" onClick={() => setSelectedResources({ resources, plannedEffort: numeric(item.effort) })} title="View staffed resources"><span>{resources.length}</span></button> : <span className="sap-value-link">{editing ? 'Not Staffed' : 'Unassigned'}</span>
          const cells: Record<string, ReactNode> = {
            role: <RoleSelect editable={editAll} item={item} options={teamRoles} onOpen={() => refreshDemandOptions('team')} onChange={code => change({ roleName: teamRoles.find(option => option.code === code)?.name || code, resourceId: code })} />,
            deliveryOrganization: <DeliveryOrganizationSelect onOpen={refreshMasterOptions} editable={editAll} value={item.deliveryServiceOrg || ''} options={deliveryOrganizations} onChange={value => { const option = deliveryOrganizations.find(option => option.code === value); const above = groups[groupIndex - 1]?.item; const costPerHour = above?.costPerHour || item.costPerHour || ''; const revenuePerHour = above?.revenuePerHour || item.revenuePerHour || ''; change({ deliveryServiceOrg: value, deliveryServiceOrgName: option?.name || value, costPerHour, revenuePerHour, expenseCost: String(numeric(costPerHour) * numeric(item.effort)), expenseRevenue: String(numeric(revenuePerHour) * numeric(item.effort)) }) }} />,
            workItem: <WorkItemPicker editable={editing && !executionMode} value={item.workitem || ''} options={workItems} onChange={value => change({ workitem: value })} />,
            effort: editing ? <span className="team-effort-edit"><EditableCell editable type="number" step={item.resourceId?.trim().toUpperCase() === 'T002' ? 1 : 'any'} value={item.effort || ''} onChange={value => change({ effort: value })} /><span>h</span></span> : <>{item.effort ? `${formatNumber(numeric(item.effort))} h` : '-'}</>,
            staffedResource,
            staffedEffort: <>{formatNumber(resources.length ? resources.reduce((total, resource) => total + numeric(resource.effort), 0) : 0)} h</>,
            standardCost: formatStandardCost(item, exchangeRates),
            costPerHour: editing && item.deliveryServiceOrg ? <DemandRateInput cost item={item} label="Cost per hour" onChange={rate => onItemsChange(items.map(member => members.includes(member) ? { ...member, costRateDraft: rate } : member))} /> : formatConvertedMoney(numeric(item.costPerHour || '0'), item.costCurrency || item.currency, item.currency),
            revenuePerHour: editing && isBillable(item) && item.deliveryServiceOrg ? <DemandRateInput item={item} label="Revenue per hour" onChange={rate => onItemsChange(items.map(member => members.includes(member) ? { ...member, revenueRateDraft: rate } : member))} /> : formatConvertedMoney(numeric((isBillable(item) ? item.savedTeamRevenueRate?.amount : undefined) ?? item.revenuePerHour), (isBillable(item) ? item.savedTeamRevenueRate?.currency : undefined) || item.revenueCurrency || item.currency, item.currency),
            cost: formatDemandPlannedCost(item, exchangeRates),
            revenue: formatPlannedConvertedMoney(numeric(item.expenseRevenue || '0'), item.revenueCurrency || item.currency, item.currency),
            margin: (() => { const cost = convertedMoney(numeric(item.expenseCost), item.costCurrency || item.currency, item.currency); const revenue = convertedMoney(numeric(item.expenseRevenue), item.revenueCurrency || item.currency, item.currency); return formatRowMargin(String(cost.amount), String(revenue.amount), cost.currency, revenue.currency) })(),
            billing: <BillingCategorySelect value={item.billingControlCategory} editing={editAll} onChange={value => change({ billingControlCategory: value })} />,
            action: editing && <button className="demand-row-remove" type="button" onClick={() => onDelete([item])} disabled={deleting} aria-label={`Delete team row ${groupIndex + 1}`}>&times;</button>,
          }
          return <tr key={`team-group-${item.resourceDemandId || items.indexOf(item)}`}>{renderedColumns.map(column => <td key={column.key} className={`demand-cell-${column.key}`}>{cells[column.key]}</td>)}</tr>
        }) : <tr><td colSpan={Math.max(headers.length, 1)} className="work-package-empty">{loading ? <span className="sap-detail-loading" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Loading data from SAP...</span></span> : emptyMessage}</td></tr>}
      </DataTable></div>
      {settingsDialog}
    </section>
    {selectedResources && <StaffedResourcesModal {...selectedResources} onClose={() => setSelectedResources(null)} />}
  </>
}

function StaffedResourcesModal({ resources, plannedEffort, onClose }: { resources: StaffedResource[]; plannedEffort: number; onClose: () => void }) {
  return <div className="work-package-modal-backdrop" role="presentation"><div className="work-package-modal staffed-resources-modal" role="dialog" aria-modal="true" aria-labelledby="staffed-resources-title"><div className="staffed-resources-header"><div><h2 id="staffed-resources-title">Staffed Resources <span>· {resources.length} resource(s)</span></h2></div><button className="staffed-resources-close" type="button" onClick={onClose} aria-label="Close staffed resources">×</button></div><div className="staffed-resources-table-wrap"><table className="staffed-resources-table"><thead><tr><th>#</th><th>RESOURCE</th><th>DESIGNATION</th><th>ALLOCATION %</th><th>PLANNED EFFORT</th><th>BILLING</th><th>ASSIGNMENT PERIOD</th></tr></thead><tbody>{resources.map((resource, index) => {
    const allocation = plannedEffort > 0 && resource.effort?.trim() ? numeric(resource.effort) / plannedEffort : null
    const allocationLabel = allocation === null ? '-' : allocation.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 2 })
    return <tr key={`${resource.id || resource.name}-${index}`}><td>{index + 1}</td><td><div className="staffed-resource-name"><span className="staffed-resource-avatar">{resource.name.split(/\s+/).map(part => part[0]).join('').slice(0, 2).toUpperCase()}</span><span><strong>{resource.name}</strong>{resource.id && <small>{resource.id}</small>}</span></div></td><td>Team Resource</td><td><span className={`staffed-allocation ${allocation === 0.5 ? 'shared' : ''}`}>{allocationLabel}</span></td><td>{resource.effort ? `${formatNumber(numeric(resource.effort))} h` : '-'}</td><td><span className="staffed-billing">{resource.billing || 'Billable'}</span></td><td>{resource.assignmentPeriod || '-'}</td></tr>
  })}</tbody></table></div><div className="staffed-resources-footer"><button className="primary" type="button" onClick={onClose}>Close</button></div></div></div>
}

function BillingCategorySelect({ value, editing, onChange }: { value?: string; editing: boolean; onChange: (value: string) => void }) {
  const category = value?.toLowerCase().includes('non') ? 'Non-Billable' : 'Billable'
  return <select className="billing-category-select" value={category} data-editing={editing} disabled={!editing} onChange={event => onChange(event.target.value)} aria-label="Billing Category"><option value="Billable">Billable</option><option value="Non-Billable">Non-Billable</option></select>
}

function withDefaultBillingCategory(item: CreateDemandRequest): CreateDemandRequest {
  return { ...item, billingControlCategory: item.billingControlCategory?.trim() || 'Billable' }
}

let activeExchangeRates: Record<string, ExchangeRateValue> = {}
let activeProjectCurrency = ''
function convertAmount(amount: number, fromCurrency?: string, toCurrency?: string, rates = activeExchangeRates, projectCurrency = activeProjectCurrency) {
  return convertAmountWithRates(amount, fromCurrency, toCurrency, rates, projectCurrency)
}

function convertedMoney(amount: number, fromCurrency?: string, toCurrency?: string, rates = activeExchangeRates, projectCurrency = activeProjectCurrency) {
  return convertedMoneyWithRates(amount, fromCurrency, toCurrency, rates, projectCurrency)
}

function formatDemandPlannedCost(item: CreateDemandRequest, { projectCurrency, rates }: { projectCurrency: string; rates: Record<string, ExchangeRateValue> }) {
  const targetCurrency = projectCurrency || item.currency
  const value = convertedMoney(plannedDemandCost(item), item.costCurrency || item.currency || targetCurrency, targetCurrency, rates, projectCurrency)
  return formatPlannedMoney(String(value.amount), value.currency)
}

function formatStandardCost(item: CreateDemandRequest, { projectCurrency, rates }: { projectCurrency: string; rates: Record<string, ExchangeRateValue> }) {
  const rate = item.standardCost
  if (rate?.costPerHour == null) return '-'
  const targetCurrency = projectCurrency || item.currency
  const value = convertedMoney(Number(rate.costPerHour), rate.currency || item.currency, targetCurrency, rates, projectCurrency)
  return formatMoney(String(value.amount), value.currency)
}
function formatMoney(value?: string, currency?: string) {
  if (value == null || value === '') return '-'
  const amount = Number(value)
  if (!Number.isFinite(amount)) return `${value} ${currency || ''}`.trim()
  const code = currencyCode(currency)
  return `${amount.toLocaleString(code === 'INR' ? 'en-IN' : undefined, { maximumFractionDigits: 2 })} ${code}`.trim()
}
function formatConvertedMoney(amount: number, fromCurrency?: string, toCurrency?: string) {
  const value = convertedMoney(amount, fromCurrency, toCurrency)
  return formatMoney(String(value.amount), value.currency)
}
function formatPlannedMoney(value?: string, currency?: string, preserveCents = false) {
  if (value == null || value === '') return '-'
  const amount = Number(value)
  if (!Number.isFinite(amount)) return `${value} ${currency || ''}`.trim()
  const code = currencyCode(currency)
  const roundedAmount = preserveCents ? amount : Math.round(amount)
  return `${roundedAmount.toLocaleString(code === 'INR' ? 'en-IN' : undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${code}`.trim()
}
function formatPlannedConvertedMoney(amount: number, fromCurrency?: string, toCurrency?: string, preserveCents = false) {
  const value = convertedMoney(amount, fromCurrency, toCurrency)
  return formatPlannedMoney(String(value.amount), value.currency, preserveCents)
}
function numeric(value?: string | number | null) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0 }

function restoreAdditionalResourceRates(item: CreateDemandRequest): CreateDemandRequest {
  const quantity = numeric(item.effort)
  if (item.type !== 'additional' || quantity <= 0) return item

  // SAP can return zero unit rates alongside nonzero saved planned amounts.
  const restoreRate = (rate: string | undefined, plannedAmount?: string) =>
    numeric(rate) === 0 && numeric(plannedAmount) !== 0
      ? String(numeric(plannedAmount) / quantity)
      : rate

  return {
    ...item,
    costPerHour: restoreRate(item.costPerHour, item.expenseCost),
    revenuePerHour: restoreRate(item.revenuePerHour, item.expenseRevenue),
  }
}

// Group the complete payload, not just a role or work item. Keep settlement
// order aligned with the caller's rows, even when one lookup fails.
async function distinctCosts(inputs: (Parameters<typeof projectService.getDemandCostRate>[0] | null)[]) {
  const groups = new Map(inputs.filter(x => x !== null).map(x => [JSON.stringify(x), x] as const))
  const values = await limitedMap([...groups.values()], async payload =>
    (await Promise.allSettled([projectService.getDemandCostRate(payload)]))[0], undefined, 'detail')
  const byKey = new Map([...groups.keys()].map((key, i) => [key, values[i]]))
  return inputs.map(x => x ? byKey.get(JSON.stringify(x))! : { status: 'fulfilled' as const, value: null })
}

type Difference = { field: string; expected: unknown; actual: unknown }
type DemandRows = Record<DemandType, CreateDemandRequest[]>

function sapNumberEqual(a: unknown, b: unknown, decimals: number) {
  const missing = (value: unknown) => value == null || String(value).trim() === ''
  if (missing(a) || missing(b)) return missing(a) && missing(b)
  const quantize = (n: number) => Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON * Math.abs(n)) * 10 ** decimals)
  return Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && quantize(Number(a)) === quantize(Number(b))
}

function demandKey(row: CreateDemandRequest) {
  return JSON.stringify([row.type, row.resourceId || row.roleName, row.deliveryServiceOrg, row.workitem]
    .map(value => String(value ?? '').trim()))
}

// SAP can split a logical demand over monthly lines. Compare only touched
// SAP keys and the totals they contribute, without mixing currencies or units.
function demandDifferences(expected: DemandRows, actual: DemandRows, touched: Set<string>) {
  const differences: Difference[] = []
  const index = (rows: DemandRows) => {
    const groups = new Map<string, CreateDemandRequest[]>()
    for (const row of Object.values(rows).flat()) {
      const key = demandKey(row)
      if (!touched.has(key)) continue
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(row)
    }
    return groups
  }
  const before = index(expected), after = index(actual)
  for (const key of touched) {
    const want = before.get(key) || [], got = after.get(key) || []
    if (!want.length || !got.length) {
      if (want.length !== got.length) differences.push({ field: 'demandPresent', expected: !!want.length, actual: !!got.length })
      continue
    }
    for (const field of ['effort', 'expenseCost', 'expenseRevenue'] as const) {
      const totals = (rows: CreateDemandRequest[]) => {
        const sums = new Map<string, number>()
        for (const row of rows) {
          const unit = field === 'effort' ? row.unitOfMeasure : field === 'expenseCost' ? row.costCurrency || row.currency : row.revenueCurrency || row.currency
          const code = (unit || '').trim().toUpperCase()
          sums.set(code, (sums.get(code) ?? 0) + Number(row[field] ?? 0))
        }
        return sums
      }
      const left = totals(want), right = totals(got)
      if ([...left.keys()].sort().join('|') !== [...right.keys()].sort().join('|')) {
        differences.push({ field: field === 'effort' ? 'unitOfMeasure' : field === 'expenseCost' ? 'costCurrency' : 'revenueCurrency',
          expected: [...left.keys()], actual: [...right.keys()] })
        continue
      }
      for (const [code, amount] of left) {
        const digits = field === 'effort' ? 3 : /^[A-Z]{3}$/.test(code)
          ? new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits ?? 2 : 2
        if (!sapNumberEqual(amount, right.get(code), digits)) differences.push({ field, expected: amount, actual: right.get(code) })
      }
    }
  }
  return differences
}

function verificationWarning(message: string) {
  return Object.assign(new Error(message), { name: 'SapReadbackWarning' })
}

async function confirmRead<T extends { differences: Difference[] }>(read: () => Promise<T>) {
  for (const delay of [0, 250, 500, 1000]) {
    if (delay) await new Promise(resolve => window.setTimeout(resolve, delay))
    const result = await read()
    if (!result.differences.length || delay === 1000) return result
  }
  throw new Error('Verification did not run.')
}

async function loadSavedTeamRevenueRates(demands: CreateDemandRequest[], workPackage: SelectedWorkPackage, onFailure?: () => void) {
  if (!workPackage.customerCode || !demands.some(item => item.type === 'team' && isBillable(item) && item.resourceId && item.deliveryServiceOrg)) return []
  const rows = demands.map(item => ({
    type: item.type,
    material: item.type === 'team' && isBillable(item) && item.deliveryServiceOrg ? item.resourceId : '',
    deliveryServiceOrg: item.deliveryServiceOrg || '',
    workItem: item.workitem || '',
    workPackage: workPackage.id,
  }))
  const result = await projectService.recalculateDemandRevenueRates({
    projectId: workPackage.projectId,
    customer: workPackage.customerCode,
    workPackageStartDate: workPackage.startDate,
    workPackageEndDate: workPackage.endDate,
    onlyTable507: true,
    rows,
  }).catch(() => { onFailure?.(); return null })
  return result?.rates.map(rate => rate?.currency && Number.isFinite(rate.rate)
    ? { amount: String(rate.rate), currency: rate.currency }
    : undefined) || []
}

async function loadStandardCosts(demands: CreateDemandRequest[], workPackage: SelectedWorkPackage, onFailure?: () => void, opening = false) {
  // Schedule distinct lookups, so repeated demand rows never occupy multiple slots.
  const items = demands.map(demand => restoreAdditionalResourceRates(demand))
  const groups = new Map<string, number[]>()
  items.forEach((item, index) => {
    if (item.standardCost != null || item.type === 'expense' || !item.resourceId || !item.deliveryServiceOrg) return
    const key = JSON.stringify([item.resourceId, item.deliveryServiceOrg, item.workitem || ''])
    const indices = groups.get(key)
    if (indices) indices.push(index)
    else groups.set(key, [index])
  })
  await limitedMap([...groups.values()], async indices => {
    const item = items[indices[0]]
    if (!item.resourceId || !item.deliveryServiceOrg) return
    const rate = await projectService.getDemandCostRate({
        includeStandardCost: true,
        projectId: workPackage.projectId,
        workPackageId: workPackage.id,
        workPackageStartDate: workPackage.startDate,
        workPackageEndDate: workPackage.endDate,
        wbsElementExternalID: workPackage.wbsElementExternalID,
        workItem: item.workitem,
        activityType: item.resourceId,
        deliveryServiceOrg: item.deliveryServiceOrg,
        companyCode: workPackage.companyCode,
      }).catch(() => { onFailure?.(); return null })
    for (const index of indices) items[index] = { ...items[index], standardCost: rate?.standardCost }
  }, undefined, opening ? 'openingRates' : 'detail')
  return items
}

function retainRateCurrencies(refreshed: CreateDemandRequest[], current: CreateDemandRequest[]) {
  const signature = (item: CreateDemandRequest) => [item.type, item.resourceId, item.deliveryServiceOrg, item.workitem, item.effort].join('|')
  const available = new Map<string, CreateDemandRequest[]>()
  for (const item of current) {
    const key = signature(item)
    available.set(key, [...(available.get(key) || []), item])
  }
  return refreshed.map(item => {
    const candidates = available.get(signature(item)) || []
    const previousIndex = candidates.findIndex(candidate => candidate.resourceDemandId === item.resourceDemandId)
    const previous = previousIndex >= 0 ? candidates.splice(previousIndex, 1)[0] : candidates.shift()
    return {
      ...item,
      // The post-save demand reload is authoritative. Keeping the recalculation
      // draft currency here can make the freshly loaded SAP amount get converted
      // a second time (for example, INR interpreted as USD).
      standardCost: item.standardCost ?? previous?.standardCost,
      costCurrency: item.costCurrency || previous?.costCurrency,
      revenueCurrency: item.revenueCurrency || previous?.revenueCurrency,
    }
  })
}
function withDemandRevenue(item: CreateDemandRequest, rate: string, currency?: string): CreateDemandRequest {
  const quantity = numeric(item.effort) || (item.type === 'expense' ? 1 : 0)
  return {
    ...item,
    savedTeamRevenueRate: undefined,
    revenuePerHour: rate,
    revenueCurrency: currency,
    expenseRevenue: String(numeric(rate) * quantity),
  }
}
function formatCurrencyTotals(totals: Array<{ currency: string; amount: number }>, fallbackCurrency?: string, preserveCents = false) {
  return totals.length
    ? totals.map(total => formatPlannedMoney(String(total.amount), total.currency, preserveCents)).join(' + ')
    : formatPlannedMoney('0', fallbackCurrency)
}
function formatNumber(value: number) { return value.toLocaleString(undefined, { maximumFractionDigits: 3 }) }
function formatRowMargin(cost?: string, revenue?: string, costCurrency?: string, revenueCurrency?: string) { const currenciesDiffer = costCurrency && revenueCurrency && costCurrency !== revenueCurrency; const value = currenciesDiffer ? 'N/A' : numeric(revenue) > 0 ? formatMargin(calculatedMargin(cost, revenue)) : 'N/A'; return <span className="sap-row-margin">{value}</span> }
const businessUnitOptions = [
  { value: '01', label: 'UPG' },
  { value: '02', label: 'Conduent' },
  { value: '03', label: 'Convergence' },
  { value: '04', label: 'Fiserv' },
  { value: '05', label: 'FTS' },
  { value: '06', label: 'Govt' },
  { value: '07', label: 'Healthcare' },
  { value: '08', label: 'MDE' },
  { value: '09', label: 'Nokia Plus' },
  { value: '10', label: 'TMH' },
  { value: '11', label: 'Talent' },
  { value: '12', label: 'Turbify' },
  { value: '13', label: 'Zyter' },
]

function DemandModal({ hideRevenue, deliveryOrganizationDivisions, type, workPackage, workItems, teamRoles, refreshDemandOptions, refreshMasterOptions, additionalResourceTypes, expenseTypes, onClose, onCreated, onMessage }: { refreshMasterOptions: () => void; hideRevenue: boolean; deliveryOrganizationDivisions: NonNullable<ProjectMasterData['deliveryOrganizationDivisions']>; type: DemandType; workPackage: SelectedWorkPackage | null; workItems: WorkPackageDemandDetailsResponse['workItems']; teamRoles: Option[]; refreshDemandOptions: (type: DemandOptionType) => void; additionalResourceTypes: Option[]; expenseTypes: Option[]; onClose: () => void; onCreated: (item: CreateDemandRequest) => Promise<void>; onMessage: (state: DialogState) => void }) {
  const [form, setForm] = useState(blank(type, workPackage)); const set = <K extends keyof CreateDemandRequest>(key: K, value: CreateDemandRequest[K]) => setForm(current => ({ ...current, [key]: value }))
  const [working, setWorking] = useState(false)
  const [division, setDivision] = useState('')
  const matchingOrganizations = deliveryOrganizationDivisions.filter(org => org.division === division)
  const changeDivision = (value: string) => {
    if (value === division) return
    setDivision(value)
    setForm(current => ({ ...current, deliveryServiceOrg: '', deliveryServiceOrgName: '' }))
  }
  const availableTeamRoles = teamRoles.length ? teamRoles : Object.entries(roleNames).map(([code, name]) => ({ code, name }))
  const setRole = (code: string) => setForm(current => ({ ...current, resourceId: code, roleName: availableTeamRoles.find(role => role.code === code)?.name || code }))
  const setAdditionalResourceType = (code: string) => setForm(current => ({ ...current, resourceId: code, roleName: additionalResourceTypes.find(resourceType => resourceType.code === code)?.name || code }))
  const setExpenseType = (code: string) => setForm(current => ({ ...current, resourceId: code, roleName: expenseTypes.find(expenseType => expenseType.code === code)?.name || code }))
  const save = async () => {
    if (working) return
    if (type === 'team' && (!form.resourceId || !matchingOrganizations.some(org => org.code === form.deliveryServiceOrg) || !Number(form.effort) || Number(form.effort) <= 0)) {
      onMessage({ type: 'error', title: 'Required information missing', message: 'Select a Business Unit, Role, and Delivery Organization, then enter Effort greater than zero.' })
      return
    }
    if (type === 'additional' && (!form.resourceId.trim() || !matchingOrganizations.some(org => org.code === form.deliveryServiceOrg) || !Number(form.effort) || Number(form.effort) <= 0)) {
      onMessage({ type: 'error', title: 'Required information missing', message: 'Select a Business Unit, Type, and Delivery Organization, then enter Quantity greater than zero.' })
      return
    }
    if (type === 'expense' && (!form.resourceId.trim() || !Number(form.expenseCost) || Number(form.expenseCost) <= 0)) {
      onMessage({ type: 'error', title: 'Required information missing', message: 'Enter an Expense Type and Cost greater than zero.' })
      return
    }
    const submission = type === 'team' ? { ...form, expenseRevenue: form.expenseRevenue || '0', billingControlCategory: form.billingControlCategory || 'Billable' } : form
    setWorking(true)
    try {
      await onCreated(submission)
      onClose()
    } catch (error) {
      onMessage({ type: 'error', title: 'Unable to add demand', message: error instanceof Error ? error.message : 'Unable to load the demand rates from SAP.' })
    } finally {
      setWorking(false)
    }
  }
  const businessUnitPicker = <div className="field"><label>Business Unit <span className="required">*</span></label><SearchableTableDropdown value={division} options={businessUnitOptions} placeholder="Select business unit" searchPlaceholder="Search business units..." emptyMessage="No business units available" onChange={changeDivision} /></div>
  const workItemPicker = <div className="field"><label>Work Item</label><WorkItemPicker editable value={form.workitem || ''} options={workItems} onChange={value => set('workitem', value)} /></div>
  const organizationPicker = <div className="field"><label>Delivery Organization <span className="required">*</span></label><SearchableTableDropdown value={form.deliveryServiceOrg || ''} onOpen={refreshMasterOptions} options={matchingOrganizations.map(org => ({ value: org.code, label: org.name }))} disabled={!division} placeholder="Select delivery organization" searchPlaceholder="Search organizations..." emptyMessage={<small style={{ fontSize: 12 }}>No delivery organizations mapped to this business unit</small>} onChange={value => { const org = matchingOrganizations.find(option => option.code === value); setForm(current => ({ ...current, deliveryServiceOrg: value, deliveryServiceOrgName: org?.name || value })) }} /></div>
  return <div className={`work-package-modal-backdrop demand-entry-backdrop${type === 'team' ? ' team-demand-backdrop' : ''}`}><div className={`work-package-modal demand-entry-modal${type === 'team' ? ' team-demand-modal' : type === 'additional' ? ' additional-demand-modal' : ' expense-demand-modal'}${hideRevenue && type === 'expense' ? ' internal-expense-modal' : ''}`} role="dialog" aria-modal="true" aria-labelledby="demand-modal-title"><div className="work-package-modal-header"><div><p className="work-package-step">Work package detail</p><h2 id="demand-modal-title">{type === 'team' ? 'Add Role' : type === 'additional' ? 'Add a Resource' : 'Add an Expense'}</h2></div><button className="text-button" type="button" onClick={onClose}>Close</button></div><div className={`work-package-form-grid${type === 'team' ? ' team-demand-form-grid' : ''}`}>
    {type === 'team' && <>{businessUnitPicker}<div className="field"><label>Role <span className="required">*</span></label><SearchableTableDropdown value={form.resourceId} onOpen={() => refreshDemandOptions('team')} options={availableTeamRoles.map(role => ({ value: role.code, label: `${role.code} - ${role.name}` }))} placeholder="Select role" searchPlaceholder="Search roles..." emptyMessage="No roles found" onChange={setRole} /></div>{organizationPicker}{workItemPicker}<Input label="Effort" type="number" value={form.effort || ''} onChange={v => set('effort', v)} />
    </>}
    {type === 'additional' && <>{businessUnitPicker}<div className="field"><label>Type <span className="required">*</span></label><SearchableTableDropdown value={form.resourceId} onOpen={() => refreshDemandOptions('additional')} options={additionalResourceTypes.map(resourceType => ({ value: resourceType.code, label: `${resourceType.code} - ${resourceType.name}` }))} placeholder="Select type" searchPlaceholder="Search types..." emptyMessage="No resource types found" onChange={setAdditionalResourceType} /></div>{organizationPicker}{workItemPicker}<Input label="Quantity" type="number" value={form.effort || ''} onChange={v => set('effort', v)} /></>}
    {type === 'expense' && <><div className="field"><label>Expense Type <span className="required">*</span></label><SearchableTableDropdown value={form.resourceId} onOpen={() => refreshDemandOptions("expense")} options={expenseTypes.map(expenseType => ({ value: expenseType.code, label: `${expenseType.code} - ${expenseType.name}` }))} placeholder="Select expense type" searchPlaceholder="Search expense types..." emptyMessage="No expense types found" onChange={setExpenseType} /></div><Input label="Cost" type="number" value={form.expenseCost || ''} onChange={v => set('expenseCost', v)} />{!hideRevenue && <Input label="Revenue" type="number" value={form.expenseRevenue || ''} onChange={v => set('expenseRevenue', v)} />}{!hideRevenue && <div className="field"><label>Billing Control Category <span className="required">*</span></label><select value={form.billingControlCategory || 'Billable'} onChange={event => set('billingControlCategory', event.target.value)}><option value="Billable">Billable</option><option value="Non-Billable">Non-Billable</option></select></div>}</>}
    </div><div className="form-actions">{working && <div className="sap-detail-loading" role="status" aria-live="polite"><span className="sap-loading-dots" aria-hidden="true"><i /><i /><i /></span><span>Fetching demand rates from SAP...</span></div>}<button className="secondary" type="button" onClick={onClose} disabled={working}>Cancel</button><button className="primary" type="button" onClick={save} disabled={working}>{working ? 'Adding...' : 'Add'}</button></div></div></div>
}

function apiErrorMessage(error: unknown) { if (!(error instanceof ApiError)) return 'Unable to create demand in SAP.'; const details = error.details as { errors?: Record<string, string> } | null; const validationMessages = Object.values(details?.errors || {}); return validationMessages.length ? validationMessages.join(' ') : error.message }
function Input({ label, value, onChange, type = 'text', required = true }: { label: string; value: string; onChange: (value: string) => void; type?: string; required?: boolean }) { return <div className="field"><label>{label} {required && <span className="required">*</span>}</label><input type={type} value={value} onChange={e => onChange(e.target.value)} /></div> }
