import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  Bookmark,
  Files,
  FileDiff,
  Box,
  ChevronDown,
  FolderOpen,
  FileText,
  History,
  Unplug,
  X,
  BellOff,
  Bell,
  SquarePen,
} from "lucide-react"
import { Button } from "../ui/button"
import { Textarea } from "../ui/textarea"
import { IconButton } from "../Controls"
import { Activity } from "../Feedback"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "../ui/dropdown-menu"
import { complete, newId, type Settings, type Connection, type Message } from "@/lib/chat"
import { estimateTokens } from "@/lib/context"
import { fileRequest, parseModelEdit } from "@/lib/file-request.mjs"
import {
  modelPreference,
  sameModel,
  projectApi,
  projectError,
  type SourceFile,
  type Projects,
  type SavedModel,
  type Proposal,
  type EditPreview,
} from "@/lib/projects"
import { Reasoning } from "../Reasoning"
import { ProjectDialog } from "./Projects"
import type { WorkspaceAgent } from "@/lib/workspace-agent"

const Explorer = lazy(() => import("./Explorer").then((m) => ({ default: m.Explorer })))
const SelectedFileIcon = lazy(() => import("./fileTypes").then((m) => ({ default: m.FileIcon })))
const EditDrawer = lazy(() => import("./EditDrawer"))
const AgentChangesDrawer = lazy(() => import("./AgentChangesDrawer"))
const AgentDiagnosticsDrawer = lazy(() => import("./AgentDiagnosticsDrawer"))

type Review = EditPreview & { id: string; manual?: boolean; reasoning?: string; model?: string }

// The API verifies a unique match and normalizes the replacement's line endings.
// Rebuild the exact file locally, with no second read between review and approval.
function preview(file: SourceFile, proposal: Proposal): Review {
  const { before, after, id, path } = proposal
  const original = file.text
  const index = original.indexOf(before)
  if (file.path !== path || index < 0 || original.lastIndexOf(before) !== index)
    throw Error("FILE_CHANGED")
  return {
    id,
    path,
    original,
    updated: original.slice(0, index) + after + original.slice(index + before.length),
  }
}

