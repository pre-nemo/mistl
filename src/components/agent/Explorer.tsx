import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { projectApi, projectError, type SourceFile } from "@/lib/projects"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  ListCollapse,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import { IconButton } from "../Controls"
import { Activity } from "../Feedback"
import { Button } from "../ui/button"
import { Dialog as Sheet } from "radix-ui"
import { DialogTitle } from "../ui/dialog"
import { Input } from "../ui/input"
import { FileIcon } from "./fileTypes"
import { useHighlight } from "./useHighlight"
import type { Tokens } from "./highlight.worker"
import "./explorer.css"

type Entry = { name: string; path: string; directory: boolean }
type Listing = { entries: Entry[]; limited: boolean }
type ExplorerProps = {
  name: string
  session: string
  selected?: string
  initialPath?: string
  onSelect: (file: SourceFile) => void
  close: () => void
  onExpired: () => void
}
const pageSize = 80

// Reveal invisible controls that could disguise the order or meaning of a proposed edit.
export function visible(text: string) {
  return text.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,
    (c) => "⟨U+" + c.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase() + "⟩",
  )
}

// These dialogs are opened from state, so Radix has no Dialog.Trigger to restore.
export function useRestoreFocus() {
  const [opener] = useState(() => document.activeElement)
  return (event: Event) => {
    event.preventDefault()
    if (document.activeElement === document.body && opener instanceof HTMLElement)
      opener.focus({ preventScroll: true })
  }
}

export function Explorer(props: ExplorerProps) {
  return <Browser key={props.session} {...props} />
}

// Keep the complete text available to selection, copy and find. On long
// files only paint tokens for blocks in or near the scroll viewport.
const blockSize = 80
const SourceBlock = memo(function SourceBlock({
  lines,
  start,
  tokens,
  nearby,
}: {
  lines: string[]
  start: number
  tokens?: Tokens
  nearby: boolean
}) {
  const group = lines.slice(start, start + blockSize)
  if (!nearby) {
    const more = start + group.length < lines.length
    return (
      <span className="source-block source-plain" data-start={start}>
        {visible(group.join("\n"))}
        {more && "\n"}
      </span>
    )
  }
  return (
    <span className="source-block" data-start={start}>
      {group.map((line, i) => {
        const index = start + i
        const runs = tokens?.[index]
        // Reject partial tokenization and avoid thousands of spans on a minified line.
        const styled = runs && runs.length < 1200 && runs.map((run) => run.text).join("") === line
        return (
          <span key={index} className="source-line" data-line={index + 1}>
            {styled
              ? runs.map(({ text, style }, j) =>
                  style ? (
                    <span key={j} className={style}>
                      {visible(text)}
                    </span>
                  ) : (
                    visible(text)
                  ),
                )
              : visible(line)}
            {index + 1 < lines.length && "\n"}
          </span>
        )
      })}
    </span>
  )
})

const SourcePreview = memo(function SourcePreview({ file }: { file: SourceFile }) {
  const tokens = useHighlight(file.path, file.text)?.[0]
  const lines = useMemo(() => file.text.split("\n"), [file.text])
  const pre = useRef<HTMLPreElement>(null)
  const observe = lines.length > blockSize * 3 && typeof IntersectionObserver !== "undefined"
  const [nearby, setNearby] = useState(() => new Set([0]))
  useEffect(() => {
    if (!observe || !pre.current) return
    const observer = new IntersectionObserver(
      (entries) => {
        setNearby((previous) => {
          const next = new Set(previous)
          for (const entry of entries) {
            const start = Number(entry.target.getAttribute("data-start"))
            if (entry.isIntersecting) next.add(start)
            else next.delete(start)
          }
          return next
        })
      },
      { root: pre.current, rootMargin: "480px 0px" },
    )
    for (const child of pre.current.children) observer.observe(child)
    return () => observer.disconnect()
  }, [observe, lines])

  return (
    <pre
      ref={pre}
      className="file-source"
      tabIndex={0}
      aria-label="File preview"
      dir="ltr"
      style={{ "--digits": Math.max(2, String(lines.length).length) } as React.CSSProperties}
    >
      {!file.text
        ? "This file is empty."
        : Array.from({ length: Math.ceil(lines.length / blockSize) }, (_, index) => {
            const start = index * blockSize
            const paint = !observe || nearby.has(start)
            return (
              <SourceBlock
                key={index}
                start={start}
                lines={lines}
                tokens={paint ? tokens : undefined}
                nearby={paint}
              />
            )
          })}
    </pre>
  )
})

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
function sortEntries(a: Entry, b: Entry) {
  return Number(b.directory) - Number(a.directory) || byName.compare(a.name, b.name)
}

