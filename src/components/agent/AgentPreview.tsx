import { useEffect, useRef, useState, type RefObject } from "react"
import { Tabs } from "radix-ui"
import {
  ArrowLeft,
  Check,
  ChevronDown,
  FileCode2,
  Folder,
  FolderOpen,
  Minus,
  Plus,
  RotateCw,
  X,
} from "lucide-react"
import { inProgress, useAgent, type AgentScope, type Scenario } from "@/lib/agent"
import { Activity } from "../Feedback"
import { IconButton } from "../Controls"
import { Button } from "../ui/button"
import { Input } from "../ui/input"
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu"
import "./preview.css"

type Agent = ReturnType<typeof useAgent>
const examples: Record<Scenario, string> = {
  demo: "Edit a heading",
  interrupted: "Interrupted response",
  malformed: "Incomplete action",
  repeat: "Repeated action",
  unknown: "Unknown tool",
}

function Illustration({ folder = false }: { folder?: boolean }) {
  return (
    <div className="agent-art" aria-hidden="true">
      {folder ? (
        <div className="agent-folder">
          <i />
          <i />
          <span />
        </div>
      ) : (
        <div className="agent-paper">
          <div />
          <span>My portfolio</span>
          <i />
          <i />
        </div>
      )}
    </div>
  )
}