type TurnOptions = {
  p: Projects
  connection: Connection | null
  settings: Settings
  request: string
  budget: { window?: number; reply: number; turns: number }
  record: (result: string, edit?: Message["edit"], model?: string) => void
  refresh: () => void
}
export function useProjectTurn({
  p,
  connection,
  settings,
  request,
  budget,
  record,
  refresh,
}: TurnOptions) {
  const [consent, ask] = useState<Connection>()
  const [review, propose] = useState<Review>()
  const [error, fail] = useState("")
  const [saving, setSaving] = useState(false)
  const [progress, report] = useState("")
  const [reasoning, setReasoning] = useState("")
  const active = useRef<AbortController | null>(null)
  const committing = useRef(false)
  const { file, session, mode } = p
  const currentSession = useRef(session)
  useEffect(() => {
    if (!review) return
    // Match the server's review lifetime. The server verifies it again on Apply.
    const timeout = window.setTimeout(() => {
      if (!committing.current) fail(projectError(Error("STALE")))
    }, 120_000)
    return () => window.clearTimeout(timeout)
  }, [review])
  useEffect(() => {
    ask(undefined)
  }, [file, connection, session])
  useEffect(() => {
    currentSession.current = session
    const reset = () => {
      currentSession.current = ""
      setReasoning("")
      active.current?.abort()
      active.current = null
      report("")
      propose(undefined)
      ask(undefined)
    }
    window.addEventListener("pagehide", reset)
    return () => {
      window.removeEventListener("pagehide", reset)
      reset()
    }
  }, [session])
  function stop() {
    setReasoning("")
    active.current?.abort()
    active.current = null
    ask(undefined)
    report("")
  }
  function problem(e: unknown) {
    if (
      e instanceof Error &&
      ["EXPIRED", "WORKSPACE_REVOKED", "WORKSPACE_CHANGED"].includes(e.message)
    )
      p.releaseAccess()
    else if (e instanceof Error && ["FILE_CHANGED", "FILE_DENIED"].includes(e.message))
      p.selectFile(undefined)
    p.notify(projectError(e))
  }
  async function run() {
    if (!file || !connection || consent !== connection || !session || active.current || review)
      return
    ask(undefined)
    p.notify("")
    fail("")
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    let frame = 0
    let thoughts = ""
    try {
      report("Checking the file")
      const { path, revision } = file
      const latest = await projectApi<SourceFile>("read", { session, path }, signal)
      signal.throwIfAborted()
      if (latest.revision !== revision) throw Error("FILE_CHANGED")
      const turn = fileRequest(mode, request.trim(), file)
      let answer = ""
      report("Waiting for the model…")
      try {
        await complete(
          connection,
          turn.messages as [{ role: "user"; content: string }],
          { ...settings, instructions: turn.instructions },
          signal,
          (chunk, replace) => {
            signal.throwIfAborted()
            if (!answer && chunk)
              report(mode === "edit" ? "Receiving changes…" : "Receiving answer…")
            answer = replace ? chunk : answer + chunk
            if (answer.length > 196608) throw Error("LIMIT")
          },
          budget,
          (text) => {
            if (!text || signal.aborted) return
            thoughts += text
            if (!frame)
              frame = requestAnimationFrame(() => {
                frame = 0
                if (active.current === controller && !signal.aborted) setReasoning(thoughts)
              })
          },
        )
      } catch (e) {
        throw Error(
          e instanceof Error && /context|length|LIMIT/i.test(e.message) ? "LIMIT" : "MODEL",
        )
      }
      signal.throwIfAborted()
      if (mode === "read") {
        if (!answer.trim()) throw Error("MODEL")
        record(answer)
        p.selectFile(undefined)
      } else {
        report("Verifying the change")
        const edit = parseModelEdit(answer, file.text)
        const proposal = await projectApi<Proposal>(
          "prepare",
          { session, path, revision, before: edit.before, after: edit.after },
          signal,
        )
        signal.throwIfAborted()
        propose({
          ...preview(file, proposal),
          reasoning: thoughts,
          model: connection.model,
          summary: "summary" in edit ? edit.summary : undefined,
        })
      }
    } catch (e) {
      if (!signal.aborted) problem(e)
    } finally {
      cancelAnimationFrame(frame)
      if (active.current === controller) {
        setReasoning("")
        report("")
        active.current = null
        if (connection.provider === "colab") refresh()
      }
    }
  }
  async function apply(added: number, removed: number) {
    if (!review || committing.current || error) return
    committing.current = true
    setSaving(true)
    try {
      const { undo } = await projectApi<{ undo: string }>("apply", { session, id: review.id })
      if (!session || currentSession.current !== session) return
      const { path, original, updated, summary } = review
      // A receipt links the message to its diff without persisting the undo capability.
      const receipt = newId()
      p.setChanges((old) =>
        [
          { undo, receipt, path, original, updated, summary },
          ...old.filter((item) => item.path !== path),
        ].slice(0, 5),
      )
      if (!review.manual) record(summary || "", { receipt, path, added, removed }, review.model)
      p.notify("")
      p.selectFile(undefined)
      propose(undefined)
    } catch (e) {
      fail(projectError(e))
    } finally {
      committing.current = false
      setSaving(false)
    }
  }
  function decline() {
    if (!review || committing.current) return
    if (!error) void projectApi("discard", { session, id: review.id }).catch(() => {})
    else p.selectFile(undefined)
    propose(undefined)
    fail("")
  }
  function manual(proposal: Proposal) {
    fail("")
    p.notify("")
    if (file) propose({ ...preview(file, proposal), manual: true })
  }
  return {
    confirm: () => {
      if (connection) ask(connection)
    },
    consent: !!consent && consent === connection,
    cancel: () => ask(undefined),
    run,
    progress,
    reasoning,
    stop,
    review,
    apply,
    decline,
    saving,
    error,
    manual,
  }
}
type Props = {
  slot: HTMLDivElement | null
  p: Projects
  turn: ReturnType<typeof useProjectTurn>
  agent: WorkspaceAgent
  connection: Connection | null
  busy: boolean
  attached: boolean
  request: string
  recall: (model: SavedModel) => void
  start: () => void
  leave: () => void
  focus: () => void
}

