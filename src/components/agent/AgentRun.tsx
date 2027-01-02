import { useEffect, createContext, useContext, useMemo, useState } from "react"
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  ExternalLink,
  FileCode2,
  FileText,
  FolderPlus,
  FolderSearch,
  Globe,
  Loader2,
  PauseCircle,
  Shield,
  ShieldAlert,
  Terminal,
  Undo2,
} from "lucide-react"
import { FileIcon } from "./fileTypes"
import type {
  AgentChange,
  AgentCitation,
  AgentEvent,
  AgentEventGroup,
  AgentPlanItem,
  AgentTaskSnapshot,
  DecisionKind,
  SavedAgentRun,
} from "@/lib/workspace-agent"
import { isAgentActive } from "@/lib/workspace-agent"
import { Button } from "../ui/button"
import { Input } from "../ui/input"
import { Reasoning, ReplyStatus } from "../Reasoning"
import { ElapsedDuration } from "../ElapsedDuration"
import { RichMarkdown } from "../RichMarkdown"
import { ProjectDialog } from "./Projects"
import "./agent-run.css"

type DisplayEvent = {
  seq: number
  label: string
  status: AgentEvent["status"]
  kind: AgentEvent["kind"]
  group?: AgentEventGroup
  audience?: "consumer" | "diagnostic"
  tool?: string | null
  filePath?: string | null
  detail?: string
  meta?: Record<string, any>
}

type FileRowSummary = {
  path: string
  kind: "edit_file" | "create_file" | "create_directory"
  added: number
  removed: number
  editCount?: number
  status?: "verified" | "applied" | "reverted" | "conflict"
}

type ActivityRow = {
  id: string
  role: "explore" | "read" | "edit" | "terminal" | "web" | "approval" | "issue"
  label: string
  metaText?: string
  status: DisplayEvent["status"]
  filePath?: string | null
  added?: number | null
  removed?: number | null
  terminalOutput?: string
  exitCode?: number
  chips?: string[]
  subItems?: string[]
}

// Consolidate noisy consecutive operations (especially repeated reads of the same file)
// into a clean, scannable chronological list while preserving every detail on expand.
function consolidateEvents(
  events: DisplayEvent[],
  liveTerminal?: Record<number, string>,
): ActivityRow[] {
  const consumer = events.filter((e) => {
    if (e.audience === "diagnostic") return false
    // Routine completed per-file/command approvals are already reflected by the operation itself
    // and recorded in full inside the Execution Ledger (Technical details).
    if (e.kind === "approval" && e.status === "done" && e.tool !== "workspace_remote_transfer") {
      return false
    }
    return true
  })

  const rows: ActivityRow[] = []

  for (let i = 0; i < consumer.length; i++) {
    const ev = consumer[i]
    const group = ev.group || "explore"

    // 1. Consolidate consecutive reads of the exact same file path!
    const readPath =
      (ev.tool === "read_file" || group === "read") && ev.filePath ? ev.filePath : null
    if (readPath && ev.kind !== "terminal" && ev.kind !== "web" && ev.status !== "error") {
      const batch: DisplayEvent[] = [ev]
      while (
        i + 1 < consumer.length &&
        (consumer[i + 1].tool === "read_file" || consumer[i + 1].group === "read") &&
        consumer[i + 1].filePath === readPath &&
        consumer[i + 1].status !== "error"
      ) {
        batch.push(consumer[++i])
      }
      let minLine = Number.POSITIVE_INFINITY
      let maxLine = 0
      let totalLines = 0
      const details: string[] = []
      for (const b of batch) {
        if (typeof b.meta?.startLine === "number" && b.meta.startLine > 0) {
          minLine = Math.min(minLine, b.meta.startLine)
        }
        if (typeof b.meta?.endLine === "number" && b.meta.endLine > 0) {
          maxLine = Math.max(maxLine, b.meta.endLine)
        }
        if (typeof b.meta?.totalLines === "number" && b.meta.totalLines > 0) {
          totalLines = Math.max(totalLines, b.meta.totalLines)
        }
        details.push(b.label)
      }
      const hasRange = Number.isFinite(minLine) && maxLine > 0
      const metaText =
        batch.length > 1
          ? hasRange
            ? `lines ${minLine}–${maxLine}`
            : `${batch.length} sections`
          : hasRange && totalLines > 0 && (minLine > 1 || maxLine < totalLines)
            ? `lines ${minLine}–${maxLine}`
            : undefined
      rows.push({
        id: `read-${ev.seq}`,
        role: "read",
        label: `Read ${readPath}`,
        metaText,
        status: batch.at(-1)!.status,
        filePath: readPath,
        subItems: batch.length > 1 ? details : undefined,
      })
      continue
    }

    // 2. Terminal command
    if (ev.kind === "terminal") {
      const output = liveTerminal?.[ev.seq] || ev.detail || ""
      rows.push({
        id: `term-${ev.seq}`,
        role: "terminal",
        label: ev.label,
        status: ev.status,
        terminalOutput: output,
        exitCode: typeof ev.meta?.exitCode === "number" ? ev.meta.exitCode : undefined,
      })
      continue
    }

    // 3. File edit / create
    const editPath = ev.meta?.path || ev.filePath
    const added = typeof ev.meta?.added === "number" ? ev.meta.added : null
    const removed = typeof ev.meta?.removed === "number" ? ev.meta.removed : null
    if (group === "edit" && editPath && (added !== null || removed !== null)) {
      rows.push({
        id: `edit-${ev.seq}`,
        role: "edit",
        label: ev.label,
        status: ev.status,
        filePath: editPath,
        added,
        removed,
      })
      continue
    }

    // 4. Web search & source fetch
    if (ev.kind === "web" || group === "search") {
      const domains: string[] = Array.isArray(ev.meta?.domains) ? ev.meta.domains : []
      rows.push({
        id: `web-${ev.seq}`,
        role: "web",
        label: ev.label,
        status: ev.status,
        chips: domains.length ? domains : undefined,
      })
      continue
    }

    // 5. Approval / remote consent
    if (ev.kind === "approval" || group === "approval") {
      rows.push({
        id: `app-${ev.seq}`,
        role: "approval",
        label: ev.label,
        status: ev.status,
      })
      continue
    }

    // 6. Error / recovery
    if (ev.status === "error" || ev.kind === "error" || group === "recovery") {
      rows.push({
        id: `err-${ev.seq}`,
        role: "issue",
        label: ev.label,
        metaText: ev.detail && ev.detail !== ev.label ? ev.detail : undefined,
        status: ev.status,
      })
      continue
    }

    // 7. Workspace exploration / search
    const items: string[] = Array.isArray(ev.meta?.items) ? ev.meta.items : []
    rows.push({
      id: `exp-${ev.seq}`,
      role: "explore",
      label: ev.label,
      status: ev.status,
      chips: items.length ? items : undefined,
    })
  }

  return rows
}