function Sample({ agent }: { agent: Agent }) {
  const { state, pending, run, error } = agent
  const [example, select] = useState<Scenario>("demo")
  const [reset, setReset] = useState(false)
  const task = state?.task
  const proposal = task?.proposal
  const working = inProgress(task)
  const confirm = !!proposal && task?.phase === "awaiting"
  const locked = !!pending || !!error
  const label =
    task?.phase === "completed"
      ? "Sample updated"
      : task?.phase === "failed"
        ? "Sample stopped"
        : task?.phase === "cancelled"
          ? "Sample cancelled"
          : task?.phase === "paused"
            ? "Sample paused"
            : confirm
              ? "Change the heading?"
              : "Running the sample"
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (task && document.documentElement.hasAttribute("data-keyboard"))
      heading.current?.focus({ preventScroll: true })
  }, [task?.id, label])

  if (!task || (reset && !working))
    return (
      <div className="agent-intro">
        <Illustration />
        <h3>Try a sample task</h3>
        <p>
          {example === "demo"
            ? "Review a heading change on a sample website. Your files and GPU stay untouched."
            : "See how Mistl handles a failed step. This simulation runs without a model."}
        </p>
        <div className="agent-buttons">
          <Button
            disabled={locked}
            onClick={async () => {
              if (await run("start", { scenario: example, previous: task?.id ?? null }))
                setReset(false)
            }}
          >
            {pending === "start" ? (
              <Activity label="Starting" />
            ) : example === "demo" ? (
              "Run sample"
            ) : (
              "Run simulation"
            )}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                className="agent-other"
                disabled={locked}
                aria-label="Choose sample scenario"
              >
                {example === "demo" ? "Other scenarios" : examples[example]} <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="center" className="agent-examples">
              {(Object.keys(examples) as Scenario[]).map((name) => (
                <DropdownMenuItem key={name} onSelect={() => select(name)}>
                  {examples[name]}
                  {example === name && <Check className="ml-auto" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    )
  const decide = (allow: boolean) =>
    void run("decide", { task: task.id, proposal: proposal?.id, allow })
  return (
    <div className="sample-run">
      <h3 ref={heading} tabIndex={-1} aria-live="polite">
        {label}
      </h3>
      <ol
        className="agent-events"
        aria-label="Sample activity"
        aria-live="polite"
        aria-relevant="additions"
      >
        {task.events.map((event) => (
          <li key={task.id + event.seq}>
            {event.kind === "retry" ? <RotateCw aria-hidden /> : <Check aria-hidden />}
            {event.label}
          </li>
        ))}
      </ol>
      {confirm && proposal ? (
        <>
          <div className="agent-diff">
            <div>
              <FileCode2 aria-hidden />
              {proposal.path}
            </div>
            <del>
              <Minus aria-hidden />
              <span className="sr-only">Remove</span>
              {proposal.before}
            </del>
            <ins>
              <Plus aria-hidden />
              <span className="sr-only">Add</span>
              {proposal.after}
            </ins>
          </div>
          <p>This only changes the sample. Your files stay as they are.</p>
          <div className="agent-pair">
            <Button variant="outline" disabled={locked} onClick={() => decide(false)}>
              Decline
            </Button>
            <Button disabled={locked} onClick={() => decide(true)}>
              Apply to sample
            </Button>
          </div>
        </>
      ) : (
        <>
          {task.summary ? (
            <p role="status">{task.summary}</p>
          ) : (
            <Activity
              label={
                task.phase === "planning"
                  ? "Checking the sample"
                  : task.phase === "executing"
                    ? "Running a step"
                    : "Checking the result"
              }
            />
          )}
          {working ? (
            <Button
              variant="outline"
              disabled={!!pending}
              onClick={() => void run("stop", { task: task.id })}
            >
              Stop sample
            </Button>
          ) : (
            <Button
              variant="outline"
              onClick={() => {
                select("demo")
                setReset(true)
              }}
            >
              Back to samples
            </Button>
          )}
        </>
      )}
    </div>
  )
}

function Workspace({ agent, temporary }: { agent: Agent; temporary: boolean }) {
  const { state, pending, error, run, clearError } = agent
  const [manual, showPath] = useState(false)
  const [path, enter] = useState("")
  const current = state?.current
  const recent = state?.recent ?? []
  const checking = pending === "inspect" || pending === "pick" || pending === "recent"
  const locked = !!pending
  const change = () => {
    showPath(false)
    enter("")
    clearError()
  }

  if (checking)
    return (
      <div className="agent-intro">
        <Illustration folder />
        <Activity label={pending === "pick" ? "Waiting for a folder" : "Checking folder"} />
        <p>
          {pending === "pick"
            ? "Choose a project on the computer running Mistl."
            : "Counting matching files locally."}
        </p>
        <div className="agent-buttons">
          <Button variant="outline" onClick={() => void run("revoke")}>
            Cancel
          </Button>
        </div>
      </div>
    )

  if (current)
    return (
      <div className="agent-inspected">
        <div className="agent-path">
          <FolderOpen aria-hidden />
          <div>
            <h3 dir="auto">{current.name}</h3>
            <p dir="ltr">{current.path}</p>
          </div>
        </div>
        <dl>
          <div>
            <dt>Project files</dt>
            <dd>{current.files.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Subfolders</dt>
            <dd>{current.folders.toLocaleString()}</dd>
          </div>
        </dl>
        <p role="status">
          {current.limited
            ? "Partial count. Some items couldn’t be checked. "
            : current.files === 0
              ? "No matching project files. "
              : ""}
          Hidden, private and ignored items are skipped. No files are edited or sent to a model.
        </p>
        <div className="agent-buttons">
          <Button
            variant="outline"
            disabled={locked}
            onClick={async () => {
              if (await run("revoke")) change()
            }}
          >
            Disconnect folder
          </Button>
          <span>Closing this preview also ends access.</span>
        </div>
      </div>
    )

  if (manual)
    return (
      <form
        className="agent-form"
        onSubmit={async (e) => {
          e.preventDefault()
          // Windows Explorer's Copy as path wraps the absolute path in quotes.
          const location = path.replace(/^"([a-z]:[\\/].*)"$/i, "$1")
          if (!locked && location && (await run("inspect", { path: location }))) change()
        }}
      >
        <Button type="button" variant="ghost" onClick={change}>
          <ArrowLeft />
          Back
        </Button>
        <h3>Enter a folder path</h3>
        <p>Use the full path on the computer running Mistl, even when you’re on a phone.</p>
        <label>
          Folder path
          <Input
            dir="ltr"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            maxLength={4096}
            placeholder={String.raw`C:\Projects\Portfolio`}
            value={path}
            onChange={(e) => {
              clearError()
              enter(e.target.value)
            }}
          />
        </label>
        <Button type="submit" disabled={!path.trim() || locked}>
          Check folder
        </Button>
      </form>
    )

  return (
    <div className="agent-intro">
      <Illustration folder />
      <h3>Check a project folder</h3>
      <p>Count files on the computer running Mistl. Nothing is edited or shared with a model.</p>
      <div className="agent-buttons">
        <Button disabled={locked} onClick={() => void run("pick")}>
          Choose folder
        </Button>
        <Button
          variant="ghost"
          disabled={locked}
          onClick={() => {
            clearError()
            showPath(true)
          }}
        >
          Enter path manually
        </Button>
      </div>
      {!temporary && recent.length > 0 && (
        <section className="agent-recent" aria-label="Recent folders">
          <h4>Recent in this chat</h4>
          {recent.map((item) => (
            <div key={item.id}>
              <Button
                variant="ghost"
                disabled={locked}
                onClick={() => void run("recent", { id: item.id })}
              >
                <Folder aria-hidden />
                <span dir="auto">{item.name}</span>
              </Button>
              <IconButton
                label={"Forget " + item.name}
                disabled={locked}
                onClick={() => void run("forget", { id: item.id })}
              >
                <X />
              </IconButton>
            </div>
          ))}
        </section>
      )}
      {temporary && !error && <small>Temporary chat won’t remember this folder.</small>}
    </div>
  )
}

export default function AgentPreview({
  scope,
  close,
  trigger,
}: {
  scope: AgentScope
  close: () => void
  trigger: RefObject<HTMLButtonElement | null>
}) {
  const agent = useAgent(scope)
  const [tab, select] = useState("sample")
  const { error, pending, state, run, clearError, message } = agent
  const ended = !state || ["EXPIRED", "LOCAL_ONLY"].includes(error)
  const resync = error === "OFFLINE" || error === "STALE" || error === "FAILED"
  const locked = !!pending || inProgress(state?.task) || resync
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          agent.release()
          close()
        }
      }}
    >
      <DialogContent
        className="agent-panel"
        aria-describedby={undefined}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          trigger.current?.focus({ preventScroll: true })
        }}
      >
        <DialogTitle>Agent preview</DialogTitle>
        {ended ? (
          <div className="agent-connect">
            {message ? (
              <>
                <p role="alert">{message}</p>
                <Button onClick={agent.retry}>Reconnect</Button>
              </>
            ) : (
              <Activity label="Opening preview" />
            )}
          </div>
        ) : (
          <Tabs.Root
            value={tab}
            onValueChange={(next) => {
              clearError()
              if (next === "sample" && state.current) void run("revoke")
              select(next)
            }}
          >
            <Tabs.List className="agent-tabs" aria-label="Agent preview" data-tab={tab}>
              <Tabs.Trigger value="sample" disabled={tab !== "sample" && locked}>
                Sample task
              </Tabs.Trigger>
              <Tabs.Trigger value="workspace" disabled={tab !== "workspace" && locked}>
                Workspace
              </Tabs.Trigger>
            </Tabs.List>
            <Tabs.Content value="sample">
              <Sample agent={agent} />
            </Tabs.Content>
            <Tabs.Content value="workspace">
              <Workspace agent={agent} temporary={scope.temporary} />
            </Tabs.Content>
            {message && (
              <div className="agent-error">
                <p role="alert">{message}</p>
                {resync && (
                  <Button variant="outline" onClick={() => void run("status")}>
                    Refresh status
                  </Button>
                )}
              </div>
            )}
          </Tabs.Root>
        )}
      </DialogContent>
    </Dialog>
  )
}
