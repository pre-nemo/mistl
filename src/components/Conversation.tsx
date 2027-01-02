import { Issue, Notice } from "./Feedback"
import { Button } from "./ui/button"
import { memo, useLayoutEffect, useState, useRef } from "react"
import { Reasoning, ReplyStatus } from "./Reasoning"
import { ArrowDown, Check, Copy, FileText, RefreshCw } from "lucide-react"
import type { Message } from "@/lib/chat"
import type { AgentChange, AgentCitation, WorkspaceAgent } from "@/lib/workspace-agent"
import { IconButton } from "./Controls"
import { InspectFile, CitationsList, LiveAgentRun, SavedAgentSummary } from "./agent/AgentRun"
import { RichMarkdown } from "./RichMarkdown"
import logo from "/mistl.svg?inline"

const Bubble = memo(function Bubble({
  message,
  pending,
  viewEdit,
  onReviewAgent,
  onOpenAgentFile,
  onUndoAgentTask,
  agentLiveChanges,
  onOpenDiagnostics,
  onRetryAgent,
  onContinueRemaining,
  onChooseModel,
  onContinueInChat,
  activity,
  retry,
  context,
}: {
  message: Message
  pending: boolean
  viewEdit?: () => void
  onReviewAgent?: () => void
  onOpenAgentFile?: (path: string) => void
  onUndoAgentTask?: (taskId: string) => void
  agentLiveChanges?: AgentChange[]
  onOpenDiagnostics?: () => void
  onRetryAgent?: () => void
  onContinueRemaining?: (verifiedPaths: string[]) => void
  onChooseModel?: () => void
  onContinueInChat?: () => void
  activity?: string
  retry?: () => void
  context?: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const user = message.role === "user"
  const waiting = pending && !message.content
  const reasoning = message.reasoning?.trim()
  async function copy() {
    try {
      await navigator.clipboard.writeText(message.content)
      setCopied(true)
      setFailed(false)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setFailed(true)
    }
  }
  return (
    <article data-slot="bubble" className={user ? "user" : "assistant"}>
      {!user && (
        <div className="author">
          <img src={logo} alt="Mistl" />
          <span className="truncate">{message.calculation ? "Calculator" : message.model}</span>
        </div>
      )}
      {message.file && (
        <span className="file">
          <FileText />
          <span className="truncate">{message.file.name}</span>
        </span>
      )}
      {user ? (
        <div className="balloon">{message.content}</div>
      ) : (
        <div className="markdown">
          {reasoning ? (
            <Reasoning
              text={reasoning}
              thinkingMs={message.thinkingMs}
              thinkingStartedAt={message.thinkingStartedAt}
              activity={pending ? activity || (waiting ? "Waiting for a reply…" : "") : undefined}
            />
          ) : waiting ? (
            <ReplyStatus label={activity || "Waiting for a reply…"} />
          ) : null}
          {message.agentRun && (
            <SavedAgentSummary
              run={message.agentRun}
              liveChanges={agentLiveChanges}
              canReview={!!onReviewAgent}
              canInspectDiagnostics={!!onOpenDiagnostics}
              onReview={onReviewAgent}
              onOpenFile={onOpenAgentFile}
              onUndoTask={onUndoAgentTask}
              onOpenDiagnostics={onOpenDiagnostics}
              onRetry={onRetryAgent}
              onContinueRemaining={onContinueRemaining}
              onAdjustLimits={context}
              onChooseModel={onChooseModel}
              onContinueInChat={onContinueInChat}
            />
          )}
          {message.edit ? (
            <div className="edit-receipt">
              {message.content && <p>{message.content}</p>}
              <div>
                <Check aria-label="Saved" />
                <bdi>{message.edit.path}</bdi>
                <span aria-label={message.edit.added + " lines added"}>+{message.edit.added}</span>
                <span aria-label={message.edit.removed + " lines removed"}>
                  −{message.edit.removed}
                </span>
                {viewEdit && (
                  <Button size="sm" variant="ghost" onClick={viewEdit}>
                    View diff
                  </Button>
                )}
              </div>
            </div>
          ) : (
            message.content && <RichMarkdown content={message.content} streaming={pending} sources={message.citations || message.agentRun?.citations} />
          )}
          {(() => {
            const unifiedCitations: AgentCitation[] | undefined =
              message.citations?.length
                ? message.citations
                : message.agentRun?.citations?.length
                  ? message.agentRun.citations
                  : undefined
            return unifiedCitations ? <CitationsList citations={unifiedCitations} /> : null
          })()}
          {message.error === "Stopped" ? (
            <Notice
              status
              title="Reply stopped"
              action={
                retry && (
                  <Button variant="outline" size="sm" onClick={retry}>
                    Try again
                  </Button>
                )
              }
            />
          ) : (
            message.error && (
              <Issue
                message={message.error}
                context="chat"
                retry={retry}
                action={
                  context &&
                  /context length|context window|chat too long|thinking ended/i.test(
                    message.error,
                  ) ? (
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" onClick={context}>
                        Manage context
                      </Button>
                      <Button size="sm" variant="ghost" onClick={retry}>
                        Try again
                      </Button>
                    </div>
                  ) : undefined
                }
              />
            )
          )}
        </div>
      )}
      {!pending && (message.content || !message.error) && (
        <div className="actions">
          {message.content && (
            <IconButton size="icon-sm" label={copied ? "Copied" : "Copy"} onClick={copy}>
              {copied ? <Check /> : <Copy />}
            </IconButton>
          )}
          {retry && !message.error && (
            <IconButton size="icon-sm" label="Regenerate" onClick={retry}>
              <RefreshCw />
            </IconButton>
          )}
          {failed && <span role="alert">Select the text and copy it manually.</span>}
        </div>
      )}
    </article>
  )
})

export default function Conversation({
  messages,
  busy,
  generating = busy,
  receipts,
  openEdit,
  inspect,
  agent,
  activity,
  retry,
  retryAgent,
  chooseModel,
  continueInChat,
  context,
}: {
  messages: Message[]
  busy: boolean
  generating?: boolean
  receipts: { receipt: string }[]
  openEdit: (receipt: string) => void
  inspect?: (path: string) => void
  agent?: WorkspaceAgent
  activity: string
  retry: () => void
  retryAgent?: (goal: string) => void
  chooseModel?: () => void
  continueInChat?: () => void
  context?: () => void
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const [away, setAway] = useState(false)
  function bottom() {
    const el = scroll.current!
    el.scrollTop = el.scrollHeight
    following.current = true
    setAway(false)
  }
  // File selection and the on-screen keyboard can resize the viewport without
  // changing the transcript. Follow only while the user is already at the end.
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      if (following.current && scroll.current) bottom()
    })
    observer.observe(scroll.current!)
    return () => observer.disconnect()
  }, [])
  const liveAgentVisible = !!agent?.task && (agent.active || agent.paused)
  // Never force-scroll users away from content they scrolled up to read!
  // Only follow when following.current is already true, or immediately on a new user message.
  useLayoutEffect(() => {
    if (
      following.current ||
      messages.at(-1)?.role === "user" ||
      (generating && !messages.at(-1)?.content && !messages.at(-1)?.reasoning)
    )
      bottom()
  }, [messages, generating, liveAgentVisible, agent?.task?.events.length, agent?.task?.state])
  const hasSessionChanges = (agent?.task?.allChanges?.length ?? agent?.task?.changes?.length ?? 0) > 0
  return (
    <InspectFile.Provider value={inspect}>
      <div
        className="conversation"
        ref={scroll}
        onScroll={({ currentTarget: el }) => {
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 68
          setAway(!following.current)
        }}
      >
        <div className="column" role="log" aria-label="Conversation" aria-busy={busy}>
          {messages.map((m, i) => {
            if (liveAgentVisible && agent?.task?.id && m.agentRun?.taskId === agent.task.id) {
              return null
            }
            const isLast = i === messages.length - 1
            const runTaskId = m.agentRun?.taskId || null
            const isSameSessionTask =
              !!m.agentRun && !!agent?.task?.id && agent.task.id === runTaskId
            const liveChangesForRun =
              m.agentRun && agent ? agent.getRecordedChangesForTask(runTaskId) : []
            const hasRunChanges =
              !!m.agentRun &&
              !!agent &&
              (agent.hasChangesForTask(runTaskId) || hasSessionChanges || liveChangesForRun.length > 0)
            const hasActiveRunChanges =
              !!m.agentRun &&
              (liveChangesForRun.length > 0
                ? liveChangesForRun.some((c) => c.status !== "reverted")
                : (agent?.task?.allChanges ?? agent?.task?.changes ?? []).some(
                    (c) =>
                      c.status !== "reverted" &&
                      (!runTaskId || !c.taskId || c.taskId === runTaskId),
                  ))
            return (
              <Bubble
                key={i}
                message={m}
                agentLiveChanges={hasRunChanges ? liveChangesForRun : undefined}
                viewEdit={
                  !busy && m.edit && receipts.some((item) => item.receipt === m.edit?.receipt)
                    ? () => openEdit(m.edit!.receipt)
                    : undefined
                }
                onReviewAgent={
                  !busy && m.agentRun && hasRunChanges && agent
                    ? () => agent.openChangeForPath(null, runTaskId)
                    : undefined
                }
                onOpenAgentFile={
                  !busy && m.agentRun && hasRunChanges && agent
                    ? (path) => agent.openChangeForPath(path, runTaskId)
                    : undefined
                }
                onUndoAgentTask={
                  !busy && m.agentRun && hasActiveRunChanges && agent
                    ? (taskId) => void agent.undo({ taskId }).catch(() => {})
                    : undefined
                }
                onOpenDiagnostics={
                  isSameSessionTask && agent ? () => agent.setDiagnosticsOpen(true) : undefined
                }
                onRetryAgent={
                  !busy && isLast && m.agentRun?.goal && retryAgent
                    ? () => retryAgent(m.agentRun!.goal!)
                    : undefined
                }
                onContinueRemaining={
                  !busy && isLast && m.agentRun?.goal && retryAgent
                    ? (verifiedPaths) => {
                        const list = verifiedPaths.join(", ")
                        retryAgent(
                          `Continue the remaining unfinished work for: ${m.agentRun!.goal!}. Already saved and verified on disk (do not recreate or redo unless needed): ${list}.`,
                        )
                      }
                    : undefined
                }
                onChooseModel={!busy && isLast ? chooseModel : undefined}
                onContinueInChat={!busy && isLast ? continueInChat : undefined}
                pending={generating && isLast}
                activity={generating && isLast ? activity : undefined}
                retry={!busy && !m.workspaceAction && !m.agentRun && isLast ? retry : undefined}
                context={!busy && isLast ? context : undefined}
              />
            )
          })}
          {liveAgentVisible && agent?.task && (
            <article data-slot="bubble" className="assistant">
              <div className="author">
                <img src={logo} alt="Mistl" />
                <span className="truncate">{agent.task.model || "Agent"}</span>
              </div>
              <div className="markdown">
                <LiveAgentRun
                  task={agent.task}
                  liveReasoning={agent.liveReasoning}
                  liveAnswer={agent.liveAnswer}
                  liveTerminal={agent.liveTerminal}
                  onDecide={(proposalId, decision, query) => agent.decide(proposalId, decision, query)}
                  onResume={(opts) => void agent.resume(opts)}
                  onStop={() => void agent.stop()}
                  onOpenReview={() => agent.openChangeForPath(null)}
                  onOpenFile={(path) => agent.openChangeForPath(path)}
                  onOpenDiagnostics={() => agent.setDiagnosticsOpen(true)}
                />
              </div>
            </article>
          )}
        </div>
      </div>
      {away && (
        <div className="jump">
          <IconButton label="Jump to latest" onClick={bottom}>
            <ArrowDown />
          </IconButton>
        </div>
      )}
    </InspectFile.Provider>
  )
}