function aggregateFiles(files: SavedAgentRun["filesModified"]): FileRowSummary[] {
  const byPath = new Map<string, FileRowSummary>()
  for (const f of files) {
    if (!f?.path || f.status === "reverted") continue
    const prev = byPath.get(f.path)
    if (!prev) {
      byPath.set(f.path, {
        path: f.path,
        kind: f.kind,
        added: f.added,
        removed: f.removed,
        editCount: f.editCount || 1,
        status: f.status || (f.verified ? "verified" : "applied"),
      })
    } else {
      prev.added += f.added
      prev.removed += f.removed
      prev.editCount = (prev.editCount || 1) + (f.editCount || 1)
    }
  }
  return [...byPath.values()]
}

function liveStatusPhrase(task: AgentTaskSnapshot): string {
  if (task.state === "awaiting_approval") return "Waiting for your approval"
  if (task.state === "paused") {
    if (task.pauseReason === "context_limit") return "Paused at context limit"
    return "Paused"
  }
  const running = [...(task.events || [])]
    .reverse()
    .find((e) => e.status === "running" && e.audience !== "diagnostic")
  if (running) return running.label.endsWith("…") ? running.label : `${running.label}…`
  if (task.state === "discovering") return "Exploring your project…"
  if (task.state === "reading") return "Reading project files…"
  if (task.state === "verifying") return "Checking the changes…"
  if (task.state === "executing") return "Working on your request…"
  if (task.state === "evaluating") return "Reviewing results…"
  return "Thinking about your request…"
}

function savedOutcomeLabel(run: SavedAgentRun, uniqueFiles: FileRowSummary[]): string {
  const outcome =
    run.outcome ||
    (run.state === "completed"
      ? "completed"
      : run.state === "cancelled"
        ? "cancelled"
        : "unable_to_complete")
  const count = uniqueFiles.length
  if (outcome === "reverted") return "Changes reverted"
  if (outcome === "cancelled") {
    return count > 0
      ? `Stopped after updating ${count} file${count === 1 ? "" : "s"}`
      : "Stopped"
  }
  if (outcome === "unable_to_complete") {
    return count > 0
      ? `Partially completed — ${count} file${count === 1 ? "" : "s"} updated`
      : "Couldn’t update your files"
  }
  if (outcome === "partial") {
    return count > 0
      ? `Partially completed — ${count} file${count === 1 ? "" : "s"} updated`
      : "Partially completed"
  }
  if (count === 1) {
    return uniqueFiles[0].kind === "create_file"
      ? `Created ${uniqueFiles[0].path}`
      : `Updated ${uniqueFiles[0].path}`
  }
  if (count > 1) return `Updated ${count} files`
  if (run.commands.length > 0) {
    const passed = run.commands.filter((c) => c.exitCode === 0).length
    return passed === run.commands.length
      ? `Checked project (${passed} command${passed === 1 ? "" : "s"} passed)`
      : "Checked project"
  }
  if (run.citations.length > 0) {
    return `Reviewed ${run.citations.length} source${run.citations.length === 1 ? "" : "s"}`
  }
  const uniqueReads = new Set(
    run.events
      .filter((e) => (e.group === "read" || e.tool === "read_file") && e.audience !== "diagnostic")
      .map((e) => e.filePath || e.label),
  ).size
  if (uniqueReads > 0) return `Reviewed ${uniqueReads} file${uniqueReads === 1 ? "" : "s"}`
  return "Explored your project"
}

