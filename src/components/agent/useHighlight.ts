import { startTransition, useEffect, useState } from "react"
import { fileType } from "./fileTypes"
import type { HighlightRequest, Tokens } from "./highlight.worker"

// Previews request just one document. Diffs request both sides in one pass.
// No file contents or token trees are retained after the view is closed.
export function useHighlight(path: string, original: string, updated?: string) {
  const { language } = fileType(path)
  const [result, setResult] = useState<HighlightRequest & { tokens: Tokens[] }>()
  useEffect(() => {
    if (language === "plaintext" || (!original && !updated)) return
    let worker: Worker
    try {
      worker = new Worker(new URL("./highlight.worker.ts", import.meta.url), { type: "module" })
    } catch {
      return // Keep the source readable when workers are blocked.
    }

    const request = { language, original, updated }
    // Bound load time separately from CPU time for pathological inputs.
    let timer = window.setTimeout(stop, 12000)
    function stop() {
      window.clearTimeout(timer)
      worker.onmessage = null
      worker.terminate()
    }
    worker.onmessage = ({ data }: MessageEvent<"ready" | Tokens[] | null>) => {
      if (data === "ready") {
        window.clearTimeout(timer)
        timer = window.setTimeout(stop, 3500)
        worker.postMessage(request)
        return
      }
      if (data) startTransition(() => setResult({ ...request, tokens: data }))
      stop()
    }
    worker.onerror = stop
    return stop
  }, [language, original, updated])

  return result?.language === language && result.original === original && result.updated === updated
    ? result.tokens
    : undefined
}
