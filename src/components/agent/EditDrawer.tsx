import { useEffect, useMemo, useRef, useState } from "react"
import { Dialog as Sheet } from "radix-ui"
import { ChevronDown, Undo2, X } from "lucide-react"
import { FileIcon } from "./fileTypes"
import { projectApi, projectError, type EditPreview, type Projects } from "@/lib/projects"
import { describeEdit } from "@/lib/edit-diff.mjs"
import { DialogTitle } from "../ui/dialog"
import { Button } from "../ui/button"
import { Activity } from "../Feedback"
import { IconButton } from "../Controls"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
} from "../ui/dropdown-menu"
import { Reasoning } from "../Reasoning"
import { visible } from "./Explorer"
import { CodeDiff } from "./CodeDiff"
import "./edit-drawer.css"

type Props = {
  p: Projects
  review?: EditPreview & { reasoning?: string }
  saving: boolean
  error: string
  onApply: (added: number, removed: number) => void
  close: () => void
}

export default function EditDrawer({ p, review, saving, error, onApply, close }: Props) {
  const [selected, select] = useState(p.activeEdit)
  const [problem, warn] = useState("")
  const [restored, restore] = useState("")
  const [undoing, setUndoing] = useState(false)
  const pending = useRef(false)
  const title = useRef<HTMLHeadingElement>(null)
  const [opener] = useState(() => document.activeElement)
  const [split, setSplit] = useState(false)
  const [screen] = useState(() => matchMedia("(min-width: 840px)"))
  const [wide, setWide] = useState(screen.matches)
  useEffect(() => {
    const resize = () => setWide(screen.matches)
    screen.addEventListener("change", resize)
    return () => screen.removeEventListener("change", resize)
  }, [screen])
  const change = p.changes.find((c) => c.receipt === selected) ?? p.changes[0]
  const file = review ?? change
  const diff = useMemo(() => file && describeEdit(file.original, file.updated), [file])
  const busy = saving || undoing
  const message = error || problem
  const paired = wide && split

  async function undo() {
    if (pending.current || !change || review) return
    pending.current = true
    setUndoing(true)
    warn("")
    restore("")
    try {
      await projectApi("undo", { session: p.session, undo: change.undo })
      p.setChanges((old) => old.filter((c) => c.undo !== change.undo))
      if (change.path === p.file?.path) p.selectFile(undefined)
      restore(visible(change.path) + " restored.")
    } catch (e) {
      if (
        e instanceof Error &&
        ["EXPIRED", "WORKSPACE_REVOKED", "WORKSPACE_CHANGED"].includes(e.message)
      ) {
        p.releaseAccess()
        p.notify(projectError(e))
        close()
      } else {
        if (e instanceof Error && e.message !== "FILE_BUSY")
          p.setChanges((old) => old.filter((c) => c.undo !== change.undo))
        warn(visible(change.path) + " — " + projectError(e))
      }
    } finally {
      pending.current = false
      setUndoing(false)
      title.current?.focus()
    }
  }

  return (
    <Sheet.Root
      open
      onOpenChange={(v) => {
        if (!v && !busy && !pending.current) close()
      }}
    >
      <Sheet.Portal>
        <Sheet.Overlay data-slot="dialog-overlay" className="fixed inset-0 z-50" />
        <Sheet.Content
          className={"edit-sheet" + (review ? " file-review" : "")}
          data-split={paired}
          aria-describedby={undefined}
          aria-busy={busy}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            title.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (document.activeElement !== document.body) return
            if (
              opener instanceof HTMLElement &&
              opener !== document.body &&
              opener.isConnected &&
              !opener.matches(":disabled")
            )
              opener.focus({ preventScroll: true })
            else
              document
                .querySelector<HTMLElement>('textarea[aria-label="Message"]')
                ?.focus({ preventScroll: true })
          }}
        >
          <header>
            <DialogTitle tabIndex={-1} ref={title}>
              {review ? "Review edit" : "Recent edits"}
            </DialogTitle>
            <IconButton label="Close" disabled={busy} onClick={close}>
              <X />
            </IconButton>
          </header>
          {file && diff && (
            <>
              <div className="edit-meta">
                {!review && p.changes.length > 1 ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" disabled={busy} className="edit-path">
                        <FileIcon name={file.path} />
                        <bdi>{visible(file.path)}</bdi>
                        <ChevronDown className="caret" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="project-menu edit-files" align="start">
                      {p.changes.map((item) => (
                        <DropdownMenuItem
                          key={item.receipt}
                          aria-current={change === item ? "true" : undefined}
                          data-selected={change === item ? "true" : undefined}
                          onSelect={() => {
                            select(item.receipt)
                            restore("")
                            warn("")
                          }}
                        >
                          <FileIcon name={item.path} />
                          <bdi>{visible(item.path)}</bdi>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : (
                  <div className="edit-path">
                    <FileIcon name={file.path} />
                    <bdi>{visible(file.path)}</bdi>
                  </div>
                )}
                {file.summary && <p>{file.summary}</p>}
                {review?.reasoning?.trim() && <Reasoning text={review.reasoning} />}
              </div>
              <CodeDiff key={file.path} file={file} diff={diff} split={paired} onSplit={setSplit} />
            </>
          )}
          <footer>
            {message && <p role="alert">{message}</p>}
            {restored && <p role="status">{restored}</p>}
            {!review && file && (
              <p className="edit-expiry">
                Latest edit per file, up to five files. Undo ends on reload, disconnect or after 30
                minutes of inactivity.
              </p>
            )}
            <div className="edit-actions">
              {review ? (
                <>
                  <Button variant="outline" disabled={busy} onClick={close}>
                    {error ? "Back to chat" : "Decline"}
                  </Button>
                  {!error && diff && (
                    <Button disabled={busy} onClick={() => onApply(diff.added, diff.removed)}>
                      {saving ? <Activity label="Applying" /> : "Apply edit"}
                    </Button>
                  )}
                </>
              ) : (
                <>
                  {change && (
                    <Button variant="outline" disabled={busy} onClick={undo}>
                      <Undo2 />
                      {undoing ? "Restoring…" : "Undo"}
                    </Button>
                  )}
                  <Button variant={change ? "ghost" : "outline"} disabled={busy} onClick={close}>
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