function partialExplanation(run: SavedAgentRun, uniqueFiles: FileRowSummary[]): string | null {
  const outcome =
    run.outcome ||
    (run.state === "completed"
      ? "completed"
      : run.state === "cancelled"
        ? "cancelled"
        : "unable_to_complete")
  if (outcome !== "partial" && outcome !== "unable_to_complete") return null

  const reasonMap: Record<string, string> = {
    generation_truncation: "The reply hit its token limit before finishing.",
    context_exhaustion: "The context window filled up before the task finished.",
    stale_revision: "A file changed on disk while Mistl was reviewing it.",
    permission_denied: "An action was blocked by your workspace permissions.",
    provider_failure: "The model runtime stopped responding before the task finished.",
  }
  const cause =
    (run.failureCategory && reasonMap[run.failureCategory]) ||
    (run.commandsFailed ? "A verification check failed." : "") ||
    (run.failedFiles?.length
      ? `Couldn’t apply changes to ${run.failedFiles.slice(0, 3).join(", ")}.`
      : "")

  if (uniqueFiles.length > 0) {
    const names = uniqueFiles.slice(0, 3).map((f) => f.path).join(", ")
    const more = uniqueFiles.length > 3 ? ` and ${uniqueFiles.length - 3} more` : ""
    const saved = `${names}${more} ${uniqueFiles.length === 1 ? "was" : "were"} saved and verified.`
    return cause ? `${saved} ${cause}` : `${saved} The remaining work didn’t finish.`
  }
  return cause || null
}

function RowGlyph({ role, filePath }: { role: ActivityRow["role"]; filePath?: string | null }) {
  if (role === "edit" && filePath) {
    return <FileIcon name={filePath} />
  }
  switch (role) {
    case "edit":
      return <FileCode2 className="agent-row-icon" aria-hidden />
    case "read":
      return <FileText className="agent-row-icon" aria-hidden />
    case "terminal":
      return <Terminal className="agent-row-icon" aria-hidden />
    case "web":
      return <Globe className="agent-row-icon" aria-hidden />
    case "approval":
      return <Shield className="agent-row-icon" aria-hidden />
    case "issue":
      return <AlertCircle className="agent-row-icon" aria-hidden />
    default:
      return <FolderSearch className="agent-row-icon" aria-hidden />
  }
}

export const InspectFile = createContext<((path:string)=>void) | undefined>(undefined)

