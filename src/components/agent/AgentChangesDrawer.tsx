import { useEffect, useMemo, useRef, useState } from "react"
import { Dialog as Sheet } from "radix-ui"
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FolderPlus,
  RotateCcw,
  Undo2,
  X,
} from "lucide-react"
import { FileIcon } from "./fileTypes"
import type { AgentChange, AgentTaskSnapshot, DecisionKind } from "@/lib/workspace-agent"
import { describeEdit } from "@/lib/edit-diff.mjs"
import { DialogTitle } from "../ui/dialog"
import { Button } from "../ui/button"
import { IconButton } from "../Controls"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu"
import { useRestoreFocus, visible } from "./Explorer"
import { CodeDiff } from "./CodeDiff"
import "./edit-drawer.css"
import "./agent-run.css"

type DrawerItem = {
  key: string
  path: string
  original: string
  updated: string
  summary?: string
  status: "proposed" | "applied" | "verified" | "reverted" | "conflict"
  conflictReason?: string
  kind: "edit_file" | "create_file" | "create_directory"
  proposalId?: string
  opId?: string
  canUndo?: boolean
  editCount?: number
}

function StatusTag({ status }: { status: DrawerItem["status"] }) {
  const label =
    status === "proposed"
      ? "Proposed"
      : status === "verified"
        ? "Verified"
        : status === "applied"
          ? "Applied"
          : status === "reverted"
            ? "Reverted"
            : "Conflict"
  return (
    <span className="drawer-status-tag" data-status={status} title={label} aria-label={label}>
      {status === "conflict" && <AlertTriangle className="size-3.5" aria-hidden />}
      {status === "reverted" && <RotateCcw className="size-3.5" aria-hidden />}
      <span className="drawer-status-label">{label}</span>
    </span>
  )
}

