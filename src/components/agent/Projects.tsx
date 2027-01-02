import { useEffect, useRef, useState } from "react"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  PenLine,
  Plus,
  SquarePen,
  Trash2,
  Unplug,
} from "lucide-react"
import { Checkbox, RadioGroup } from "radix-ui"
import { newId } from "@/lib/chat"
import {
  closeSession,
  projectApi,
  projectError,
  type Projects,
  type Project,
  type Opened,
  type SavedModel,
} from "@/lib/projects"
import { Button } from "../ui/button"
import { Input } from "../ui/input"
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu"
import { HistoryRow, RunStatusGlyph, type Library } from "../History"
import type { ConversationRunIndicator } from "@/lib/background-runs"
import { IconButton } from "../Controls"
import { Activity } from "../Feedback"
import "./projects.css"

export function ProjectList({
  projects: p,
  library,
  start,
  go,
}: {
  projects: Projects
  library: Library
  start: (id: string) => void
  go: (fn: () => void) => void
}) {
  const [expanded, expand] = useState<string[]>(() => (p.current ? [p.current.id] : []))
  const previous = useRef(p.current?.id)
  const grouped = new Map<string, Library["threads"]>()
  for (const t of library.threads) {
    if (!t.projectId) continue
    const rows = grouped.get(t.projectId)
    if (rows) rows.push(t)
    else grouped.set(t.projectId, [t])
  }
  useEffect(() => {
    const last = previous.current
    previous.current = p.current?.id
    if (p.current) expand((old) => [...new Set([...old, p.current!.id])])
    else if (last) expand((old) => old.filter((id) => id !== last))
  }, [p.current?.id, library.current])
  return (
    <section className="project-list" aria-label="Workspaces">
      <div className="project-section-title">
        <h3>Workspaces</h3>
        <IconButton label="Add workspace" onClick={() => go(() => p.show({ kind: "add" }))}>
          <Plus />
        </IconButton>
      </div>
      {p.items.map((project) => {
        const active = p.current?.id === project.id
        const rows = (grouped.get(project.id) || []).sort(
          (a, b) => Number(!!b.pinned) - Number(!!a.pinned),
        )
        const open = expanded.includes(project.id)
        const toggle = () =>
          expand((old) => (open ? old.filter((id) => id !== project.id) : [...old, project.id]))
        const fresh = () => go(() => start(project.id))
        // Roll up highest-priority background status onto collapsed workspace header
        // so pending approvals and running tasks remain easy to spot.
        let rolledIndicator: ConversationRunIndicator | undefined
        if (!open && library.indicators) {
          const priority = {
            awaiting_approval: 5,
            running: 4,
            queued: 3,
            paused: 3,
            failed: 2,
            interrupted: 2,
            completed: 1,
          }
          for (const ind of library.indicators.values()) {
            if (ind.projectId !== project.id || ind.conversationId === library.current) continue
            if (!rolledIndicator || priority[ind.kind] > priority[rolledIndicator.kind]) {
              rolledIndicator = ind
            }
          }
        }
        return (
          <div key={project.id} className="project-group">
            <div className="project-label history-row" data-active={active}>
              <Button
                variant="ghost"
                size="sm"
                className="history-link"
                title={project.name}
                aria-description={project.path ? undefined : "Folder disconnected"}
                aria-expanded={rows.length ? open : undefined}
                onClick={() => {
                  if (!rows.length) fresh()
                  else toggle()
                }}
              >
                {!project.path ? (
                  <Unplug aria-hidden />
                ) : active || (open && rows.length > 0) ? (
                  <FolderOpen />
                ) : (
                  <Folder />
                )}
                <span className="truncate">{project.name}</span>
                <RunStatusGlyph indicator={rolledIndicator} />
                {rows.length > 0 && <ChevronRight className="project-arrow" />}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="history-more"
                    aria-label={"Manage " + project.name}
                  >
                    <Ellipsis />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={fresh}>
                    <SquarePen />
                    New workspace chat
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => go(() => p.show({ kind: "rename", project }))}>
                    <PenLine />
                    Rename
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="danger"
                    onSelect={() => go(() => p.show({ kind: "remove", project }))}
                  >
                    <Trash2 />
                    Remove workspace
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {open && rows.length > 0 && (
              <div className="project-threads">
                <Button variant="ghost" size="sm" onClick={fresh}>
                  <Plus />
                  New chat
                </Button>
                {rows.map((t) => (
                  <HistoryRow key={t.id} thread={t} library={library} />
                ))}
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
}

export function ProjectDialog({
  title,
  close,
  children,
  focusTitle = false,
}: {
  title: string
  close: () => void
  children: React.ReactNode
  focusTitle?: boolean
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <DialogContent
        className="project-panel"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          if (focusTitle) {
            event.preventDefault()
            heading.current?.focus()
          }
        }}
      >
        <DialogTitle ref={heading} tabIndex={focusTitle ? -1 : undefined}>
          {title}
        </DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}

export function ModelChoice({
  saved,
  active,
  close,
  openSaved,
  useModel,
}: {
  saved: SavedModel
  active: SavedModel
  close: () => void
  openSaved: () => void
  useModel: (always: boolean, skip: boolean) => void
}) {
  const [scope, setScope] = useState("once")
  const [skip, setSkip] = useState(false)
  const always = scope === "always" || skip
  return (
    <ProjectDialog title="Which model?" close={close} focusTitle>
      <div className="model-compare">
        <div>
          <div>
            <span>
              Active model <small>{active.target}</small>
            </span>
            <strong>{active.id}</strong>
          </div>
        </div>
        <div>
          <div>
            <span>
              Saved model <small>{saved.target}</small>
            </span>
            <strong>{saved.id}</strong>
          </div>
          <Button variant="outline" size="sm" aria-label="Open saved model" onClick={openSaved}>
            Open
          </Button>
        </div>
      </div>
      <div className="model-scope">
        <RadioGroup.Root
          value={always ? "always" : "once"}
          onValueChange={(value) => {
            setScope(value)
            if (value === "once") setSkip(false)
          }}
          orientation="horizontal"
          aria-label="Use active model"
        >
          <RadioGroup.Item value="once">Once</RadioGroup.Item>
          <RadioGroup.Item value="always">Always</RadioGroup.Item>
        </RadioGroup.Root>
        <p aria-live="polite">
          {skip
            ? "Save this model. Always use the active model here."
            : always
              ? "Save the active model for this workspace."
              : "Keep your saved model for next time."}
        </p>
        <label>
          <Checkbox.Root
            checked={skip}
            onCheckedChange={(v) => {
              setSkip(v === true)
            }}
          >
            <Checkbox.Indicator>
              <Check aria-hidden />
            </Checkbox.Indicator>
          </Checkbox.Root>
          Never ask again
        </label>
      </div>
      <div className="project-pair model-actions">
        <Button variant="ghost" onClick={close}>
          Go back
        </Button>
        <Button
          onClick={() => useModel(always, skip)}
          aria-label={always ? "Always use active model" : "Use active model once"}
        >
          {always ? "Save and use" : "Use once"}
        </Button>
      </div>
    </ProjectDialog>
  )
}

function AddFolder({
  p,
  start,
  close,
  target,
}: {
  p: Projects
  start: (project: Project, session: string) => void
  close: () => void
  target?: Project
}) {
  const [manual, enter] = useState(false)
  const [path, type] = useState("")
  const [error, warn] = useState("")
  const [busy, wait] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function add() {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    wait(true)
    warn("")
    try {
      const result = await projectApi<Opened | { cancelled: true }>(
        "open",
        {
          path: manual ? path.replace(/^"([a-z]:[\\/].*)"$/i, "$1") : null,
          identity: target?.identity ?? null,
        },
        controller.signal,
      )
      if ("cancelled" in result) return
      if (controller.signal.aborted) {
        closeSession(result.session)
        return
      }
      const { name, path: root, identity, session } = result
      const existing = p.items.find((item) => item.identity === identity)
      if (existing && !existing.path) {
        const linked = { ...existing, path: root }
        if (existing.id === p.current?.id) {
          close()
          p.reconnect(linked, session)
        } else start(linked, session)
        return
      }
      if (existing) {
        closeSession(session)
        warn("Already added as “" + existing.name + "”. Open it in the sidebar.")
        return
      }
      let label = name
      let i = 2
      while (p.items.some((item) => item.name === label)) label = name + " (" + i++ + ")"
      start({ id: newId(), name: label, path: root, identity }, session)
    } catch (e) {
      if (!controller.signal.aborted)
        warn(
          target && e instanceof Error && e.message === "WORKSPACE_CHANGED"
            ? "Choose the original folder. To use a different one, add a new workspace."
            : projectError(e),
        )
    } finally {
      pending.current = null
      wait(false)
    }
  }
  return (
    <ProjectDialog title={target ? "Reconnect folder" : "Add workspace"} close={close}>
      {busy ? (
        <div className="project-opening">
          <Activity label={manual ? "Checking folder" : "Choose a folder on your computer"} />
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
        </div>
      ) : (
        <form
          className="project-form"
          onSubmit={(e) => {
            e.preventDefault()
            void add()
          }}
        >
          <div className="project-intro">
            <span className="project-art" aria-hidden="true">
              <i />
            </span>
            <p>
              {target ? (
                <>
                  Choose the original folder for <strong>{target.name}</strong> to restore file
                  access.
                </>
              ) : (
                "Choose a folder on the computer running Mistl. This browser remembers its location."
              )}
            </p>
          </div>
          {manual && (
            <label>
              Folder path
              <Input
                autoFocus
                autoComplete="off"
                spellCheck={false}
                maxLength={4096}
                placeholder="C:\Projects\Portfolio"
                value={path}
                onChange={(e) => {
                  type(e.target.value)
                  warn("")
                }}
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="project-buttons">
            <Button disabled={manual && !path.trim()} type="submit">
              {manual ? (target ? "Reconnect" : "Add folder") : "Choose folder"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                enter(!manual)
                warn("")
              }}
            >
              {manual ? (
                <>
                  <ArrowLeft />
                  Back
                </>
              ) : (
                "Enter path manually"
              )}
            </Button>
          </div>
        </form>
      )}
    </ProjectDialog>
  )
}

export function ProjectManager({
  projects: p,
  start,
  remove,
}: {
  projects: Projects
  start: (project: Project, session: string) => void
  remove: (project: Project) => void
}) {
  const action = p.manage
  const close = () => p.show(undefined)
  const [name, setName] = useState(action && action.kind !== "add" ? action.project.name : "")
  if (p.releasePrompt) {
    const cancel = () => {
      p.releasePrompt?.cancel?.()
      p.promptRelease(undefined)
    }
    const leave = p.releasePrompt.leave
    const unlink = p.releasePrompt.unlink
    return (
      <ProjectDialog title={unlink ? "Disconnect folder?" : "Leave this workspace?"} close={cancel}>
        <p>
          {unlink
            ? "Your chats and files stay saved. Disconnecting clears Undo and forgets the folder location."
            : "Saved edits stay on disk. Leaving ends folder access and clears Undo for this session."}
        </p>
        <div className="project-buttons">
          <Button variant="outline" onClick={cancel}>
            Stay here
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              p.promptRelease(undefined)
              leave()
            }}
          >
            {unlink ? "Disconnect folder" : "Leave workspace"}
          </Button>
        </div>
      </ProjectDialog>
    )
  }
  if (!action) return null
  if (action.kind === "add") return <AddFolder {...{ p, start, close }} />
  if (action.kind === "reconnect")
    return <AddFolder {...{ p, start, close }} target={action.project} />
  const project = action.project
  if (action.kind === "rename") {
    const taken = p.items.some((item) => item.name === name.trim() && item.id !== project.id)
    return (
      <ProjectDialog title="Rename workspace" close={close}>
        <form
          className="project-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (!taken && name.trim()) {
              p.replace({ ...project, name: name.trim() })
              close()
            }
          }}
        >
          <label>
            Workspace name
            <Input
              autoFocus
              onFocus={(e) => e.target.select()}
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {taken && <p role="alert">Choose a different name.</p>}
          <Button disabled={!name.trim() || taken}>Save name</Button>
        </form>
      </ProjectDialog>
    )
  }
  return (
    <ProjectDialog title="Remove workspace?" close={close}>
      <p>
        Chats from <strong>{project.name}</strong> move to your regular history. Files stay on your
        computer.
      </p>
      <div className="project-buttons">
        <Button variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          onClick={() => {
            close()
            remove(project)
          }}
        >
          Remove workspace
        </Button>
      </div>
    </ProjectDialog>
  )
}
