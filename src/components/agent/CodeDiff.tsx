import { useMemo, useRef, useState } from "react"
import {
  ArrowDownUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Rows2,
  SlidersHorizontal,
} from "lucide-react"
import { describeEdit, layoutDiff } from "@/lib/edit-diff.mjs"
import type { EditPreview } from "@/lib/projects"
import type { Tokens } from "./highlight.worker"
import { useHighlight } from "./useHighlight"
import { Button } from "../ui/button"
import { IconButton } from "../Controls"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
} from "../ui/dropdown-menu"
import { visible } from "./Explorer"

type Diff = ReturnType<typeof describeEdit>
type Row = Diff["rows"][number]
const pageSize = 240

function Line({
  row,
  side,
  spaces,
  tokens,
}: {
  row?: Row
  side: "before" | "after" | "both"
  spaces: boolean
  tokens?: Tokens[]
}) {
  if (!row) return <div aria-hidden="true" className="diff-blank" />
  const { before, after, text } = row
  const kind = !before ? "added" : !after ? "removed" : "context"
  const newline = text.endsWith("\n")
  const raw = newline ? text.slice(0, -1) : text
  const runs = !after || side === "before" ? tokens?.[0][before - 1] : tokens?.[1][after - 1]
  const format = (s: string) =>
    spaces ? visible(s).replaceAll(" ", "␣").replaceAll("\t", "⇥") : visible(s)
  function segment(value: string, offset: number) {
    const range = row?.highlight
    if (!range || range.start >= offset + value.length || range.end <= offset) return format(value)
    const from = Math.max(0, range.start - offset)
    const to = range.end - offset
    return (
      <>
        {format(value.slice(0, from))}
        <mark>{format(value.slice(from, to))}</mark>
        {format(value.slice(to))}
      </>
    )
  }
  let offset = 0
  return (
    <div className="diff-line" data-kind={kind}>
      {side !== "after" && <span aria-hidden="true">{before || ""}</span>}
      {side !== "before" && <span aria-hidden="true">{after || ""}</span>}
      <i aria-hidden="true">{!before ? "+" : !after ? "−" : ""}</i>
      <code>
        {kind !== "context" && <span className="sr-only">{kind} </span>}
        {runs && runs.length < 1200 && runs.map((r) => r.text).join("") === raw
          ? runs.map(({ text, style }, i) => {
              const value = segment(text, offset)
              offset += text.length
              return (
                <span key={i} className={style}>
                  {value}
                </span>
              )
            })
          : segment(raw, 0)}
        {spaces && newline && <span className="diff-eol">↵</span>}
      </code>
    </div>
  )
}

export function CodeDiff({
  file,
  diff,
  split,
  onSplit,
}: {
  file: EditPreview
  diff: Diff
  split: boolean
  onSplit: (split: boolean) => void
}) {
  const tokens = useHighlight(file.path, file.original, file.updated)
  const [spaces, setSpaces] = useState(diff.whitespace)
  const [wrap, setWrap] = useState(true)
  const [full, setFull] = useState(false)
  const [requestedPage, setPage] = useState(0)
  const scroll = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => layoutDiff(diff.rows, split, full), [diff, split, full])
  const pages = Math.ceil(rows.length / pageSize)
  const page = Math.min(requestedPage, Math.max(0, pages - 1))
  const digits = Math.max(2, String(diff.rows.length).length)
  function go(index: number) {
    setPage(index)
    scroll.current?.scrollTo(0, 0)
  }
  function context() {
    setFull(!full)
    go(0)
  }
  const options = [
    { label: "Wrap lines", value: wrap, toggle: () => setWrap(!wrap) },
    { label: "Show whitespace", value: spaces, toggle: () => setSpaces(!spaces) },
    { label: "Show full file", value: full, toggle: context },
  ]
  return (
    <div className="diff">
      <div className="diff-tools">
        <div className="diff-count" aria-label="Line changes">
          <span>
            <span className="sr-only">Lines added </span>+{diff.added}
          </span>
          <span>
            <span className="sr-only">Lines removed </span>−{diff.removed}
          </span>
        </div>
        <div className="grow" />
        <Button
          className="diff-layout"
          variant="ghost"
          size="sm"
          onClick={() => {
            onSplit(!split)
            go(0)
          }}
        >
          {split ? <Rows2 /> : <Columns2 />}
          {split ? "Unified" : "Split"}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Diff options">
              <SlidersHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="project-menu">
            {options.map(({ label, toggle, value }) => (
              <DropdownMenuItem
                key={label}
                role="menuitemcheckbox"
                aria-checked={value}
                onSelect={toggle}
              >
                {label}
                {value && <Check aria-hidden className="ml-auto" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {diff.coarse && <p className="diff-hint">Large edit shown as one replacement.</p>}
      {split && (
        <div className="diff-head">
          <span>Before</span>
          <span>After</span>
        </div>
      )}
      <div
        tabIndex={0}
        ref={scroll}
        role="region"
        aria-label="File differences"
        className="diff-scroll"
        dir="ltr"
      >
        <div
          data-split={split}
          data-wrap={wrap}
          className="diff-source"
          style={{ "--digits": digits + "ch" } as React.CSSProperties}
        >
          {rows.slice(page * pageSize, (page + 1) * pageSize).map(({ left, right, hidden }, i) =>
            hidden ? (
              <button className="diff-more" key={i} onClick={context}>
                <ArrowDownUp aria-hidden />
                Show full file <span>({hidden} hidden lines)</span>
              </button>
            ) : (
              <div key={i} className="diff-row">
                <Line row={left} side={split ? "before" : "both"} spaces={spaces} tokens={tokens} />
                {split && <Line row={right} side="after" spaces={spaces} tokens={tokens} />}
              </div>
            ),
          )}
        </div>
      </div>
      {pages > 1 && (
        <div className="diff-pages">
          <IconButton label="Previous page" disabled={page === 0} onClick={() => go(page - 1)}>
            <ChevronLeft />
          </IconButton>
          <span role="status">
            Page {page + 1} of {pages}
          </span>
          <IconButton label="Next page" disabled={page === pages - 1} onClick={() => go(page + 1)}>
            <ChevronRight />
          </IconButton>
        </div>
      )}
    </div>
  )
}