export default function AgentChangesDrawer({
  task,
  extraChanges,
  taskId,
  initialPath,
  close,
  onDecide,
  onUndo,
}: {
  task: AgentTaskSnapshot | null
  extraChanges?: AgentChange[]
  taskId?: string | null
  initialPath?: string | null
  close: () => void
  onDecide: (proposalId: string, decision: DecisionKind) => Promise<void> | void
  onUndo: (opts: { opId?: string; taskId?: string }) => Promise<any>
}) {
  const restoreFocus = useRestoreFocus()
  const items = useMemo<DrawerItem[]>(() => {
    const list: DrawerItem[] = []
    const pending = task?.pendingApproval
    if (pending?.kind === "file_change") {
      list.push({
        key: "proposal:" + pending.id,
        path: pending.preview.path,
        original: pending.preview.original || "",
        updated: pending.preview.updated || "",
        summary: pending.preview.summary,
        status: "proposed",
        kind: pending.preview.kind,
        proposalId: pending.id,
      })
    }
    const baseSource: AgentChange[] = extraChanges?.length
      ? extraChanges
      : task?.allChanges?.length
        ? task.allChanges
        : task?.changes || []
    // baseSource is newest -> oldest. Group repeated edits to the same path into one entry,
    // keeping the latest status/opId for undo and walking back through contiguous same-status
    // entries to show the accurate net original -> updated diff.
    const seenIds = new Set<string>()
    const byPath = new Map<string, DrawerItem>()
    for (const ch of baseSource) {
      if (seenIds.has(ch.id)) continue
      seenIds.add(ch.id)
      const normStatus: DrawerItem["status"] =
        ch.status === "applied" && ch.verified ? "verified" : ch.status
      const existing = byPath.get(ch.path)
      if (!existing) {
        const entry: DrawerItem = {
          key: "file:" + ch.path,
          path: ch.path,
          original: ch.original,
          updated: ch.updated,
          summary: ch.summary,
          status: normStatus,
          conflictReason: ch.conflictReason,
          kind: ch.kind,
          opId: ch.id,
          canUndo: ch.canUndo,
          editCount: 1,
        }
        byPath.set(ch.path, entry)
        list.push(entry)
      } else {
        existing.editCount = (existing.editCount || 1) + 1
        const bothActive =
          (existing.status === "applied" || existing.status === "verified") &&
          (normStatus === "applied" || normStatus === "verified")
        if (bothActive || existing.status === normStatus) {
          existing.original = ch.original
          if (!existing.summary && ch.summary) existing.summary = ch.summary
        }
      }
    }
    return list
  }, [task, extraChanges])

  const totalUndoableOps = useMemo(() => {
    const baseSource: AgentChange[] = extraChanges?.length
      ? extraChanges
      : task?.allChanges?.length
        ? task.allChanges
        : task?.changes || []
    return baseSource.filter((ch) => ch.status === "applied" && ch.canUndo).length
  }, [task, extraChanges])

  const [selectedKey, setSelectedKey] = useState(() => {
    if (initialPath) {
      const match = items.find((i) => i.path === initialPath)
      if (match) return match.key
    }
    return items[0]?.key || ""
  })

  useEffect(() => {
    if (!initialPath) return
    const match = items.find((i) => i.path === initialPath)
    if (match) setSelectedKey(match.key)
  }, [initialPath, items])
  const [split, setSplit] = useState(false)
  const [busy, setBusy] = useState(false)
  const [statusMsg, setStatusMsg] = useState("")
  const [errorMsg, setErrorMsg] = useState("")
  const titleRef = useRef<HTMLHeadingElement>(null)
  const [screen] = useState(() => matchMedia("(min-width: 840px)"))
  const [compactScreen] = useState(() => matchMedia("(max-width: 540px)"))
  const [wide, setWide] = useState(screen.matches)
  const [compact, setCompact] = useState(compactScreen.matches)

  useEffect(() => {
    const resize = () => setWide(screen.matches)
    const resizeCompact = () => setCompact(compactScreen.matches)
    screen.addEventListener("change", resize)
    compactScreen.addEventListener("change", resizeCompact)
    return () => {
      screen.removeEventListener("change", resize)
      compactScreen.removeEventListener("change", resizeCompact)
    }
  }, [screen, compactScreen])

  const activeIndex = Math.max(
    0,
    items.findIndex((i) => i.key === selectedKey),
  )
  const active = items[activeIndex] ?? items[0]
  const diff = useMemo(
    () =>
      active && active.kind !== "create_directory"
        ? describeEdit(active.original, active.updated)
        : null,
    [active],
  )
  const paired = wide && split
  const useTabs = items.length > 1 && items.length <= 4 && !compact
  const useDropdown = items.length > 1 && !useTabs

  function selectItem(item: DrawerItem) {
    setSelectedKey(item.key)
    setErrorMsg("")
    setStatusMsg("")
  }

  async function handleUndoFile(opId: string) {
    setBusy(true)
    setErrorMsg("")
    setStatusMsg("")
    try {
      const outcome = await onUndo({ opId })
      if (outcome?.ok) setStatusMsg("File restored to its previous contents.")
      else setErrorMsg(outcome?.reason || "Could not restore because the file changed externally.")
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "Undo failed.")
    } finally {
      setBusy(false)
    }
  }

  async function handleUndoTask() {
    const targetTaskId = taskId || task?.id
    if (!targetTaskId) return
    setBusy(true)
    setErrorMsg("")
    setStatusMsg("")
    try {
      const outcome = await onUndo({ taskId: targetTaskId })
      const rev = outcome?.reverted?.length || 0
      const conf = outcome?.conflicts?.length || 0
      if (conf > 0) {
        setErrorMsg(
          `Restored ${rev} change${rev === 1 ? "" : "s"}. ${conf} file${conf === 1 ? "" : "s"} had external edits and were kept untouched.`,
        )
      } else {
        setStatusMsg(`Restored ${rev} change${rev === 1 ? "" : "s"} from this task.`)
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "Undo failed.")
    } finally {
      setBusy(false)
    }
  }

  async function handleDecide(proposalId: string, decision: DecisionKind) {
    if (busy) return
    setBusy(true)
    try {
      await onDecide(proposalId, decision)
      close()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet.Root open onOpenChange={(v) => !v && !busy && close()}>
      <Sheet.Portal>
        <Sheet.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50" />
        <Sheet.Content
          onCloseAutoFocus={restoreFocus}
          className={"edit-sheet" + (active?.status === "proposed" ? " file-review" : "")}
          data-split={paired}
          aria-describedby={undefined}
          aria-busy={busy}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            titleRef.current?.focus()
          }}
        >
          <header>
            <DialogTitle tabIndex={-1} ref={titleRef}>
              {active?.status === "proposed" ? "Review changes" : "Workspace changes"}
            </DialogTitle>
            <IconButton label="Close" disabled={busy} onClick={close}>
              <X />
            </IconButton>
          </header>

          {useTabs && (
            <div
              className="drawer-file-list"
              role="tablist"
              aria-label="Changed files"
              aria-orientation="horizontal"
              onKeyDown={(e) => {
                const cur = activeIndex
                let nextIdx = -1
                if (e.key === "ArrowRight") nextIdx = (cur + 1) % items.length
                else if (e.key === "ArrowLeft") nextIdx = (cur - 1 + items.length) % items.length
                else if (e.key === "Home") nextIdx = 0
                else if (e.key === "End") nextIdx = items.length - 1
                if (nextIdx >= 0) {
                  e.preventDefault()
                  selectItem(items[nextIdx])
                  const btn = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]
                  btn?.focus()
                  btn?.scrollIntoView({ block: "nearest", inline: "nearest" })
                }
              }}
            >
              {items.map((item, idx) => {
                const isSelected = active?.key === item.key
                return (
                  <button
                    key={item.key}
                    id={`drawer-tab-${idx}`}
                    type="button"
                    role="tab"
                    tabIndex={isSelected ? 0 : -1}
                    className="drawer-file-tab"
                    aria-selected={isSelected}
                    aria-controls="drawer-tabpanel"
                    onClick={(e) => {
                      selectItem(item)
                      e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })
                    }}
                  >
                    {item.kind === "create_directory" ? (
                      <FolderPlus className="size-3.5" aria-hidden />
                    ) : (
                      <FileIcon name={item.path} />
                    )}
                    <bdi>{visible(item.path)}</bdi>
                    <StatusTag status={item.status} />
                  </button>
                )
              })}
            </div>
          )}

          {active ? (
            <div
              id="drawer-tabpanel"
              role={useTabs ? "tabpanel" : undefined}
              aria-labelledby={useTabs ? `drawer-tab-${activeIndex}` : undefined}
              className="drawer-panel min-w-0"
            >
              <div className="edit-meta">
                {useDropdown ? (
                  <div className="drawer-file-switcher">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" disabled={busy} className="edit-path drawer-file-trigger">
                          {active.kind === "create_directory" ? (
                            <FolderPlus aria-hidden />
                          ) : (
                            <FileIcon name={active.path} />
                          )}
                          <bdi className="truncate">{visible(active.path)}</bdi>
                          <StatusTag status={active.status} />
                          <ChevronDown className="caret" aria-hidden />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent className="project-menu edit-files drawer-file-menu" align="start">
                        {items.map((item) => {
                          const isSelected = active.key === item.key
                          return (
                            <DropdownMenuItem
                              key={item.key}
                              aria-current={isSelected ? "true" : undefined}
                              data-selected={isSelected ? "true" : undefined}
                              className="drawer-file-menu-item"
                              onSelect={() => selectItem(item)}
                            >
                              {item.kind === "create_directory" ? (
                                <FolderPlus className="size-3.5 shrink-0" aria-hidden />
                              ) : (
                                <FileIcon name={item.path} />
                              )}
                              <bdi className="truncate">{visible(item.path)}</bdi>
                              <StatusTag status={item.status} />
                            </DropdownMenuItem>
                          )
                        })}
                      </DropdownMenuContent>
                    </DropdownMenu>
                    <div className="drawer-file-pager" aria-label="File navigation">
                      <span className="drawer-file-index">
                        {activeIndex + 1} / {items.length}
                      </span>
                      <IconButton
                        label="Previous file"
                        disabled={busy || items.length < 2}
                        onClick={() => selectItem(items[(activeIndex - 1 + items.length) % items.length])}
                      >
                        <ChevronLeft />
                      </IconButton>
                      <IconButton
                        label="Next file"
                        disabled={busy || items.length < 2}
                        onClick={() => selectItem(items[(activeIndex + 1) % items.length])}
                      >
                        <ChevronRight />
                      </IconButton>
                    </div>
                  </div>
                ) : !useTabs ? (
                  <div className="edit-path">
                    {active.kind === "create_directory" ? (
                      <FolderPlus aria-hidden />
                    ) : (
                      <FileIcon name={active.path} />
                    )}
                    <bdi>{visible(active.path)}</bdi>
                    <StatusTag status={active.status} />
                    {(active.editCount || 1) > 1 && (
                      <span className="drawer-edit-count">{active.editCount} edits</span>
                    )}
                  </div>
                ) : (active.editCount || 1) > 1 ? (
                  <p className="drawer-edit-count">{active.editCount} edits combined</p>
                ) : null}
                {useDropdown && (active.editCount || 1) > 1 && (
                  <p className="drawer-edit-count">{active.editCount} edits combined</p>
                )}
                {active.summary && <p>{active.summary}</p>}
                {active.conflictReason && <p role="alert">{active.conflictReason}</p>}
              </div>
              {diff ? (
                <CodeDiff
                  key={active.key}
                  file={{ path: active.path, original: active.original, updated: active.updated }}
                  diff={diff}
                  split={paired}
                  onSplit={setSplit}
                />
              ) : (
                <div className="agent-approval-note">
                  Directory operation: <strong>{visible(active.path)}</strong>
                </div>
              )}
            </div>
          ) : (
            <p className="agent-approval-note">No workspace changes recorded in this session.</p>
          )}

          <footer>
            {errorMsg && <p role="alert">{errorMsg}</p>}
            {statusMsg && <p role="status">{statusMsg}</p>}
            <div className="edit-actions">
              {active?.status === "proposed" && active.proposalId ? (
                <>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleDecide(active.proposalId!, "deny")}
                  >
                    Decline
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() => void handleDecide(active.proposalId!, "allow_once")}
                  >
                    Allow once
                  </Button>
                  {task?.pendingApproval?.allowTaskOption && (
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleDecide(active.proposalId!, "allow_task")}
                    >
                      Allow for task
                    </Button>
                  )}
                </>
              ) : (
                <>
                  {active?.canUndo && active.opId && (
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleUndoFile(active.opId!)}
                    >
                      <Undo2 />
                      Undo file
                    </Button>
                  )}
                  {totalUndoableOps > 1 && (taskId || task?.id) && (
                    <Button variant="outline" disabled={busy} onClick={() => void handleUndoTask()}>
                      <Undo2 />
                      Undo task
                    </Button>
                  )}
                  <Button variant="ghost" disabled={busy} onClick={close}>
                    Done
                  </Button>
                </>
              )}
            </div>
          </footer>
        </Sheet.Content>
      </Sheet.Portal>
    </Sheet.Root>
  )
}
