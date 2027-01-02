import { memo, useEffect, useState } from "react"
import "./math-block.css"

type KatexModule = typeof import("katex")

const MAX_CACHE_ENTRIES = 256
const renderCache = new Map<string, { ok: true; html: string } | { ok: false }>()

let katexPromise: Promise<KatexModule | null> | null = null
let katexReady: KatexModule | null = null

function loadKatex(): Promise<KatexModule | null> {
  if (katexReady) return Promise.resolve(katexReady)
  if (!katexPromise) {
    katexPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ])
      .then(([mod]) => {
        katexReady = mod
        return mod
      })
      .catch(() => null)
  }
  return katexPromise
}

const UNTRUSTED_CMD_RE = /\\(?:href|url|includegraphics|htmlClass|htmlId|htmlStyle|htmlData)\b/

export function renderSafeKatex(
  katex: KatexModule,
  latex: string,
  displayMode: boolean,
): { ok: true; html: string } | { ok: false } {
  if (!latex || latex.length > 16_000 || UNTRUSTED_CMD_RE.test(latex)) {
    return { ok: false }
  }
  try {
    const html = katex.default.renderToString(latex, {
      displayMode,
      throwOnError: true,
      trust: false, // Security: forbid \includegraphics, \htmlClass, \htmlStyle, \htmlData, javascript: URLs
      strict: (code) => (code === "htmlExtension" ? "error" : "ignore"),
      maxExpand: 500, // Security: bound macro expansion DoS
      maxSize: 60, // Security: cap \rule and spacing layout attacks
      output: "htmlAndMathml", // Preserves accessible MathML & text copy
    })
    if (/<(?:a|img|script|iframe|object|embed)\b/i.test(html)) {
      return { ok: false }
    }
    return { ok: true, html }
  } catch {
    // Never inject raw untrusted LaTeX HTML on error — fall back to React-escaped text.
    return { ok: false }
  }
}

function renderWithKatex(katex: KatexModule, latex: string, displayMode: boolean) {
  const key = `${displayMode ? "D" : "I"}\0${latex}`
  const hit = renderCache.get(key)
  if (hit) {
    renderCache.delete(key)
    renderCache.set(key, hit)
    return hit
  }
  const result = renderSafeKatex(katex, latex, displayMode)
  renderCache.set(key, result)
  if (renderCache.size > MAX_CACHE_ENTRIES) {
    const oldest = renderCache.keys().next().value
    if (oldest) renderCache.delete(oldest)
  }
  return result
}

export const MathBlock = memo(function MathBlock({
  latex,
  raw,
  display = false,
  closed = true,
}: {
  latex: string
  raw: string
  display?: boolean
  closed?: boolean
}) {
  const [mod, setMod] = useState<KatexModule | null>(() => katexReady)

  useEffect(() => {
    if (!closed || mod) return
    let cancelled = false
    void loadKatex().then((loaded) => {
      if (!cancelled && loaded) setMod(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [closed, mod])

  // Streaming incomplete display expression: show calm, layout-stable preview without error flash.
  if (!closed) {
    return (
      <div className="mistl-math-pending" aria-label="Streaming equation">
        <code>{raw}</code>
      </div>
    )
  }

  if (!mod) {
    return display ? (
      <div className="mistl-math-display mistl-math-loading">
        <code>{latex}</code>
      </div>
    ) : (
      <code className="mistl-math-fallback">{latex}</code>
    )
  }

  const rendered = renderWithKatex(mod, latex, display)
  if (!rendered.ok) {
    return display ? (
      <div className="mistl-math-display mistl-math-error">
        <code className="mistl-math-fallback">{raw || latex}</code>
      </div>
    ) : (
      <code className="mistl-math-fallback">{raw || latex}</code>
    )
  }

  if (display) {
    return (
      <div
        className="mistl-math-display"
        role="region"
        aria-label="Equation"
        tabIndex={0}
        dangerouslySetInnerHTML={{ __html: rendered.html }}
      />
    )
  }

  return (
    <span
      className="mistl-math-inline"
      dangerouslySetInnerHTML={{ __html: rendered.html }}
    />
  )
})