function Consent({
  p,
  connection,
  turn,
  request,
}: Pick<Props, "p" | "turn" | "request"> & { connection: Connection }) {
  const file = p.file!
  const prompt = fileRequest(p.mode, request.trim(), file)
  const tokens = estimateTokens([
    { role: "system", content: prompt.instructions },
    ...prompt.messages,
  ])
  const target = modelPreference(connection).target
  const location =
    target === "Server"
      ? new URL(connection.url).host
      : target === "Colab"
        ? "Google Colab"
        : "This computer"
  return (
    <ProjectDialog title="Share this file once?" close={turn.cancel}>
      <div className="project-data">
        <div>
          <span>File</span>
          <strong>{file.path}</strong>
        </div>
        <div>
          <span>Model</span>
          <strong>{connection.model}</strong>
        </div>
        <div>
          <span>Runs on</span>
          <strong>{location}</strong>
        </div>
        <div>
          <span>Estimated input</span>
          <strong>{tokens.toLocaleString()} tokens</strong>
        </div>
      </div>
      <p>
        The model receives this file and your request once.{" "}
        {p.mode === "edit"
          ? "Review before saving. The summary stays in this chat."
          : "The answer is saved in this chat."}
      </p>
      <div className="project-pair">
        <Button variant="outline" onClick={turn.cancel}>
          Cancel
        </Button>
        <Button onClick={() => void turn.run()}>Send once</Button>
      </div>
    </ProjectDialog>
  )
}

function ReplaceText({
  p,
  close,
  review,
}: {
  p: Projects
  close: () => void
  review: (edit: Proposal) => void
}) {
  const file = p.file!
  const [before, find] = useState("")
  const [after, replace] = useState("")
  const [busy, wait] = useState(false)
  const [error, warn] = useState("")
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const index = file.text.indexOf(before)
  const reason = !before
    ? ""
    : index < 0
      ? "No match in this file."
      : index !== file.text.lastIndexOf(before)
        ? "Include more text to match just once."
        : ""
  const valid = !!before && !reason && before !== after
  async function prepare() {
    if (!valid || controller.current) return
    controller.current = new AbortController()
    const { signal } = controller.current
    wait(true)
    warn("")
    try {
      const proposal = await projectApi<Proposal>(
        "prepare",
        { session: p.session, path: file.path, revision: file.revision, before, after },
        signal,
      )
      if (!signal.aborted) review(proposal)
    } catch (e) {
      if (!signal.aborted)
        warn(
          e instanceof Error && e.message === "EDIT_INVALID"
            ? "Choose a different replacement."
            : projectError(e),
        )
    } finally {
      controller.current = null
      wait(false)
    }
  }
  return (
    <ProjectDialog title="Replace text" close={close}>
      <form
        className="project-form"
        onSubmit={(e) => {
          e.preventDefault()
          void prepare()
        }}
      >
        <p>
          Review a change in <strong>{file.path}</strong> without sending anything to a model.
        </p>
        <label>
          Find
          <Textarea
            autoFocus
            spellCheck={false}
            rows={2}
            disabled={busy}
            value={before}
            onChange={(e) => {
              find(e.target.value)
              warn("")
            }}
          />
        </label>
        <label>
          Replace with
          <Textarea
            spellCheck={false}
            rows={2}
            disabled={busy}
            value={after}
            onChange={(e) => {
              replace(e.target.value)
              warn("")
            }}
          />
        </label>
        {(error || reason) && <p role="status">{error || reason}</p>}
        <Button disabled={!valid || busy}>{busy ? "Checking…" : "Review change"}</Button>
      </form>
    </ProjectDialog>
  )
}

