import { useEffect, useRef, useState } from 'react'
import { apiUrl, invalidateReads, request } from '../config/api'
import type { DialogState } from '../components/dialogs/Dialog'
import type { WorkspaceDirtyRequest, WorkspaceSaveRequest } from './ProjectWorkspace'

type ProjectAttachment = {
  keys: Record<string, string>
  fileName: string
  url?: string
  documentType: string
  size: number
  uploadedBy: string
  uploadedOn: string
  source: string
  canDelete: boolean
  canRename: boolean
}

const endpoint = '/api/projects/attachments'
const errorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback
const attachmentKey = (file: ProjectAttachment) => JSON.stringify(file.keys)

function fileSuffix(fileName: string) {
  const index = fileName.lastIndexOf('.')
  return index > 0 ? fileName.slice(index) : ''
}

function confirmedDeletions(storageKey: string): Set<string> {
  try {
    return new Set([
      ...JSON.parse(localStorage.getItem(storageKey) || '[]') as string[],
      ...JSON.parse(sessionStorage.getItem(storageKey) || '[]') as string[],
    ])
  } catch {
    return new Set()
  }
}

function formatSize(size: number) {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}

function formatUploadDate(value: string) {
  const sapDate = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value)
  const date = sapDate ? new Date(Number(sapDate[1])) : new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function ProjectAttachments({ projectId, workPackageId, canEdit, onMessage }: {
  projectId: string
  workPackageId?: string
  canEdit: boolean
  onMessage: (state: DialogState) => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const [attachments, setAttachments] = useState<ProjectAttachment[]>([])
  const [loading, setLoading] = useState(true)
  const [uploadProgress, setUploadProgress] = useState<{ fileName: string; percent: number } | null>(null)
  const uploading = uploadProgress !== null
  const [downloading, setDownloading] = useState('')
  const [deleting, setDeleting] = useState('')
  const [renameDraft, setRenameDraft] = useState<{ key: string; name: string } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [latestUpload, setLatestUpload] = useState<{ fileName: string; existingKeys: Set<string> } | null>(null)
  const [linkDraft, setLinkDraft] = useState<{ description: string; url: string } | null>(null)
  const [addingLink, setAddingLink] = useState(false)
  const [listRevision, setListRevision] = useState(0)
  const [error, setError] = useState('')
  const scopeKey = workPackageId ? 'workPackageId' : 'projectId'
  const scopeId = workPackageId || projectId
  const deletedStorageKey = workPackageId
    ? `work-package-attachments-deleted:${workPackageId}`
    : `project-attachments-deleted:${projectId}`

  useEffect(() => {
    const controller = new AbortController()
    let retry: number | undefined
    const query = new URLSearchParams({ [scopeKey]: scopeId })
    setLoading(true)
    setError('')
    async function load(attempt = 0) {
      try {
        const rows = await request<ProjectAttachment[]>(`${endpoint}?${query}`, {
          signal: controller.signal,
          cache: 'no-store',
        })
        if (controller.signal.aborted) return
        const deleted = confirmedDeletions(deletedStorageKey)
        // SAP may take a moment to expose the new attachment and its rename permission.
        const ready = !latestUpload || rows.some(row =>
          row.fileName === latestUpload.fileName && row.canRename && !latestUpload.existingKeys.has(attachmentKey(row)),
        )
        if (!ready && attempt < 5) {
          retry = window.setTimeout(() => { void load(attempt + 1) }, 1000)
          return
        }
        setAttachments(rows.filter(row => !deleted.has(attachmentKey(row))))
      } catch (error) {
        if (!controller.signal.aborted) setError(errorMessage(error, 'Unable to load attachments.'))
      }
      if (!controller.signal.aborted) setLoading(false)
    }
    void load()
    return () => {
      controller.abort()
      window.clearTimeout(retry)
    }
  }, [scopeKey, scopeId, latestUpload, deletedStorageKey, listRevision])

  useEffect(() => {
    if (!canEdit) setRenameDraft(null)
  }, [canEdit])

  async function rename(key: string, fileName: string, reportInline = true) {
    setRenaming(true)
    setError('')
    try {
      const query = new URLSearchParams({ [scopeKey]: scopeId, keys: key, fileName })
      await request(`${endpoint}?${query}`, { method: 'PATCH' })
      setAttachments(rows => rows.map(row => attachmentKey(row) === key ? { ...row, fileName } : row))
      setRenameDraft(null)
    } catch (error) {
      if (!reportInline) throw error
      setError(errorMessage(error, 'Unable to rename the attachment.'))
    } finally {
      setRenaming(false)
    }
  }

  useEffect(() => {
    if (!canEdit || !renameDraft) return
    const file = attachments.find(row => attachmentKey(row) === renameDraft.key)
    if (!file) return
    const name = renameDraft.name.trim()
    const fileName = name + fileSuffix(file.fileName)
    const changed = fileName !== file.fileName
    const onDirty = (event: Event) => {
      (event as CustomEvent<WorkspaceDirtyRequest>).detail.register(() => changed)
    }
    const onSave = (event: Event) => {
      if (!changed) return
      (event as CustomEvent<WorkspaceSaveRequest>).detail.register(async () => {
        await rename(renameDraft.key, fileName, false)
        return true
      }, () => {
        if (renaming) return 'Wait for the attachment rename to finish.'
        if (!name || fileName.length > 255 || /[\x00-\x1f\x7f/\\]/.test(fileName)) return 'Enter a valid attachment name.'
        return null
      })
    }
    window.addEventListener('workspace-dirty-request', onDirty)
    window.addEventListener('workspace-save-request', onSave)
    return () => {
      window.removeEventListener('workspace-dirty-request', onDirty)
      window.removeEventListener('workspace-save-request', onSave)
    }
  })

  async function upload(file: File) {
    setUploadProgress({ fileName: file.name, percent: 0 })
    setError('')
    try {
      const query = new URLSearchParams({ [scopeKey]: scopeId, fileName: file.name })
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        xhr.addEventListener('loadend', invalidateReads)
        xhr.open('POST', apiUrl(`${endpoint}?${query}`))
        xhr.responseType = 'json'
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
        xhr.upload.onprogress = event => {
          if (event.lengthComputable) {
            setUploadProgress({ fileName: file.name, percent: Math.floor(event.loaded / event.total * 100) })
          }
        }
        xhr.upload.onload = () => setUploadProgress({ fileName: file.name, percent: 100 })
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) resolve()
          else reject(new Error(xhr.response?.message || `Upload failed (${xhr.status}).`))
        }
        xhr.onerror = () => reject(new Error('Unable to connect to the attachment service.'))
        xhr.send(file)
      })
      setLatestUpload({ fileName: file.name, existingKeys: new Set(attachments.map(attachmentKey)) })
    } catch (error) {
      setError(errorMessage(error, 'Unable to upload the attachment.'))
    } finally {
      setUploadProgress(null)
    }
  }

  async function download(file: ProjectAttachment) {
    const keys = attachmentKey(file)
    setDownloading(keys)
    setError('')
    try {
      const query = new URLSearchParams({ [scopeKey]: scopeId, keys })
      const blob = await request(`${endpoint}/download?${query}`, {}, response => response.blob())
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = file.fileName
      document.body.append(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(href), 1000)
    } catch (error) {
      setError(errorMessage(error, 'Unable to download the attachment.'))
    } finally {
      setDownloading('')
    }
  }

  async function remove(file: ProjectAttachment) {
    const keys = attachmentKey(file)
    setDeleting(keys)
    setError('')
    try {
      const query = new URLSearchParams({ [scopeKey]: scopeId, keys })
      await request(`${endpoint}?${query}`, { method: 'DELETE' })
      setAttachments(rows => rows.filter(row => attachmentKey(row) !== keys))
      const deleted = confirmedDeletions(deletedStorageKey)
      deleted.add(keys)
      try {
        localStorage.setItem(deletedStorageKey, JSON.stringify([...deleted]))
      } catch {
        // The deletion already succeeded and the row has been removed.
      }
      onMessage({ type: 'success', title: 'Attachment deleted', message: 'Attachment deleted.' })
    } catch (error) {
      setError(errorMessage(error, 'Unable to delete the attachment.'))
    } finally {
      setDeleting('')
    }
  }

  const addLink = async () => {
    if (!workPackageId || !canEdit || !linkDraft || addingLink) return
    setAddingLink(true)
    setError('')
    try {
      const query = new URLSearchParams({
        workPackageId,
        link: linkDraft.url.trim(),
        description: linkDraft.description.trim(),
      })
      await request(`${endpoint}?${query}`, { method: 'POST' })
      setLinkDraft(null)
      setListRevision(revision => revision + 1)
    } catch (error) {
      setError(errorMessage(error, 'Unable to add the attachment link in SAP.'))
    } finally {
      setAddingLink(false)
    }
  }

  return <section className={`card project-attachments${workPackageId ? ' sap-detail-section work-package-attachments' : ''}`} role={workPackageId ? undefined : "tabpanel"} aria-label={workPackageId ? "Work package attachments" : "Attachments"}>
    <div className={`project-attachments-toolbar${workPackageId ? ' card-header' : ''}`}>
      <h2>Attachments ({attachments.length})</h2>
      <div className="billing-table-actions">
        <button type="button" disabled={!canEdit || uploading || loading || Boolean(deleting) || renaming} onClick={() => picker.current?.click()}>
          {uploading ? 'Uploading…' : 'Upload'}
        </button>
        {workPackageId && <button type="button" disabled={!canEdit || uploading || loading || addingLink} onClick={() => setLinkDraft({ description: '', url: '' })}>Add a Link</button>}
        <input ref={picker} type="file" hidden disabled={!canEdit || uploading || loading || Boolean(deleting) || renaming} onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file && canEdit) void upload(file)
        }} />
      </div>
    </div>
    {canEdit && linkDraft && <form className="project-attachment-rename" onSubmit={event => { event.preventDefault(); void addLink() }}>
      <input aria-label="Link description" placeholder="Description" required maxLength={255} value={linkDraft.description} disabled={addingLink} onChange={event => setLinkDraft({ ...linkDraft, description: event.target.value })} />
      <input aria-label="Link URL" placeholder="https://" type="url" required value={linkDraft.url} disabled={addingLink} onChange={event => setLinkDraft({ ...linkDraft, url: event.target.value })} />
      <button className="primary" type="submit" disabled={addingLink}>{addingLink ? 'Adding…' : 'Add Link'}</button>
      <button className="secondary" type="button" disabled={addingLink} onClick={() => setLinkDraft(null)}>Cancel</button>
    </form>}
    {error && <p className="project-attachments-error" role="alert">{error}</p>}
    {loading ? <p className="project-attachments-status" role="status">Loading attachments…</p>
      : !attachments.length && !error && !uploading && <p className="project-attachments-status">No attachments yet.</p>}
    <ul className="project-attachments-list">
      {uploadProgress && <li className="project-attachment-upload-row">
        <span className="project-attachment-file-type" aria-hidden="true">
          {/\.pdf$/i.test(uploadProgress.fileName) ? 'PDF' : 'FILE'}
        </span>
        <span className="project-attachment-upload-name">{uploadProgress.fileName}</span>
        <div className="project-attachment-upload-progress">
          <progress max={100} value={uploadProgress.percent} aria-label={`Upload progress for ${uploadProgress.fileName}`} />
          <div>
            <span role="status">{uploadProgress.percent === 100 ? 'Processing in SAP…' : 'Uploading…'}</span>
            <span>{uploadProgress.percent}%</span>
          </div>
        </div>
      </li>}
      {attachments.map((file, index) => {
        const key = attachmentKey(file)
        const suffix = fileSuffix(file.fileName)
        const baseName = file.fileName.slice(0, file.fileName.length - suffix.length)
        const extension = file.url ? 'LINK' : suffix.slice(1, 6).toUpperCase() || 'FILE'
        const draft = canEdit && renameDraft?.key === key ? renameDraft : null
        const nextName = draft ? draft.name.trim() + suffix : ''
        const canSubmit = Boolean(draft?.name.trim()) && nextName !== file.fileName && nextName.length <= 255
        const busy = Boolean(deleting || downloading || loading || uploading || renaming)
        const details = [
          file.uploadedBy && `Uploaded by ${file.uploadedBy}`,
          file.uploadedOn && `Uploaded on ${formatUploadDate(file.uploadedOn)}`,
          formatSize(file.size),
          file.documentType && `Document type ${file.documentType}`,
          file.source && `Source ${file.source}`,
        ].filter(Boolean)
        return <li key={key}>
          {extension === 'PDF' ? (
            <span className="project-attachment-pdf" aria-hidden="true">PDF</span>
          ) : (
            <span className="project-attachment-file-type" aria-hidden="true">{extension}</span>
          )}
          <div>
            {draft ? (
              <form id={`attachment-rename-${index}`} className="project-attachment-rename" onSubmit={event => {
                event.preventDefault()
                if (canSubmit && !busy) void rename(key, nextName)
              }}>
                <input aria-label="Attachment name" autoFocus onFocus={event => event.currentTarget.select()}
                  value={draft.name} maxLength={255 - suffix.length} disabled={renaming}
                  onChange={event => setRenameDraft({ key, name: event.currentTarget.value })}
                  onKeyDown={event => {
                    if (event.key === 'Escape' && !renaming) setRenameDraft(null)
                  }} />
                {suffix && <span>{suffix}</span>}
              </form>
            ) : file.url ? <a className="text-button project-attachment-name" href={file.url} target="_blank" rel="noopener noreferrer">{file.fileName}</a>
              : <button type="button" className="text-button project-attachment-name" disabled={Boolean(downloading)} onClick={() => void download(file)} aria-label={`Download ${file.fileName}`}>
              {file.fileName}
            </button>}
            <p>{details.join(' · ')}</p>
            {downloading === key && <p role="status">Downloading…</p>}
          </div>
          {draft ? <div className="project-attachment-row-actions">
            <button type="submit" form={`attachment-rename-${index}`} className="text-button" disabled={!canSubmit || busy}>
              {renaming ? 'Renaming…' : 'Rename'}
            </button>
            <button type="button" className="text-button" disabled={renaming} onClick={() => setRenameDraft(null)}>Cancel</button>
          </div> : canEdit && (file.canRename || file.canDelete) && (
            <div className="project-attachment-row-actions">
              {file.canRename && <button type="button" className="text-button project-attachment-icon-action"
                aria-label={`Rename ${file.fileName}`} title="Rename attachment" disabled={busy}
                onClick={() => { setError(''); setRenameDraft({ key, name: baseName }) }}>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m4 16-1 5 5-1L21 7l-4-4L4 16Zm10-10 4 4" />
                </svg>
              </button>}
              {file.canDelete && (
            <button type="button" className="text-button project-attachment-icon-action"
              aria-label={deleting === key ? `Deleting ${file.fileName}` : `Delete ${file.fileName}`}
              title={deleting === key ? 'Deleting…' : 'Delete attachment'}
              disabled={busy}
              onClick={() => onMessage({
                type: 'warning',
                title: 'Delete attachment?',
                message: `Remove “${file.fileName}” from this project in SAP?`,
                confirmLabel: 'Delete',
                onConfirm: () => { void remove(file) },
              })}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" />
              </svg>
            </button>)}
            </div>
          )}
        </li>
      })}
    </ul>
  </section>
}
