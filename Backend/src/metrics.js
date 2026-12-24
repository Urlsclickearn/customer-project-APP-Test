const limits = [50, 100, 250, 500, 1000, 2000, 5000, 10000, 20000, 60000]
const buckets = Array(limits.length + 1).fill(0)
let hits = 0, misses = 0, requests = 0, failures = 0

export function cacheAccess(hit) {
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
