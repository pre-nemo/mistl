import { isValidElement, memo, useMemo } from "react"
import type { AgentCitation } from "../lib/workspace-agent"
import Markdown from "react-markdown"
import gfm from "remark-gfm"
import {
  MATH_SENTINEL_RE,
  protectInlineMath,
  splitMarkdownBlocks,
  type ProtectedMathSlot,
} from "@/lib/markdown-blocks"
import { CodeBlock } from "./CodeBlock"
import { MathBlock } from "./MathBlock"

// Restore math sentinels placed by protectInlineMath ONLY inside non-code AST text nodes.
// Running protection before remark preserves \(...\), \[...\], and $a_1 + b_2$ intact
// without CommonMark unescaping backslashes or splitting subscripts into <em> emphasis.
function createRemarkMistlMath(slots: ProtectedMathSlot[]) {
  return function remarkMistlMath() {
    return (tree: any) => {
      if (!slots.length) return
      function walk(node: any) {
        if (!node || !Array.isArray(node.children)) return
        if (node.type === "code" || node.type === "inlineCode" || node.type === "html") return

        for (let i = 0; i < node.children.length; i++) {
          const child = node.children[i]
          if (child.type === "text" && typeof child.value === "string" && child.value.includes("\uE000M")) {
            const parts: any[] = []
            let last = 0
            MATH_SENTINEL_RE.lastIndex = 0
            let match: RegExpExecArray | null
            while ((match = MATH_SENTINEL_RE.exec(child.value)) !== null) {
              if (match.index > last) {
                parts.push({ type: "text", value: child.value.slice(last, match.index) })
              }
              const slot = slots[Number(match[1])]
              if (slot) {
                parts.push({
                  type: "mistlMath",
                  data: {
                    hName: "mistl-math",
                    hProperties: {
                      "data-display": slot.display ? "true" : "false",
                      "data-latex": slot.latex,
                      "data-raw": slot.raw,
                    },
                  },
                })
              }
              last = match.index + match[0].length
            }
            if (last < child.value.length) {
              parts.push({ type: "text", value: child.value.slice(last) })
            }
            if (parts.length) {
              node.children.splice(i, 1, ...parts)
              i += parts.length - 1
            }
          } else {
            walk(child)
          }
        }
      }
      walk(tree)
    }
  }
}

const basePlugins = [gfm]

function extractText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractText).join("")
  if (isValidElement<{ children?: React.ReactNode }>(node)) return extractText(node.props.children)
  return ""
}

const markdownComponents: Record<string, any> = {
  img: () => null,
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a
      target="_blank"
      rel="noopener noreferrer"
      href={/^https?:\/\//i.test(href || "") ? href : undefined}
    >
      {children}
    </a>
  ),
  // Any nested fenced code block (inside lists, blockquotes, etc.) uses the same universal CodeBlock!
  pre: ({ children }: { children?: React.ReactNode }) => {
    const child = Array.isArray(children) ? children[0] : children
    if (isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
      const lang = typeof child.props.className === "string" ? child.props.className : ""
      // react-markdown appends a single synthetic trailing newline to fenced <code> children.
      const rawCode = extractText(child.props.children).replace(/\n$/, "")
      return <CodeBlock code={rawCode} language={lang} />
    }
    return <pre>{children}</pre>
  },
  "mistl-math": (props: Record<string, string>) => (
    <MathBlock
      display={props["data-display"] === "true"}
      latex={props["data-latex"] || ""}
      raw={props["data-raw"] || ""}
      closed
    />
  ),
}

// Work on Markdown text nodes so code, existing links and math stay untouched.
function remarkSources(sources: AgentCitation[]) {
  const index = new Map(sources.map(source => [source.id,source]))
  return () => (tree:any) => {
    function walk(node:any) {
      if (!node.children || ["link","linkReference","code","inlineCode","html"].includes(node.type)) return
      node.children = node.children.flatMap((child:any) => {
        if (child.type !== "text") {
          walk(child)
          return [child]
        }
        return child.value.split(/(\[\d+\])/g).filter(Boolean).map((value:string) => {
          const source = /^\[\d+\]$/.test(value) && index.get(Number(value.slice(1,-1)))
          const literal = {type:"text",value}
          return source && /^https?:\/\//i.test(source.url)
            ? {type:"link",url:source.url,title:source.title,children:[literal]}
            : literal
        })
      })
    }
    walk(tree)
  }
}

const MarkdownSegment = memo(function MarkdownSegment({ text,sources }: { text: string; sources?:AgentCitation[] }) {
  const { safeText, plugins } = useMemo(() => {
    const { safeText: nextText, slots } = protectInlineMath(text)
    return {
      safeText: nextText,
      plugins: [
        ...(slots.length ? [gfm, createRemarkMistlMath(slots)] : basePlugins),
        ...(sources?.length ? [remarkSources(sources)] : []),
      ],
    }
  }, [text,sources])

  return (
    <Markdown remarkPlugins={plugins} components={markdownComponents}>
      {safeText}
    </Markdown>
  )
})

export const RichMarkdown = memo(function RichMarkdown({
  content,
  streaming = false,
  sources,
}: {
  sources?: AgentCitation[]
  content: string
  streaming?: boolean
}) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content])

  return (
    <>
      {blocks.map((block, idx) => {
        const isLast = idx === blocks.length - 1
        if (block.kind === "code") {
          return (
            <CodeBlock
              key={idx}
              code={block.code}
              language={block.language}
              streaming={streaming && isLast && !block.closed}
            />
          )
        }
        if (block.kind === "math") {
          return (
            <MathBlock
              key={idx}
              latex={block.latex}
              raw={block.raw}
              display
              closed={block.closed || !streaming || !isLast}
            />
          )
        }
        return <MarkdownSegment key={idx} text={block.text} sources={sources} />
      })}
    </>
  )
})