function ExpandableRow({
  row,
  onOpenFile,
}: {
  row: ActivityRow
  onOpenFile?: (path: string) => void
}) {
  const [open, setOpen] = useState(
    row.role === "terminal" && row.exitCode !== undefined && row.exitCode !== 0,
  )

  const inspect = useContext(InspectFile)
  const file = row.filePath
  const link = row.role === "read" && file && row.status === "done" && inspect ? (
    <button type="button" className="agent-file-row" aria-label={"Open " + file} onClick={() => inspect(file)}>
      <FileIcon name={file} />
      <span className="agent-file-name"><bdi>{file}</bdi></span>
      {row.metaText && <span className="agent-row-meta">{row.metaText}</span>}
      <ChevronRight className="agent-row-chevron ml-auto" aria-hidden />
    </button>
  ) : null
  if (link && !row.subItems) return link
  if (row.role === "edit" && row.filePath && onOpenFile) {
    return (
      <button
        type="button"
        className="agent-file-row"
        onClick={() => onOpenFile(row.filePath!)}
      >
        <RowGlyph role="edit" filePath={row.filePath} />
        <span className="agent-file-name">
          <bdi>{row.filePath}</bdi>
        </span>
        {(row.added !== null || row.removed !== null) && (
          <span className="agent-diff-nums">
            <span className="add">+{row.added ?? 0}</span>
            <span className="del">−{row.removed ?? 0}</span>
          </span>
        )}
        <ChevronRight className="agent-row-chevron" aria-hidden />
      </button>
    )
  }

  const expandable =
    (row.role === "terminal" && Boolean(row.terminalOutput)) ||
    Boolean(row.subItems && row.subItems.length > 1)

  if (expandable) {
    return (
      <div className="agent-expand-row" data-role={row.role} data-status={row.status}>
        <button
          type="button"
          className="agent-entry-trigger"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <RowGlyph role={row.role} />
          <span className="agent-entry-label">{row.label}</span>
          {row.metaText && <span className="agent-row-meta">{row.metaText}</span>}
          <ChevronDown className="caret" aria-hidden />
        </button>
        {open && row.terminalOutput && (
          <pre className="agent-step-detail">{row.terminalOutput}</pre>
        )}
        {open && link}
        {open && row.subItems && (
          <ul className="agent-subitems">
            {row.subItems.map((text, idx) => (
              <li key={idx}>{text}</li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  return (
    <div className="agent-flat-row" data-role={row.role} data-status={row.status}>
      <div className="agent-flat-head">
        <RowGlyph role={row.role} />
        <span className="agent-item-text">{row.label}</span>
        {row.metaText && <span className="agent-row-meta">{row.metaText}</span>}
      </div>
      {row.chips && row.chips.length > 0 && (
        <div className="agent-file-chips">
          {row.chips.slice(0, 8).map((item, idx) => (
            <span key={`${item}-${idx}`} className="agent-file-chip">
              <bdi>{item}</bdi>
            </span>
          ))}
          {row.chips.length > 8 && (
            <span className="agent-file-more">+{row.chips.length - 8} more</span>
          )}
        </div>
      )}
    </div>
  )
}

function ActivityFeed({
  events,
  liveTerminal,
  onOpenFile,
}: {
  events: DisplayEvent[]
  liveTerminal?: Record<number, string>
  onOpenFile?: (path: string) => void
}) {
  const rows = useMemo(() => consolidateEvents(events, liveTerminal), [events, liveTerminal])
  if (!rows.length) return null
  return (
    <div className="agent-activity-list" role="list" aria-label="Agent activity details">
      {rows.map((row) => (
        <div key={row.id} role="listitem">
          <ExpandableRow row={row} onOpenFile={onOpenFile} />
        </div>
      ))}
    </div>
  )
}

function AffectedFilesStrip({
  files,
  canOpen,
  onOpenFile,
  onReview,
  onUndoTask,
  taskId,
}: {
  files: FileRowSummary[]
  canOpen?: boolean
  onOpenFile?: (path: string) => void
  onReview?: () => void
  onUndoTask?: (taskId: string) => void
  taskId?: string
}) {
  if (!files.length) return null
  const canUndoAny = files.some((f) => f.status !== "reverted")
  return (
    <div className="agent-affected" role="region" aria-label="Changed files">
      <div className="agent-affected-files">
        {files.map((file) => {
          const openHandler = canOpen
            ? () => (onOpenFile ? onOpenFile(file.path) : onReview?.())
            : undefined
          const tag =
            file.status === "reverted"
              ? "Reverted"
              : file.status === "conflict"
                ? "Conflict"
                : file.kind === "create_file"
                  ? "New"
                  : file.kind === "create_directory"
                    ? "Folder"
                    : file.editCount && file.editCount > 1
                      ? `${file.editCount} edits`
                      : null
          return (
            <button
              key={file.path}
              type="button"
              className="agent-file-row agent-affected-row"
              disabled={!openHandler}
              title={
                openHandler
                  ? `Inspect changes in ${file.path}`
                  : `${file.path} (diff unavailable after session reset)`
              }
              onClick={openHandler}
            >
              {file.kind === "create_directory" ? (
                <FolderPlus className="agent-row-icon" aria-hidden />
              ) : (
                <FileIcon name={file.path} />
              )}
              <span className="agent-file-name">
                <bdi>{file.path}</bdi>
              </span>
              {tag && <span className="agent-file-tag">{tag}</span>}
              {file.kind !== "create_directory" && (
                <span className="agent-diff-nums">
                  <span className="add">+{file.added}</span>
                  <span className="del">−{file.removed}</span>
                </span>
              )}
              {openHandler && <ChevronRight className="agent-row-chevron" aria-hidden />}
            </button>
          )
        })}
      </div>
      {canOpen && (onReview || (onUndoTask && taskId && canUndoAny)) && (
        <div className="agent-changes-strip">
          {onReview && (
            <Button type="button" size="sm" variant="ghost" onClick={onReview}>
              Review changes
            </Button>
          )}
          {onUndoTask && taskId && canUndoAny && (
            <Button type="button" size="sm" variant="ghost" onClick={() => onUndoTask(taskId)}>
              <Undo2 />
              Undo task
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

const INLINE_CITATION_LIMIT = 4

export function CitationsList({ citations }: { citations: AgentCitation[] }) {
  const [selected, setSelected] = useState<AgentCitation | null>(null)
  const [showAll, setShowAll] = useState(false)
  const ordered = useMemo(() => {
    const cited = citations.filter((c) => c.cited === true)
    const rest = citations.filter((c) => c.cited !== true)
    return [...cited, ...rest]
  }, [citations])
  if (!citations.length) return null
  const preview = ordered.slice(0, INLINE_CITATION_LIMIT)
  const hasMore = ordered.length > INLINE_CITATION_LIMIT
  return (
    <>
      <div className="agent-citations" role="region" aria-label="Sources">
        {preview.map((src) => (
          <button
            key={src.id}
            type="button"
            className="agent-citation-pill"
            title={src.title}
            aria-label={"Source " + src.id + ", " + src.title}
            data-cited={src.cited}
            onClick={() => setSelected(src)}
          >
            <span>[{src.id}]</span>
            <span className="truncate">{src.source || src.domain}</span>
          </button>
        ))}
        {hasMore && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="agent-sources-more"
            onClick={() => setShowAll(true)}
          >
            All {ordered.length} sources
          </Button>
        )}
      </div>
      {showAll && (
        <ProjectDialog title={`Sources (${ordered.length})`} close={() => setShowAll(false)}>
          <div className="agent-sources-list" role="list">
            {ordered.map((src) => (
              <div key={src.id} className="agent-source-item" role="listitem">
                <div className="agent-source-head">
                  <span className="agent-source-id">[{src.id}]</span>
                  <a
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="agent-source-link"
                  >
                    {src.title || src.domain}
                    <ExternalLink aria-hidden />
                  </a>
                </div>
                <div className="agent-source-meta">
                  <span>{src.source || src.domain}</span>
                  {src.publishedAt && Number.isFinite(Date.parse(src.publishedAt)) && (
                    <span>{new Date(src.publishedAt).toLocaleDateString()}</span>
                  )}
                  {src.cited && <span className="agent-source-cited">Cited</span>}
                </div>
                {src.snippet && <p className="agent-source-snippet">{src.snippet}</p>}
              </div>
            ))}
          </div>
          <div className="project-pair">
            <Button variant="outline" onClick={() => setShowAll(false)}>
              Done
            </Button>
          </div>
        </ProjectDialog>
      )}
      {selected && (
        <ProjectDialog title={selected.title || selected.domain} close={() => setSelected(null)}>
          <div className="project-data">
            <div>
              <span>Source</span>
              <strong>
                [{selected.id}] {selected.domain}
              </strong>
            </div>
            {selected.query && (
              <div className="source-query">
                <span>{selected.requestedBy === "model" ? "Model search" : "Search"}</span>
                <strong>{selected.query}</strong>
              </div>
            )}
            {selected.publishedAt && Number.isFinite(Date.parse(selected.publishedAt)) && (
              <div>
                <span>Published</span>
                <strong>{new Date(selected.publishedAt).toLocaleDateString()}</strong>
              </div>
            )}
            <div>
              <span>Retrieved</span>
              <strong>{new Date(selected.fetchedAt).toLocaleString(undefined, {dateStyle:"medium",timeStyle:"short"})}</strong>
            </div>
          </div>
          {selected.snippet && <p>{selected.snippet}</p>}
          <div className="project-pair">
            <Button variant="outline" onClick={() => setSelected(null)}>
              Done
            </Button>
            <Button asChild>
              <a href={selected.url} target="_blank" rel="noopener noreferrer">
                <ExternalLink />
                Open source
              </a>
            </Button>
          </div>
        </ProjectDialog>
      )}
    </>
  )
}

export function SavedAgentSummary({
  run,
  liveChanges,
  canReview,
  canInspectDiagnostics,
  onReview,
  onOpenFile,
  onUndoTask,
  onOpenDiagnostics,
  onRetry,
  onContinueRemaining,
  onAdjustLimits,
  onChooseModel,
  onContinueInChat,
}: {
  run: SavedAgentRun
  liveChanges?: AgentChange[]
  canReview?: boolean
  canInspectDiagnostics?: boolean
  onReview?: () => void
  onOpenFile?: (path: string) => void
  onUndoTask?: (taskId: string) => void
  onOpenDiagnostics?: () => void
  onRetry?: () => void
  onContinueRemaining?: (verifiedPaths: string[]) => void
  onAdjustLimits?: () => void
  onChooseModel?: () => void
  onContinueInChat?: () => void
}) {
  const [open, setOpen] = useState(false)
  const uniqueFiles = useMemo(() => {
    const base = aggregateFiles(run.filesModified)
    if (!liveChanges?.length) return base
    const byPath = new Map<string, AgentChange[]>()
    for (const ch of liveChanges) {
      const list = byPath.get(ch.path) || []
      list.push(ch)
      byPath.set(ch.path, list)
    }
    return base.map((file) => {
      const matches = byPath.get(file.path)
      if (!matches?.length) return file
      const allReverted = matches.every((c) => c.status === "reverted")
      const hasConflict = matches.some((c) => c.status === "conflict")
      const nextStatus: FileRowSummary["status"] = allReverted
        ? "reverted"
        : hasConflict
          ? "conflict"
          : matches.some((c) => c.verified)
            ? "verified"
            : "applied"
      return { ...file, status: nextStatus }
    })
  }, [run.filesModified, liveChanges])
  const allReverted = uniqueFiles.length > 0 && uniqueFiles.every((f) => f.status === "reverted")
  const totalAdded = uniqueFiles.reduce((acc, f) => acc + f.added, 0)
  const totalRemoved = uniqueFiles.reduce((acc, f) => acc + f.removed, 0)
  const label = allReverted
    ? `Reverted (${uniqueFiles.length} ${uniqueFiles.length === 1 ? "file" : "files"})`
    : savedOutcomeLabel(run, uniqueFiles)
  const outcomeNote = useMemo(() => partialExplanation(run, uniqueFiles), [run, uniqueFiles])
  const failed = run.outcome === "unable_to_complete" || run.state === "failed"
  const partial = run.outcome === "partial"
  const isTruncated =
    run.failureCategory === "generation_truncation" || run.failureCategory === "context_exhaustion"
  const hasVerifiedChanges = uniqueFiles.some((f) => f.status !== "reverted")

  return (
    <div className="agent-run" data-outcome={allReverted ? "reverted" : run.outcome || run.state}>
      <div className="agent-run-head">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="agent-run-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="agent-run-title">{label}</span>
          {uniqueFiles.length > 0 && (
            <span className="agent-diff-nums">
              <span className="add">+{totalAdded}</span>
              <span className="del">−{totalRemoved}</span>
            </span>
          )}
          {typeof run.durationMs === "number" && (
            <ElapsedDuration
              baseMs={run.durationMs}
              prefix="Worked for"
              className="agent-duration"
            />
          )}
          <ChevronDown className="caret" aria-hidden />
        </Button>
      </div>

      {uniqueFiles.length > 0 && (
        <AffectedFilesStrip
          files={uniqueFiles}
          canOpen={canReview}
          onOpenFile={onOpenFile}
          onReview={onReview}
          onUndoTask={onUndoTask}
          taskId={run.taskId}
        />
      )}

      {outcomeNote && <p className="agent-outcome-note">{outcomeNote}</p>}

      <div className="agent-activity-collapse" data-open={open}>
        <div className="agent-activity-inner">
          <div className="agent-activity-panel">
            <ActivityFeed
              events={run.events}
              onOpenFile={canReview ? (p) => (onOpenFile ? onOpenFile(p) : onReview?.()) : undefined}
            />
            {canInspectDiagnostics && onOpenDiagnostics && (
              <div className="agent-panel-footer">
                <button type="button" className="agent-subtle-link" onClick={onOpenDiagnostics}>
                  Technical details
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {(failed || partial) && (
        <div className="agent-recovery-bar" role="region" aria-label="Recovery options">
          {hasVerifiedChanges && onContinueRemaining ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onContinueRemaining(uniqueFiles.map((f) => f.path))}
            >
              Continue remaining work
            </Button>
          ) : isTruncated && onAdjustLimits ? (
            <Button type="button" size="sm" variant="outline" onClick={onAdjustLimits}>
              Adjust reply limit
            </Button>
          ) : (
            onRetry && (
              <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                Try again
              </Button>
            )
          )}
          {hasVerifiedChanges && isTruncated && onAdjustLimits && (
            <Button type="button" size="sm" variant="ghost" onClick={onAdjustLimits}>
              Adjust reply limit
            </Button>
          )}
          {!hasVerifiedChanges && isTruncated && onRetry && (
            <Button type="button" size="sm" variant="ghost" onClick={onRetry}>
              Try again
            </Button>
          )}
          {!isTruncated && onChooseModel && (
            <Button type="button" size="sm" variant="ghost" onClick={onChooseModel}>
              Choose another model
            </Button>
          )}
          {onContinueInChat && (
            <Button type="button" size="sm" variant="ghost" onClick={onContinueInChat}>
              Continue in Chat
            </Button>
          )}
          {canInspectDiagnostics && onOpenDiagnostics && (
            <Button type="button" size="sm" variant="ghost" onClick={onOpenDiagnostics}>
              View details
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

function PlanList({ items }: { items: AgentPlanItem[] }) {
  if (!items.length) return null
  return (
    <ol className="agent-plan" aria-label="Task plan">
      {items.map((item) => (
        <li key={item.id} className="agent-plan-item" data-status={item.status}>
          {item.status === "completed" ? (
            <Check className="agent-plan-icon" aria-hidden />
          ) : item.status === "in_progress" ? (
            <Loader2 className="agent-plan-icon is-spinning" aria-hidden />
          ) : (
            <Circle className="agent-plan-icon" aria-hidden />
          )}
          <span className="agent-plan-text">{item.content}</span>
        </li>
      ))}
    </ol>
  )
}

export function LiveAgentRun({
  task,
  liveReasoning,
  liveAnswer = "",
  liveTerminal,
  onDecide,
  onResume,
  onStop,
  onOpenReview,
  onOpenFile,
  onOpenDiagnostics,
}: {
  task: AgentTaskSnapshot
  liveReasoning: string
  liveAnswer?: string
  liveTerminal: Record<number, string>
  onDecide: (proposalId: string, decision: DecisionKind, query?: string) => Promise<void> | void
  onResume: (opts: { compact?: boolean }) => void
  onStop: () => void
  onOpenReview: () => void
  onOpenFile?: (path: string) => void
  onOpenDiagnostics?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const [webQueryDraft, setWebQueryDraft] = useState("")
  const active = isAgentActive(task.state)
  const approval = task.pendingApproval
  const paused = task.state === "paused"
  const heading = liveStatusPhrase(task)
  const hasVisibleEvents = task.events.some((e) => e.audience !== "diagnostic")
  const deciding = !!approval && decidingId === approval.id

  useEffect(() => {
    if (approval?.kind === "web_request" && approval.preview.tool === "web_search") {
      setWebQueryDraft(String(approval.preview.query || ""))
    } else {
      setWebQueryDraft("")
    }
  }, [approval?.id, approval?.kind, approval?.preview.tool, approval?.preview.query])

  async function handleDecide(proposalId: string, decision: DecisionKind, query?: string) {
    if (decidingId === proposalId) return
    setDecidingId(proposalId)
    try {
      await onDecide(proposalId, decision, query)
    } finally {
      setDecidingId((cur) => (cur === proposalId ? null : cur))
    }
  }
  const seamlessDirectStream =
    active &&
    !approval &&
    !paused &&
    task.usedTools === false &&
    Boolean(liveAnswer.trim())
  const liveFiles = useMemo<FileRowSummary[]>(() => {
    if (task.fileSummaries?.length) {
      return task.fileSummaries
        .filter((f) => f.status !== "reverted")
        .map((f) => ({
          path: f.path,
          kind: f.kind,
          added: f.added,
          removed: f.removed,
          editCount: f.editCount,
          status: f.status,
        }))
    }
    return aggregateFiles(
      (task.changes || []).map((c) => ({
        path: c.path,
        added: c.added,
        removed: c.removed,
        kind: c.kind,
        verified: c.verified,
        status: c.status === "applied" && c.verified ? "verified" : c.status,
      })),
    )
  }, [task.fileSummaries, task.changes])

  return (
    <section className="agent-run" aria-label="Agent activity">
      {!seamlessDirectStream && (
        <div className="agent-run-head" aria-live="polite">
          <Button data-live={active}
            type="button"
            variant="ghost"
            size="sm"
            className="agent-run-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {active && task.state !== "awaiting_approval" ? (
              <ReplyStatus label={heading} />
            ) : (
              <span>{heading}</span>
            )}
            <ElapsedDuration
              baseMs={task.activeMs ?? (task.startedAt ? Math.max(0, Date.now() - task.startedAt) : 0)}
              running={active && task.state !== "awaiting_approval"}
              waiting={task.state === "awaiting_approval" || paused}
              prefix="Worked for"
              className="agent-duration"
            />
            {(hasVisibleEvents || liveReasoning || onOpenDiagnostics) && <ChevronDown className="caret" aria-hidden />}
          </Button>
        </div>
      )}

      {!seamlessDirectStream && expanded && liveReasoning && (task.state === "planning" || task.state === "evaluating") && (
        <div className="agent-live-detail" role="region" aria-label="Model reasoning" aria-live="off" tabIndex={0}>
          {liveReasoning}
        </div>
      )}

      {!seamlessDirectStream && task.plan && task.plan.length > 0 && (
        <PlanList items={task.plan} />
      )}

      {liveFiles.length > 0 && (
        <AffectedFilesStrip
          files={liveFiles}
          canOpen
          onOpenFile={onOpenFile || (() => onOpenReview())}
        />
      )}

      <div className="agent-activity-collapse" data-open={!seamlessDirectStream && expanded}>
        <div className="agent-activity-inner">
          <div className="agent-activity-panel">
            <ActivityFeed
              events={task.events}
              liveTerminal={liveTerminal}
              onOpenFile={onOpenFile || onOpenReview}
            />
            {onOpenDiagnostics && (
              <div className="agent-panel-footer">
                <button type="button" className="agent-subtle-link" onClick={onOpenDiagnostics}>
                  Technical details
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {liveAnswer.trim() && active && !approval && (
        <div className="agent-live-answer">
          {seamlessDirectStream && liveReasoning.trim() && (
            <Reasoning text={liveReasoning} thinkingMs={task.thinkingMs} />
          )}
          <RichMarkdown content={liveAnswer} streaming sources={task.citations} />
          {!!task.citations?.length && <CitationsList citations={task.citations} />}
        </div>
      )}

      {approval && task.state === "awaiting_approval" && (
        <div className="agent-approval" role="region" aria-label="Approval required" aria-busy={deciding}>
          {approval.kind === "file_change" && (
            <>
              <div className="agent-approval-head">
                {approval.preview.kind === "create_directory" ? (
                  <FolderPlus aria-hidden />
                ) : approval.preview.path ? (
                  <FileIcon name={approval.preview.path} />
                ) : (
                  <FileCode2 aria-hidden />
                )}
                <strong>
                  {approval.preview.kind === "create_file"
                    ? `Create ${approval.preview.path}`
                    : approval.preview.kind === "create_directory"
                      ? `Create folder ${approval.preview.path}`
                      : `Update ${approval.preview.path}`}
                </strong>
                {approval.preview.kind !== "create_directory" && (
                  <span className="agent-diff-nums">
                    <span className="add">+{approval.preview.added}</span>
                    <span className="del">−{approval.preview.removed}</span>
                  </span>
                )}
              </div>
              {approval.preview.summary && (
                <p className="agent-approval-note">{approval.preview.summary}</p>
              )}
              <div className="agent-approval-actions">
                <Button type="button" variant="outline" size="sm" disabled={deciding} onClick={onOpenReview}>
                  Review changes
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={deciding}
                  onClick={() => void handleDecide(approval.id, "deny")}
                >
                  Decline
                </Button>
                <Button type="button" size="sm" disabled={deciding} onClick={() => void handleDecide(approval.id, "allow_once")}>
                  Allow once
                </Button>
                {approval.allowTaskOption && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={deciding}
                    onClick={() => void handleDecide(approval.id, "allow_task")}
                  >
                    Allow for task
                  </Button>
                )}
              </div>
            </>
          )}

          {approval.kind === "terminal_command" && (
            <>
              <div className="agent-approval-head">
                <Terminal aria-hidden />
                <strong>Run terminal command</strong>
              </div>
              <pre className="agent-approval-code">{approval.preview.command}</pre>
              <p className="agent-approval-note">
                Folder: <strong>{approval.preview.cwd}</strong> ({approval.preview.target})
              </p>
              {approval.preview.risk === "high" && approval.preview.riskReasons?.length > 0 && (
                <p className="agent-approval-risk">{approval.preview.riskReasons.join(" ")}</p>
              )}
              <div className="agent-approval-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={deciding}
                  onClick={() => void handleDecide(approval.id, "deny")}
                >
                  Decline
                </Button>
                <Button type="button" size="sm" disabled={deciding} onClick={() => void handleDecide(approval.id, "allow_once")}>
                  Run once
                </Button>
                {approval.allowTaskOption && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={deciding}
                    onClick={() => void handleDecide(approval.id, "allow_task")}
                  >
                    Allow safe commands for task
                  </Button>
                )}
              </div>
            </>
          )}

          {approval.kind === "web_request" && (
            <>
              <div className="agent-approval-head">
                <Globe aria-hidden />
                <strong>
                  {approval.preview.tool === "web_search"
                    ? "Search the web"
                    : "Read public webpage"}
                </strong>
              </div>
              {approval.preview.tool === "web_search" ? (
                <div className="agent-approval-field">
                  <label htmlFor={`web-query-${approval.id}`}>Search terms</label>
                  <Input
                    id={`web-query-${approval.id}`}
                    value={webQueryDraft}
                    disabled={deciding}
                    onChange={(e) => setWebQueryDraft(e.target.value)}
                    placeholder="Edit search terms before allowing"
                  />
                </div>
              ) : (
                <pre className="agent-approval-code">{approval.preview.url}</pre>
              )}
              <p className="agent-approval-note">{approval.preview.note}</p>
              <div className="agent-approval-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={deciding}
                  onClick={() => void handleDecide(approval.id, "deny")}
                >
                  Decline
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    deciding ||
                    (approval.preview.tool === "web_search" && !webQueryDraft.trim())
                  }
                  onClick={() =>
                    void handleDecide(
                      approval.id,
                      "allow_once",
                      approval.preview.tool === "web_search" ? webQueryDraft.trim() : undefined,
                    )
                  }
                >
                  Allow once
                </Button>
                {approval.allowTaskOption && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={
                      deciding ||
                      (approval.preview.tool === "web_search" && !webQueryDraft.trim())
                    }
                    onClick={() =>
                      void handleDecide(
                        approval.id,
                        "allow_task",
                        approval.preview.tool === "web_search" ? webQueryDraft.trim() : undefined,
                      )
                    }
                  >
                    {task.mode === "chat" ? "Allow for chat" : "Allow for task"}
                  </Button>
                )}
              </div>
            </>
          )}

          {approval.kind === "remote_consent" && (
            <>
              <div className="agent-approval-head">
                <ShieldAlert aria-hidden />
                <strong>Share selected excerpts with {approval.preview.destination}?</strong>
              </div>
              <p className="agent-approval-note">{approval.preview.note}</p>
              <div className="agent-approval-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={deciding}
                  onClick={() => void handleDecide(approval.id, "deny")}
                >
                  Cancel
                </Button>
                <Button type="button" size="sm" disabled={deciding} onClick={() => void handleDecide(approval.id, "allow_task")}>
                  Allow for task
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={deciding}
                  onClick={() => void handleDecide(approval.id, "remember_scope")}
                >
                  Remember for workspace
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {paused && (
        <div className="agent-approval" role="region" aria-label="Task paused">
          <div className="agent-approval-head">
            <PauseCircle aria-hidden />
            <strong>
              {task.pauseReason === "context_limit" ? "Context window reached" : "Task paused"}
            </strong>
          </div>
          <p className="agent-approval-note">
            {task.pauseReason === "context_limit"
              ? "Older raw tool outputs can be compacted while keeping file references, or you can stop and start a new task."
              : "Review the activity so far, then choose whether to continue or stop."}
          </p>
          <div className="agent-approval-actions">
            <Button type="button" variant="ghost" size="sm" onClick={onStop}>
              Stop task
            </Button>
            {task.pauseReason === "context_limit" ? (
              <Button type="button" size="sm" onClick={() => onResume({ compact: true })}>
                Compact context and continue
              </Button>
            ) : (
              <Button type="button" size="sm" onClick={() => onResume({})}>
                Continue task
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
