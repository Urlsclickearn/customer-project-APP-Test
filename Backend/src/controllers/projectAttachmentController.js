import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { sapProjectIntegration } from '../integrations/sapProjectIntegration.js'

const maxUploadBytes = 25 * 1024 * 1024
let reservedBytes = 0

export async function handleProjectAttachments(request, response, url, send) {
	let reservation = 0
	const workPackage = url.searchParams.has('workPackageId')
	const objectKey = url.searchParams.get(workPackage ? 'workPackageId' : 'projectId')?.trim() || ''
	const objectType = workPackage ? '/CPD/PFP' : undefined
	if (!objectKey || !/^[^\x00-\x20/\\]{1,40}$/.test(objectKey)) {
		return send(response, 400, { message: workPackage ? 'A valid work package ID is required.' : 'A valid project ID is required.' })
	}
	try {
		if (workPackage && request.method === 'POST' && url.searchParams.has('link')) {
			const link = URL.canParse(url.searchParams.get('link')) ? new URL(url.searchParams.get('link')) : null
			const description = url.searchParams.get('description')?.trim() || ''
			if (!link || !['http:', 'https:'].includes(link.protocol) || link.username || link.password || !description || description.length > 255) {
				return send(response, 400, { message: 'Enter a description and a valid HTTP or HTTPS link.' })
			}
			await sapProjectIntegration.addWorkPackageAttachmentLink(objectKey, link.href, description)
			return send(response, 201, { ok: true })
		}
		if (request.method === 'POST') {
			const fileName = url.searchParams.get('fileName') || ''
			if (!fileName.trim() || fileName.length > 255 || /[\x00-\x1f\x7f/\\]/.test(fileName)) {
				return send(response, 400, { message: 'A valid file name is required.' })
			}
			if (Number(request.headers['content-length']) > maxUploadBytes) {
				request.resume()
				return send(response, 413, { message: 'The file exceeds the 25 MB upload limit.' })
			}
			const declared = Number(request.headers['content-length'])
			const required = Number.isSafeInteger(declared) && declared > 0 ? declared : maxUploadBytes
			if (reservedBytes + required > 2 * maxUploadBytes) {
				request.resume()
				return send(response, 503, { message: 'Upload capacity is busy. Please try again shortly.' })
			}
			reservation = required
			reservedBytes += reservation
			// Allocate once for known sizes. Keep chunked uploads lazy until data arrives.
			let content
			let size = 0
			for await (const chunk of request.iterator({ destroyOnReturn: false })) {
				size += chunk.length
				if (size > reservation) {
					request.resume()
					return send(response, 413, { message: 'The file exceeds the 25 MB upload limit.' })
				}
				content ??= Buffer.alloc(reservation)
				chunk.copy(content, size - chunk.length)
			}
			if (!size) return send(response, 400, { message: 'Select a non-empty file.' })
			const slug = fileName.replace(/[^\x20-\x7e]/gu, character => encodeURIComponent(character))
			await sapProjectIntegration.uploadProjectAttachment(
				objectKey, slug,
				request.headers['content-type'] || 'application/octet-stream', content.subarray(0, size), objectType,
			)
			return send(response, 201, { ok: true })
		}
		if (['DELETE', 'PATCH'].includes(request.method) || url.pathname.endsWith('/download')) {
			let keys
			try {
				keys = JSON.parse(url.searchParams.get('keys') || '')
			} catch {
				return send(response, 400, { message: 'Invalid attachment key.' })
			}
			if (request.method === 'PATCH') {
				const fileName = url.searchParams.get('fileName')?.trim() || ''
				if (!fileName || fileName.length > 255 || /[\x00-\x1f\x7f/\\]/.test(fileName)) {
					return send(response, 400, { message: 'A valid file name is required.' })
				}
				await sapProjectIntegration.renameProjectAttachment(objectKey, keys, fileName, objectType)
				return send(response, 200, { ok: true })
			}
			if (request.method === 'DELETE') {
				await sapProjectIntegration.deleteProjectAttachment(objectKey, keys, objectType)
				return send(response, 200, { ok: true })
			}
			const file = await sapProjectIntegration.downloadProjectAttachment(objectKey, keys, objectType)
			response.writeHead(200, {
				'Content-Type': file.headers.get('content-type') || 'application/octet-stream',
				'Content-Disposition': 'attachment',
				'Cache-Control': 'no-store',
				'Access-Control-Allow-Origin': '*',
			})
			if (file.body) await pipeline(Readable.fromWeb(file.body), response)
			else response.end()
			return
		}
		response.setHeader('Cache-Control', 'no-store')
		return send(response, 200, await sapProjectIntegration.getProjectAttachments(objectKey, objectType))
	} catch (error) {
		if (!response.headersSent && !response.destroyed) {
			return send(response, error.code === 'invalid-attachment' ? 400 : error.status === 503 ? 503 : 502, { message: error.message })
		}
	} finally {
		reservedBytes -= reservation
	}
}
