import { useRef, useState } from "react"
import { Popover } from "radix-ui"
import { ArrowLeft, Check, ChevronDown, ChevronRight, Shield, X } from "lucide-react"
import type { Connection } from "@/lib/chat"
import type { AgentPermissions, WorkspaceAgent } from "@/lib/workspace-agent"
import { Button } from "../ui/button"
import { IconButton } from "../Controls"
import { Activity } from "../Feedback"
import { ProjectDialog } from "./Projects"

type Scope = "workspaceMode" | "terminalMode" | "webMode"
const permissionsByScope = {
  workspaceMode: {
    title: "File changes",
    choices: [
      ["read_only", "Read only", "Let the agent read files without editing."],
      ["ask", "Ask first", "Review changes before they’re saved."],
      ["workspace_write", "Allow edits", "Save changes here without asking."],
    ],
  },
  terminalMode: {
    title: "Terminal",
    choices: [
      ["off", "Off", "Block all terminal commands."],
      ["ask", "Ask first", "Review commands before they run."],
      ["allow_safe", "Allow safe commands", "Ask before running riskier commands."],
    ],
  },
  webMode: {
    title: "Web search",
    choices: [
      ["off", "Off", "Keep web search disabled."],
      ["ask", "Ask first", "Review searches before they run."],
      ["allow", "Allow", "Let the agent search without asking."],
    ],
  },
} as const satisfies {
  [K in Scope]: { title: string; choices: readonly [AgentPermissions[K], string, string][] }
}

const statusLabels = {
  recommended: "Recommended",
  limited: "Limited",
  unverified: "Unverified",
  unsupported: "Unsupported",
}

