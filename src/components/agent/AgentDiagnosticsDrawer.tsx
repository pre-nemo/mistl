import { useRef } from "react"
import { Dialog as Sheet } from "radix-ui"
import { X } from "lucide-react"
import type { AgentTaskSnapshot } from "@/lib/workspace-agent"
import { DialogTitle } from "../ui/dialog"
import { Button } from "../ui/button"
import { IconButton } from "../Controls"
import { useRestoreFocus } from "./Explorer"
import "./edit-drawer.css"
import "./agent-run.css"

function fmtMs(ms?: number | null) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—"
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

function fmtNum(n?: number | null) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—"
  return n.toLocaleString()
}

export default function AgentDiagnosticsDrawer({
  task,
  close,
}: {
  task: AgentTaskSnapshot
  close: () => void
}) {
  const titleRef = useRef<HTMLHeadingElement>(null)
  const restoreFocus = useRestoreFocus()
  const budget = task.budget
  const ledger = task.ledger || []
  const diagnostics = task.diagnostics || []
  const durationMs =
    task.startedAt && task.finishedAt
      ? task.finishedAt - task.startedAt
      : task.startedAt
        ? Date.now() - task.startedAt
        : null

  return (
    <Sheet.Root open onOpenChange={(v) => !v && close()}>
      <Sheet.Portal>
        <Sheet.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50" />
        <Sheet.Content
          onCloseAutoFocus={restoreFocus}
          className="edit-sheet agent-diag-sheet"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            titleRef.current?.focus()
          }}
        >
          <header>
            <DialogTitle tabIndex={-1} ref={titleRef}>
              Technical details
            </DialogTitle>
            <IconButton label="Close" onClick={close}>
              <X />
            </IconButton>
          </header>

          <div className="agent-diag-body">
            <section className="agent-diag-section">
              <h3>Execution summary</h3>
              <dl className="agent-diag-grid">
                <div>
                  <dt>Model</dt>
                  <dd>{task.model || "—"}</dd>
                </div>
                <div>
                  <dt>Adapter</dt>
                  <dd>{task.adapterMode || "protocol"}</dd>
                </div>
                <div>
                  <dt>Outcome</dt>
                  <dd>{task.outcome || task.state}</dd>
                </div>
                <div>
                  <dt>Duration</dt>
                  <dd>{fmtMs(durationMs)}</dd>
                </div>
                {task.sampling && (
                  <div>
                    <dt>Agent sampling</dt>
                    <dd>
                      temp {task.sampling.temperature}
                      {task.sampling.topP != null ? `, top-p ${task.sampling.topP}` : ""}
                      {task.sampling.topK != null ? `, top-k ${task.sampling.topK}` : ""}
                    </dd>
                  </div>
                )}
                {task.failureCategory && (
                  <div>
                    <dt>Failure category</dt>
                    <dd>{task.failureCategory}</dd>
                  </div>
                )}
              </dl>
            </section>

            {budget && (
              <section className="agent-diag-section">
                <h3>Token accounting</h3>
                <dl className="agent-diag-grid">
                  <div>
                    <dt>Cumulative task total</dt>
                    <dd>
                      {budget.cumulative.exact ? "" : "≈"}
                      {fmtNum(budget.cumulative.totalTokens)} ({budget.cumulative.requests} req)
                    </dd>
                  </div>
                  <div>
                    <dt>Prompt / completion</dt>
                    <dd>
                      {fmtNum(budget.cumulative.promptTokens)} /{" "}
                      {fmtNum(budget.cumulative.completionTokens)}
                    </dd>
                  </div>
                  <div>
                    <dt>Peak context occupancy</dt>
                    <dd>
                      {fmtNum(budget.peakOccupancy ?? budget.currentOccupancy)} of{" "}
                      {fmtNum(budget.contextLimit)}
                    </dd>
                  </div>
                  <div>
                    <dt>Reply limit</dt>
                    <dd>{fmtNum(budget.replyLimit)}</dd>
                  </div>
                  {(budget.cumulative.cachedTokens ?? 0) > 0 && (
                    <div>
                      <dt>Cached prompt tokens</dt>
                      <dd>{fmtNum(budget.cumulative.cachedTokens)}</dd>
                    </div>
                  )}
                  {(budget.cumulative.retryOverheadTokens ?? 0) > 0 && (
                    <div>
                      <dt>Retry overhead</dt>
                      <dd>{fmtNum(budget.cumulative.retryOverheadTokens)}</dd>
                    </div>
                  )}
                </dl>

                {budget.requests && budget.requests.length > 0 && (
                  <div className="agent-diag-table-wrap">
                    <table className="agent-diag-table">
                      <thead>
                        <tr>
                          <th>Turn</th>
                          <th>Input</th>
                          <th>Output</th>
                          <th>Finish</th>
                          <th>TTFT</th>
                          <th>Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {budget.requests.map((r) => (
                          <tr key={r.turn}>
                            <td>
                              {r.turn}
                              {r.isRetry ? " (retry)" : ""}
                            </td>
                            <td>
                              {r.exact ? "" : "≈"}
                              {fmtNum(r.promptTokens)}
                            </td>
                            <td>{fmtNum(r.completionTokens)}</td>
                            <td>{r.finishReason || "—"}</td>
                            <td>{fmtMs(r.ttftMs)}</td>
                            <td>{fmtMs(r.durationMs)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            )}

            {ledger.length > 0 && (
              <section className="agent-diag-section">
                <h3>Execution ledger</h3>
                <div className="agent-diag-list">
                  {ledger.map((op) => (
                    <div key={op.opId} className="agent-diag-row">
                      <div className="agent-diag-row-head">
                        <strong>{op.action}</strong>
                        {op.filePath && <span className="agent-diag-path">{op.filePath}</span>}
                        <span className="agent-diag-meta">
                          <span>
                            {op.execState}
                            {op.verifyState !== "not_applicable" ? ` / ${op.verifyState}` : ""}
                          </span>
                          <span>{fmtMs(op.durationMs)}</span>
                        </span>
                      </div>
                      {(op.resultSummary || op.failureReason) && (
                        <p className="agent-diag-note">{op.failureReason || op.resultSummary}</p>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {diagnostics.length > 0 && (
              <section className="agent-diag-section">
                <h3>Validation & recovery log (sanitized)</h3>
                <div className="agent-diag-list">
                  {diagnostics.map((d) => (
                    <div key={d.seq} className="agent-diag-row">
                      <div className="agent-diag-row-head">
                        <strong>{d.category}</strong>
                        {d.finishReason && (
                          <span className="agent-diag-meta">finish: {d.finishReason}</span>
                        )}
                      </div>
                      {d.reason && <p className="agent-diag-note">{d.reason}</p>}
                      {d.payload && <pre className="agent-diag-code">{d.payload}</pre>}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          <footer>
            <p className="agent-diag-footnote">
              Captured ephemerally in memory for this session. Secrets and private headers are redacted.
            </p>
            <div className="edit-actions">
              <Button variant="ghost" onClick={close}>
                Done
              </Button>
            </div>
          </footer>
        </Sheet.Content>
      </Sheet.Portal>
    </Sheet.Root>
  )
}
