import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Check, Copy, WrapText } from "lucide-react"
import { FileIcon } from "./agent/fileTypes"
import { IconButton } from "./Controls"
import { Button } from "./ui/button"
import { resolveCodeLanguage } from "@/lib/code-languages"
import { useCodeHighlight } from "@/lib/code-highlight"
import "./code-block.css"

export const CodeBlock = memo(function CodeBlock({
  code,
  language: rawLanguage = "",
  streaming = false,
}: {
  code: string
  language?: string
  streaming?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [wrap, setWrap] = useState(false)
  const copyTimer = useRef(0)

  // Exact source bytes are displayed and copied verbatim (including trailing blank lines and indentation).
  const displayCode = code
  const lang = useMemo(
    () => resolveCodeLanguage(rawLanguage, displayCode),
    [rawLanguage, displayCode],
  )
  const tokens = useCodeHighlight(lang.workerLang, displayCode, streaming)

  useEffect(() => {
    return () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
    }
  }, [])

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setCopyFailed(false)
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setCopyFailed(true)
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopyFailed(false), 2600)
    }
  }, [code])

  const renderedLines = useMemo(() => {
    if (!tokens) return null
    // Safety verification: only render token runs if they reconstruct exact source characters.
    const reconstructed = tokens.map((line) => line.map((r) => r.text).join("")).join("\n")
    if (reconstructed !== displayCode) return null
    return tokens
  }, [tokens, displayCode])

  return (
    <div className="mistl-code" data-lang={lang.id} data-wrap={wrap} dir="ltr">
      <div className="mistl-code-head">
        <div className="mistl-code-lang">
          <FileIcon name={lang.iconPath} />
          <span>{lang.label}</span>
        </div>
        <div className="mistl-code-actions">
          <IconButton
            label={wrap ? "Disable line wrapping" : "Wrap long lines"}
            size="icon-xs"
            aria-pressed={wrap}
            className="mistl-code-wrap-btn"
            onClick={() => setWrap((v) => !v)}
          >
            <WrapText aria-hidden />
          </IconButton>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="mistl-code-copy-btn"
            data-copied={copied}
            aria-label={copied ? "Copied code" : "Copy code"}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            <span>{copyFailed ? "Copy failed" : copied ? "Copied" : "Copy"}</span>
          </Button>
          <span className="sr-only" role="status" aria-live="polite">
            {copied ? "Code copied to clipboard" : copyFailed ? "Could not copy code" : ""}
          </span>
        </div>
      </div>
      <div className="mistl-code-body" tabIndex={0} role="region" aria-label={`${lang.label} code`}>
        <pre className="mistl-code-pre">
          <code className="mistl-code-source">
            {renderedLines
              ? renderedLines.map((line, lineIdx) => (
                  <span key={lineIdx} className="mistl-code-line">
                    {line.length === 0
                      ? ""
                      : line.map((run, runIdx) =>
                          run.style ? (
                            <span key={runIdx} className={run.style}>
                              {run.text}
                            </span>
                          ) : (
                            run.text
                          ),
                        )}
                    {lineIdx < renderedLines.length - 1 ? "\n" : ""}
                  </span>
                ))
              : displayCode}
          </code>
        </pre>
      </div>
    </div>
  )
})
