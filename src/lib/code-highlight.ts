// Lazy, shared syntax-highlighting worker client with bounded LRU cache for chat CodeBlocks.
// Reuses Mistl's existing highlight.worker.ts (lowlight + highlight.js) so zero extra
// grammars load at startup and completed code blocks resolve synchronously from cache.
import { startTransition, useEffect, useState } from "react"
import type { Tokens } from "@/components/agent/highlight.worker"

const MAX_CACHE_ENTRIES = 96
const MAX_CACHE_CHARS = 1_200_000
const MAX_SOURCE_CHARS = 200_000
const IDLE_TERMINATE_MS = 45_000

const cache = new Map<string, { tokens: Tokens; chars: number }>()
let cachedChars = 0

function cacheKey(language: string, code: string) {
  return `${language}\0${code}`
}

export function getCachedTokens(language: string, code: string): Tokens | null {
  if (!language || language === "plaintext" || !code) return null
  const key = cacheKey(language, code)
  const hit = cache.get(key)
  if (!hit) return null
  // Refresh LRU recency
  cache.delete(key)
  cache.set(key, hit)
  return hit.tokens
}

function storeCachedTokens(language: string, code: string, tokens: Tokens) {
  const key = cacheKey(language, code)
  const chars = code.length
  if (chars > MAX_SOURCE_CHARS) return
  if (cache.has(key)) {
    cachedChars -= cache.get(key)!.chars
    cache.delete(key)
  }
  cache.set(key, { tokens, chars })
  cachedChars += chars
  while (cache.size > MAX_CACHE_ENTRIES || cachedChars > MAX_CACHE_CHARS) {
    const oldestKey = cache.keys().next().value
    if (!oldestKey) break
    cachedChars -= cache.get(oldestKey)!.chars
    cache.delete(oldestKey)
  }
}

type PendingJob = {
  id: number
  language: string
  code: string
  resolve: (tokens: Tokens | null) => void
  timer: number
}

let sharedWorker: Worker | null = null
let workerReady = false
let idleTimer = 0
let nextJobId = 1
const pendingJobs = new Map<number, PendingJob>()
const queuedUntilReady: Array<{ id: number; language: string; original: string }> = []

function clearIdleTimer() {
  if (idleTimer) {
    window.clearTimeout(idleTimer)
    idleTimer = 0
  }
}

function scheduleIdleTerminate() {
  clearIdleTimer()
  if (pendingJobs.size > 0 || !sharedWorker) return
  idleTimer = window.setTimeout(() => {
    if (pendingJobs.size === 0 && sharedWorker) {
      sharedWorker.terminate()
      sharedWorker = null
      workerReady = false
    }
  }, IDLE_TERMINATE_MS)
}

function resetWorker() {
  clearIdleTimer()
  if (sharedWorker) {
    sharedWorker.terminate()
    sharedWorker = null
  }
  workerReady = false
  queuedUntilReady.length = 0
  for (const job of pendingJobs.values()) {
    window.clearTimeout(job.timer)
    job.resolve(null)
  }
  pendingJobs.clear()
}

function ensureWorker(): Worker | null {
  if (typeof window === "undefined" || typeof Worker === "undefined") return null
  if (sharedWorker) return sharedWorker
  try {
    const worker = new Worker(
      new URL("../components/agent/highlight.worker.ts", import.meta.url),
      { type: "module" },
    )
    sharedWorker = worker
    workerReady = false
    worker.onmessage = ({
      data,
    }: MessageEvent<"ready" | { id?: number; tokens: Tokens[] | null }>) => {
      if (data === "ready") {
        workerReady = true
        while (queuedUntilReady.length) {
          const msg = queuedUntilReady.shift()!
          if (pendingJobs.has(msg.id)) worker.postMessage(msg)
        }
        return
      }
      if (data && typeof data === "object" && typeof data.id === "number") {
        const job = pendingJobs.get(data.id)
        if (!job) return
        pendingJobs.delete(data.id)
        window.clearTimeout(job.timer)
        const lines = data.tokens?.[0] ?? null
        if (lines) storeCachedTokens(job.language, job.code, lines)
        job.resolve(lines)
        scheduleIdleTerminate()
      }
    }
    worker.onerror = () => resetWorker()
    return worker
  } catch {
    return null
  }
}

export function requestCodeHighlight(language: string, code: string): Promise<Tokens | null> {
  if (!language || language === "plaintext" || !code || code.length > MAX_SOURCE_CHARS) {
    return Promise.resolve(null)
  }
  const hit = getCachedTokens(language, code)
  if (hit) return Promise.resolve(hit)
  const worker = ensureWorker()
  if (!worker) return Promise.resolve(null)

  clearIdleTimer()
  return new Promise((resolve) => {
    const id = nextJobId++
    const timer = window.setTimeout(() => {
      if (!pendingJobs.has(id)) return
      pendingJobs.delete(id)
      resolve(null)
      scheduleIdleTerminate()
    }, 4000)
    pendingJobs.set(id, { id, language, code, resolve, timer })
    const payload = { id, language, original: code }
    if (workerReady) worker.postMessage(payload)
    else queuedUntilReady.push(payload)
  })
}

export function useCodeHighlight(language: string, code: string, streaming = false): Tokens | null {
  const cached = getCachedTokens(language, code)
  const [state, setState] = useState<{ language: string; code: string; tokens: Tokens } | null>(
    () => (cached ? { language, code, tokens: cached } : null),
  )

  useEffect(() => {
    if (!language || language === "plaintext" || !code || code.length > MAX_SOURCE_CHARS) return
    const immediate = getCachedTokens(language, code)
    if (immediate) {
      setState({ language, code, tokens: immediate })
      return
    }
    let cancelled = false
    const delay = streaming ? 160 : 0
    const timer = window.setTimeout(() => {
      void requestCodeHighlight(language, code).then((tokens) => {
        if (!cancelled && tokens) {
          startTransition(() => setState({ language, code, tokens }))
        }
      })
    }, delay)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [language, code, streaming])

  if (cached) return cached
  if (state && state.language === language && state.code === code) return state.tokens
  return null
}
