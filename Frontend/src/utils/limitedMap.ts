// Share two slots across simultaneous summary, billing and import jobs in this tab.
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
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failed = false
  async function worker() {
    while (!failed && next < items.length) {
      signal?.throwIfAborted()
      const index = next++
      try {
        results[index] = await inSlot(() => read(items[index], index), signal)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(2, items.length) }, worker))
  signal?.throwIfAborted()
  return results
}