type Result = Listing | { error: string }
type Preview = { path: string; file?: SourceFile; error?: string }

function Browser({ name, session, initialPath, selected, onSelect, close, onExpired }: ExplorerProps) {
  const [folders, setFolders] = useState(new Map<string, Result>())
  const [expanded, setExpanded] = useState(new Set<string>())
  const [limits, setLimits] = useState(new Map<string, number>())
  const [preview, setPreview] = useState<Preview>()
  const [query, setQuery] = useState("")
  const [searchLimit, setSearchLimit] = useState(pageSize)
  const heading = useRef<HTMLHeadingElement>(null)
  const restoreFocus = useRestoreFocus()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const lastFile = useRef<HTMLButtonElement>(null)
  const requests = useRef(new Map<string, AbortController>())
  const expired = useRef(onExpired)
  useEffect(() => {
    expired.current = onExpired
  }, [onExpired])

  // Only a folder the user opened can start a listing. A late reply must
  // never repopulate a refreshed tree or a disconnected workspace.
  const load = useCallback(
    async (path: string, directory = true) => {
      const pending = requests.current
      pending.get(path)?.abort()
      const request = new AbortController()
      pending.set(path, request)
      const timer = window.setTimeout(() => request.abort(), 15_000)
      const store = (result: Result) => setFolders((prev) => new Map(prev).set(path, result))
      try {
        if (directory) {
          const result = await projectApi<Listing>("list", { session, path }, request.signal)
          if (pending.get(path) !== request) return
          if (!Array.isArray(result.entries)) throw Error()
          store({ ...result, entries: result.entries.sort(sortEntries) })
        } else {
          const file = await projectApi<SourceFile>("read", { session, path }, request.signal)
          if (pending.get(path) !== request) return
          if (file.path !== path || typeof file.text !== "string") throw Error()
          setPreview({ path, file })
        }
      } catch (e) {
        if (pending.get(path) !== request) return
        if (e instanceof Error && ["EXPIRED", "WORKSPACE_REVOKED"].includes(e.message))
          return expired.current()
        const error = request.signal.aborted
          ? "This took too long. Try again."
          : e instanceof Error && e.message === "OFFLINE"
            ? "Can’t reach Mistl. Check the local server and try again."
            : projectError(e)
        if (directory) store({ error })
        else setPreview({ path, error })
      } finally {
        window.clearTimeout(timer)
        if (pending.get(path) === request) pending.delete(path)
      }
    },
    [session],
  )

  const cancelAll = useCallback(() => {
    requests.current.forEach((controller) => controller.abort())
    requests.current.clear()
  }, [])

  useEffect(() => {
    void load("")
    if (initialPath) {
      setPreview({path: initialPath})
      void load(initialPath, false)
    }
    return cancelAll
  }, [load, cancelAll, initialPath])

  function refresh() {
    cancelAll()
    setExpanded(new Set())
    setFolders(new Map())
    setLimits(new Map())
    filter("")
    void load("")
  }

  function filter(value: string) {
    setQuery(value)
    setSearchLimit(pageSize)
    if (list.current) list.current.scrollTop = 0
  }

  function back() {
    if (!preview) return
    requests.current.get(preview.path)?.abort()
    requests.current.delete(preview.path)
    setPreview(undefined)
    requestAnimationFrame(() => lastFile.current?.focus({ preventScroll: true }))
  }

  function openFile(path: string) {
    setPreview({ path })
    heading.current?.focus({ preventScroll: true })
    void load(path, false)
  }

  function focusRow(path: string) {
    requestAnimationFrame(() => {
      list.current?.querySelector<HTMLButtonElement>(`[data-file="${CSS.escape(path)}"]`)?.focus()
    })
  }

  function toggle(path: string) {
    const next = new Set(expanded)
    if (!term && next.delete(path)) return setExpanded(next)
    if (term) {
      // A filtered result can be inside a collapsed or paginated folder.
      filter("")
      const pages = new Map(limits)
      let parent = ""
      for (const part of path.split("/")) {
        const current = parent ? parent + "/" + part : part
        const listing = folders.get(parent)
        if (listing && "entries" in listing) {
          const pos = listing.entries.findIndex((item) => item.path === current)
          if (pos >= (pages.get(parent) ?? pageSize))
            pages.set(parent, Math.ceil((pos + 1) / pageSize) * pageSize)
        }
        next.add(current)
        parent = current
      }
      setLimits(pages)
      focusRow(path)
    }
    next.add(path)
    if (!folders.has(path) && !requests.current.has(path)) void load(path)
    setExpanded(next)
  }

  function move(event: React.KeyboardEvent<HTMLDivElement>) {
    const key = event.key
    if (!["Home", "End", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(key)) return
    const button = event.target as HTMLButtonElement
    const buttons = [...event.currentTarget.querySelectorAll("button")]
    const index = buttons.indexOf(button)
    if (index < 0) return
    event.preventDefault()
    if (key === "Home") return buttons[0]?.focus()
    if (key === "End") return buttons.at(-1)?.focus()
    if (key === "ArrowUp") return (buttons[index - 1] ?? input.current)?.focus()
    if (key === "ArrowDown") return buttons[index + 1]?.focus()
    if (key === "ArrowLeft") {
      if (button.ariaExpanded === "true") button.click()
      else
        button
          .closest("ul")
          ?.parentElement?.querySelector<HTMLButtonElement>(":scope > .file-row")
          ?.focus()
    } else if (button.ariaExpanded === "false") button.click()
    else if (button.ariaExpanded === "true")
      button.nextElementSibling?.querySelector("button")?.focus()
  }

  const term = query.trim().toLowerCase()
  const results = term
    ? [...folders.values()]
        .flatMap((folder) =>
          "entries" in folder
            ? folder.entries.filter((item) => item.path.toLowerCase().includes(term))
            : [],
        )
        .sort(sortEntries)
    : []
  const limited = [...folders.values()].some((folder) => "limited" in folder && folder.limited)

  function renderFolder(path: string, depth = 0): React.ReactNode {
    const folder = folders.get(path)
    if (!folder)
      return (
        <div className="file-status">
          <Activity label="Opening folder" />
        </div>
      )
    if ("error" in folder)
      return (
        <div className="file-status">
          <p role="alert">{folder.error}</p>
          <Button
            variant="outline"
            onClick={() => {
              setFolders((prev) => {
                const next = new Map(prev)
                next.delete(path)
                return next
              })
              void load(path)
            }}
          >
            Try again
          </Button>
        </div>
      )
    const entries = term ? results : folder.entries
    const limit = term ? searchLimit : (limits.get(path) ?? pageSize)
    if (!entries.length)
      return (
        <div className="file-status" role="status">
          {term ? "No matches in the folders you’ve opened." : "No supported files here."}
        </div>
      )
    return (
      <ul className="file-tree" data-indent={depth > 0 && depth <= 6}>
        {entries.slice(0, limit).map((entry) => {
          const isOpen = !term && expanded.has(entry.path)
          const parent = entry.path.slice(0, entry.path.lastIndexOf("/") + 1)
          return (
            <li key={entry.path}>
              <Button
                variant="ghost"
                className="file-row"
                data-file={entry.path}
                title={visible(entry.path)}
                aria-expanded={entry.directory ? isOpen : undefined}
                aria-current={entry.path === selected ? "true" : undefined}
                onClick={(event) => {
                  if (!entry.directory) {
                    lastFile.current = event.currentTarget
                    openFile(entry.path)
                  } else toggle(entry.path)
                }}
              >
                {entry.directory ? (
                  <>
                    <ChevronRight className="tree-caret" />
                    {isOpen ? <FolderOpen /> : <Folder />}
                  </>
                ) : (
                  <FileIcon name={entry.name} />
                )}
                <span className="truncate">
                  {entry.directory && <span className="sr-only">Folder </span>}
                  {visible(entry.name)}
                  {term && parent && <small className="truncate">{visible(parent)}</small>}
                </span>
                {entry.path === selected && <Check />}
              </Button>
              {isOpen && entry.directory && renderFolder(entry.path, depth + 1)}
            </li>
          )
        })}
        {entries.length > limit && (
          <li>
            <Button
              className="file-more"
              variant="ghost"
              onClick={() => {
                if (term) setSearchLimit(limit + pageSize)
                else setLimits(new Map(limits).set(path, limit + pageSize))
                focusRow(entries[limit].path)
              }}
            >
              Show more
            </Button>
          </li>
        )}
      </ul>
    )
  }

  const file = preview?.file
  return (
    <Sheet.Root open onOpenChange={(open) => !open && close()}>
      <Sheet.Portal>
        <Sheet.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50" />
        <Sheet.Content
          className="file-browser"
          data-preview={!!preview}
          aria-describedby={undefined}
          onCloseAutoFocus={restoreFocus}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            heading.current?.focus()
          }}
          onEscapeKeyDown={(event) => {
            if (preview) {
              event.preventDefault()
              back()
            } else if (query) {
              event.preventDefault()
              filter("")
              input.current?.focus()
            }
          }}
        >
          <div className="file-heading">
            {preview && (
              <IconButton label="Back to folder" onClick={back}>
                <ArrowLeft />
              </IconButton>
            )}
            {preview && <FileIcon name={preview.path} />}
            <div className="file-location">
              <DialogTitle
                ref={heading}
                tabIndex={-1}
                className="truncate"
                title={preview && visible(preview.path)}
              >
                {preview ? visible(preview.path.split("/").at(-1)!) : "Workspace files"}
              </DialogTitle>
              {preview && (
                <span className="file-path truncate" title={visible(preview.path)}>
                  {preview.path.includes("/")
                    ? visible(preview.path.slice(0, preview.path.lastIndexOf("/")))
                    : visible(name)}
                </span>
              )}
            </div>
            <Sheet.Close asChild>
              <IconButton label="Close">
                <X />
              </IconButton>
            </Sheet.Close>
          </div>
          <div hidden={!!preview} className="file-navigation">
            <div className="file-search">
              <Search aria-hidden />
              <Input
                ref={input}
                value={query}
                placeholder="Filter files and folders"
                aria-label="Filter files and folders"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => filter(e.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "ArrowDown" ||
                    (event.key === "Enter" && !event.nativeEvent.isComposing)
                  ) {
                    event.preventDefault()
                    list.current?.querySelector("button")?.focus()
                  }
                }}
              />
              {query && (
                <IconButton
                  label="Clear search"
                  onClick={() => {
                    filter("")
                    input.current?.focus()
                  }}
                >
                  <X />
                </IconButton>
              )}
            </div>
            <div className="file-root">
              <strong className="truncate" title={visible(name)}>
                {visible(name)}
              </strong>
              <IconButton label="Refresh files" onClick={refresh}>
                <RefreshCw />
              </IconButton>
              <IconButton
                label="Collapse folders"
                disabled={!expanded.size || !!term}
                onClick={() => setExpanded(new Set())}
              >
                <ListCollapse />
              </IconButton>
            </div>
            <div
              className="file-results"
              ref={list}
              onKeyDown={move}
              role="group"
              aria-label="Files and folders"
            >
              {renderFolder("")}
            </div>
            <p role="status" className="hint">
              {limited
                ? "Some items couldn’t be listed."
                : term
                  ? "Filtering folders you’ve opened."
                  : "Only supported project files are shown."}
            </p>
          </div>
          {preview && (
            <>
              {preview.error ? (
                <div className="file-status">
                  <p role="alert">{preview.error}</p>
                  <Button variant="outline" onClick={() => openFile(preview.path)}>
                    Try again
                  </Button>
                </div>
              ) : file ? (
                <>
                  <SourcePreview file={file} />
                  <div className="file-selection">
                    <p className="hint">Selecting a file won’t send it yet.</p>
                    <Button disabled={!file.text} onClick={() => onSelect(file)}>
                      Select for agent
                    </Button>
                  </div>
                </>
              ) : (
                <div className="file-status">
                  <Activity label="Reading file" />
                </div>
              )}
            </>
          )}
        </Sheet.Content>
      </Sheet.Portal>
    </Sheet.Root>
  )
}