export default function ProjectTools({
  slot,
  p,
  turn,
  agent,
  connection,
  busy,
  request,
  attached,
  recall,
  start,
  leave,
  focus,
}: Props) {
  const history = !!p.activeEdit
  const [hidden, dismiss] = useState(false)
  const [manual, replace] = useState(false)
  const latest = p.changes[0]?.undo
  const previous = useRef(latest)
  const [savedEdit, announce] = useState(false)
  useEffect(() => {
    const changed = latest && previous.current !== latest && !history
    previous.current = latest
    announce(!!changed)
    if (!changed) return
    const timer = window.setTimeout(() => announce(false), 3200)
    return () => window.clearTimeout(timer)
  }, [latest, history])
  const project = p.current!
  const saved = project.model
  const live = connection ? modelPreference(connection) : undefined
  const mismatch = saved && !sameModel(saved, live)
  const locked = busy || p.connecting || !!turn.review || history || agent.active
  const hasChanges = (agent.task?.allChanges ?? agent.task?.changes ?? []).some(
    (change) => change.status !== "reverted",
  )
  const clear = () => {
    p.notify("")
    p.selectFile(undefined)
  }
  return (
    <>
      {slot &&
        createPortal(
          <div className="project-bar" role="group" aria-label="Workspace">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={locked}
                  className="project-switch"
                  title={project.name}
                  aria-label={"Workspace options for " + project.name}
                >
                  <FolderOpen />
                  <span className="truncate">{project.name}</span>
                  <ChevronDown className="caret" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="project-menu">
                <DropdownMenuLabel className="compact-workspace-name truncate">
                  {project.name}
                </DropdownMenuLabel>
                {hasChanges && (
                  <DropdownMenuItem
                    className="compact-changes"
                    disabled={agent.active}
                    onSelect={() => agent.setDrawerOpen(true)}
                  >
                    <FileDiff />
                    Workspace changes
                  </DropdownMenuItem>
                )}
                {!!p.changes.length && (
                  <DropdownMenuItem
                    className={hasChanges ? undefined : "compact-changes"}
                    onSelect={() => p.openEdit(p.changes[0].receipt)}
                  >
                    <History />
                    Recent edits
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={start}>
                  <SquarePen />
                  New workspace chat
                </DropdownMenuItem>
                {(saved || live) && <DropdownMenuSeparator />}
                {saved && (
                  <DropdownMenuItem disabled={!mismatch} onSelect={() => recall(saved)}>
                    <Box />
                    <span className="truncate">
                      {mismatch ? "Open " : "Using "}
                      {saved.id}
                    </span>
                  </DropdownMenuItem>
                )}
                {live && !sameModel(saved, live) && (
                  <DropdownMenuItem onSelect={() => p.replace({ ...project, model: live })}>
                    <Bookmark />
                    Save current model
                  </DropdownMenuItem>
                )}
                {saved && (
                  <DropdownMenuItem
                    onSelect={() => {
                      dismiss(false)
                      p.replace({
                        ...project,
                        hideModelReminder: !(project.hideModelReminder || hidden),
                      })
                    }}
                  >
                    {project.hideModelReminder || hidden ? <Bell /> : <BellOff />}
                    {project.hideModelReminder || hidden
                      ? "Show saved model reminder"
                      : "Never show model reminder"}
                  </DropdownMenuItem>
                )}
                {saved && project.useActiveModel && (
                  <DropdownMenuItem
                    onSelect={() => p.replace({ ...project, useActiveModel: false })}
                  >
                    Ask when models differ
                  </DropdownMenuItem>
                )}
                {saved && (
                  <DropdownMenuItem
                    onSelect={() =>
                      p.replace({
                        ...project,
                        model: null,
                        useActiveModel: false,
                        hideModelReminder: false,
                      })
                    }
                  >
                    Forget saved model
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={leave}>
                  <Unplug />
                  {project.path ? "Disconnect folder" : "Leave workspace"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {hasChanges ? (
              <Button
                aria-label="Workspace changes"
                className="project-changes"
                variant="ghost"
                title="Workspace changes"
                disabled={agent.active}
                onClick={() => agent.setDrawerOpen(true)}
              >
                <FileDiff />
                <span>Changes</span>
              </Button>
            ) : (
              !!p.changes.length && (
                <IconButton
                  label="Recent edits"
                  className="project-changes"
                  side="bottom"
                  disabled={locked}
                  onClick={() => p.openEdit(p.changes[0].receipt)}
                >
                  <History />
                </IconButton>
              )
            )}
            <Button
              size="sm"
              variant="ghost"
              className="project-files"
              aria-label={project.path ? "Files" : "Reconnect folder"}
              title={project.path ? "Workspace files" : "Reconnect folder"}
              aria-haspopup="dialog"
              disabled={locked || attached}
              onClick={() => void p.explore()}
            >
              {project.path ? <Files /> : <Unplug />}
              <span>{!project.path ? "Reconnect" : p.connecting ? "Opening…" : "Files"}</span>
            </Button>
          </div>,
          slot,
        )}
      <span role="status" className="sr-only">
        {savedEdit ? "File saved" : ""}
      </span>
      {mismatch && !project.hideModelReminder && !hidden && !p.file && !p.notice && (
        <div className="project-saved">
          <span className="truncate" title={saved.id}>
            Saved model <strong>{saved.id.split("/").pop()}</strong>
          </span>
          <Button size="sm" variant="ghost" disabled={locked} onClick={() => recall(saved)}>
            Open
          </Button>
          <IconButton
            label="Dismiss model reminder"
            disabled={locked}
            onClick={() => dismiss(true)}
          >
            <X />
          </IconButton>
        </div>
      )}
      {p.file && (
        <div className="project-selection">
          <Suspense fallback={<FileText />}>
            <SelectedFileIcon name={p.file.path} />
          </Suspense>
          <span className="truncate" title={p.file.path}>
            {p.file.path}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" disabled={busy}>
                {p.mode === "edit" ? "Edit" : "Ask"}
                <ChevronDown className="caret" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onSelect={() => {
                  p.notify("")
                  p.setMode("read")
                }}
              >
                Ask about file
              </DropdownMenuItem>
              <DropdownMenuItem disabled={agent.permissions.workspaceMode === "read_only"}
                onSelect={() => {
                  p.notify("")
                  p.setMode("edit")
                }}
              >
                Suggest an edit
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={agent.permissions.workspaceMode === "read_only"} onSelect={() => replace(true)}>Replace text</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <IconButton label="Remove workspace file" disabled={busy} onClick={clear}>
            <X />
          </IconButton>
        </div>
      )}
      {turn.progress && (
        <div className="project-progress">
          {turn.reasoning ? (
            <Reasoning
              text={turn.reasoning}
              activity={turn.progress.startsWith("Waiting") ? "Reasoning" : turn.progress}
              live
            />
          ) : (
            <Activity label={turn.progress} />
          )}
        </div>
      )}
      {(p.notice || agent.error) && (
        <div className="project-notice">
          <span role="alert">{p.notice || agent.error}</span>
          {p.file && p.mode === "edit" && (
            <Button variant="outline" size="sm" onClick={() => replace(true)}>
              Replace text
            </Button>
          )}
          <IconButton
            label="Dismiss"
            onClick={() => {
              p.notify("")
              agent.clearError()
            }}
          >
            <X />
          </IconButton>
        </div>
      )}
      {manual && p.file && (
        <ReplaceText
          p={p}
          close={() => replace(false)}
          review={(edit) => {
            replace(false)
            turn.manual(edit)
          }}
        />
      )}
      {turn.consent && connection && p.file && <Consent {...{ p, turn, connection, request }} />}
      <Suspense fallback={<Activity label="Opening files" />}>
        {project.path && p.browse && p.session && (
          <Explorer
            name={project.name}
            session={p.session}
            selected={p.file?.path}
            initialPath={p.previewPath}
            onSelect={(file) => {
              if (agent.permissions.workspaceMode === "read_only") p.setMode("read")
              p.selectFile(file)
              p.setBrowse(false)
              focus()
            }}
            close={() => p.setBrowse(false)}
            onExpired={() => {
              p.releaseAccess()
              p.notify("Session expired. Open Files to reconnect.")
            }}
          />
        )}
        {project.path && p.session && (turn.review || history) && (
          <EditDrawer
            p={p}
            review={turn.review}
            onApply={turn.apply}
            close={turn.review ? turn.decline : () => p.openEdit("")}
            saving={turn.saving}
            error={turn.error}
          />
        )}
        {project.path && agent.drawerOpen && (agent.task || agent.drawerChanges.length > 0) && (
          <AgentChangesDrawer
            task={agent.task}
            extraChanges={agent.drawerChanges}
            taskId={agent.drawerTaskId}
            initialPath={agent.drawerFocusPath}
            close={() => agent.setDrawerOpen(false)}
            onDecide={(proposalId, decision) => agent.decide(proposalId, decision)}
            onUndo={(opts) => agent.undo(opts)}
          />
        )}
        {project.path && agent.diagnosticsOpen && agent.task && (
          <AgentDiagnosticsDrawer task={agent.task} close={() => agent.setDiagnosticsOpen(false)} />
        )}
      </Suspense>
    </>
  )
}