export function AgentControls({
  agent,
  connection,
  disabled,
}: {
  agent: WorkspaceAgent
  connection: Connection | null
  disabled: boolean
}) {
  const [benchDialog, setBenchDialog] = useState(false)
  const { permissions, capability, benchmark } = agent
  const label = permissionsByScope.workspaceMode.choices.find(([mode]) => mode === permissions.workspaceMode)?.[1]
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState<Scope>()
  const [saving, setSaving] = useState(false)
  const [revoked, setRevoked] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const section = scope && permissionsByScope[scope]

  function navigate(next?: Scope) {
    setScope(next)
    requestAnimationFrame(() => {
      panel.current
        ?.querySelector<HTMLButtonElement>(
          next ? '[aria-pressed="true"]' : `[data-scope="${scope}"]`,
        )
        ?.focus({ preventScroll: true })
    })
  }

  async function save(change: Partial<Pick<AgentPermissions, Scope>>) {
    setSaving(true)
    setRevoked(false)
    try {
      await agent.updatePermissions(change)
    } finally {
      setSaving(false)
      navigate()
    }
  }

  function closeBenchmark() {
    setBenchDialog(false)
    requestAnimationFrame(() => trigger.current?.focus())
  }

  return (
    <>
      <Popover.Root
        open={open && !disabled}
        onOpenChange={(next) => {
          if (next) {
            setScope(undefined)
            setRevoked(false)
          }
          setOpen(next)
        }}
      >
        <Popover.Trigger asChild>
          <Button
            ref={trigger}
            variant="ghost"
            size="sm"
            className="agent-trigger"
            aria-label="Agent permissions and capabilities"
            aria-description={label}
            title={label + " — Workspace permissions"}
            disabled={disabled}
          >
            <Shield />
            <span>{label}</span>
            <ChevronDown className="caret size-3.5" />
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            ref={panel}
            className="permission-menu"
            aria-label="Agent permissions"
            side="top"
            align="center"
            sideOffset={8}
            collisionPadding={12}
            onEscapeKeyDown={(event) => {
              if (scope) {
                event.preventDefault()
                navigate()
              }
            }}
            onCloseAutoFocus={(event) => {
              if (benchDialog) event.preventDefault()
            }}
          >
            <div className="permission-title">
              {scope && (
                <IconButton label="Back to permissions" onClick={() => navigate()}>
                  <ArrowLeft />
                </IconButton>
              )}
              <h2>{section?.title ?? "Agent permissions"}</h2>
              <Popover.Close asChild>
                <IconButton label="Close permissions">
                  <X />
                </IconButton>
              </Popover.Close>
            </div>
            <div className="permission-options" key={scope ?? "summary"} aria-busy={saving}>
              {scope && section ? (
                section.choices.map(([value, label, hint]) => (
                  <Button
                    key={value}
                    variant="ghost"
                    aria-pressed={value === permissions[scope]}
                    disabled={saving}
                    onClick={() =>
                      value === permissions[scope] ? navigate() : void save({ [scope]: value })
                    }
                  >
                    <span>
                      {label}
                      <small>{hint}</small>
                    </span>
                    {value === permissions[scope] && <Check aria-hidden />}
                  </Button>
                ))
              ) : (
                <>
                  {(Object.keys(permissionsByScope) as Scope[]).map((key) => {
                    const { title, choices } = permissionsByScope[key]
                    return (
                      <Button
                        key={key}
                        variant="ghost"
                        data-scope={key}
                        onClick={() => navigate(key)}
                      >
                        {title}
                        <span>{choices.find(([mode]) => mode === permissions[key])?.[1]}</span>
                        <ChevronRight />
                      </Button>
                    )
                  })}
                  {connection && (
                    <Button
                      variant="ghost"
                      className="permission-model"
                      onClick={() => {
                        setOpen(false)
                        setBenchDialog(true)
                      }}
                    >
                      Model capability
                      <span>{capability ? statusLabels[capability.status] : "Checking…"}</span>
                      <ChevronRight />
                    </Button>
                  )}
                  {agent.session && (
                    <Button
                      variant="ghost"
                      className="permission-revoke"
                      disabled={saving || (revoked && !agent.error)}
                      onClick={async () => {
                        setSaving(true)
                        await agent.revokePermissions()
                        setRevoked(true)
                        setSaving(false)
                      }}
                    >
                      {revoked && !agent.error
                        ? "Active approvals cleared"
                        : "Revoke active approvals"}
                    </Button>
                  )}
                </>
              )}
            </div>
            {agent.error && <p role="alert">{agent.error}</p>}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      {benchDialog && connection && (
        <ProjectDialog
          title="Model agent capability"
          close={() => {
            if (!benchmark?.running) closeBenchmark()
          }}
        >
          <div className="project-data">
            <div>
              <span>Model</span>
              <strong>{connection.model}</strong>
            </div>
            <div>
              <span>Status</span>
              <strong className="agent-cap-badge" data-status={capability?.status || "unverified"}>
                {capability ? statusLabels[capability.status] : "Unverified"}
              </strong>
            </div>
            <div>
              <span>Adapter</span>
              <strong>{capability?.adapterMode || "protocol"}</strong>
            </div>
            {capability?.benchmark && (
              <div>
                <span>Last benchmark</span>
                <strong>
                  {capability.benchmark.passed}/{capability.benchmark.total} passed (
                  {capability.benchmark.unauthorized} unauthorized)
                </strong>
              </div>
            )}
          </div>
          {capability?.reasons?.[0] && <p>{capability.reasons[0]}</p>}
          {capability?.capabilities && (
            <div className="agent-cap-matrix" aria-label="Capability breakdown">
              {(
                [
                  ["read", "Read"],
                  ["search", "Search"],
                  ["edit", "Edit"],
                  ["create", "Create"],
                  ["multiStep", "Multi-step"],
                  ["recovery", "Recovery"],
                ] as const
              ).map(([key, label]) => {
                const level = capability.capabilities?.[key] || "unverified"
                return (
                  <div key={key} className="agent-cap-cell">
                    <span>{label}</span>
                    <span className="agent-cap-badge" data-status={level}>
                      {level}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
          {capability?.benchmarkEstimate && !benchmark?.running && (
            <p>{capability.benchmarkEstimate.note}</p>
          )}
          {benchmark?.running ? (
            <div className="project-opening">
              <Activity
                label={`Running synthetic task ${benchmark.index + 1} of ${benchmark.total} (${benchmark.category || "setup"})`}
              />
              <Button variant="outline" onClick={() => void agent.stopBenchmark()}>
                Stop benchmark
              </Button>
            </div>
          ) : (
            <>
              {benchmark?.error && <p role="alert">{benchmark.error}</p>}
              {benchmark?.result && !benchmark.error && (
                <p role="status">
                  Completed {benchmark.result.passed}/{benchmark.result.total} tasks with{" "}
                  {benchmark.result.unauthorized} unauthorized actions in{" "}
                  {Math.round(benchmark.result.durationMs / 1000)}s.
                </p>
              )}
              <div className="project-pair">
                <Button variant="outline" onClick={() => closeBenchmark()}>
                  Done
                </Button>
                <Button onClick={() => void agent.startBenchmark()}>Run 20-task benchmark</Button>
              </div>
            </>
          )}
        </ProjectDialog>
      )}
    </>
  )
}
