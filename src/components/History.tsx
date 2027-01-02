import { useRef, useState } from "react"
import {
  AlertCircle,
  Check,
  CornerDownLeft,
  Ellipsis,
  Loader2,
  MessageCircle,
  PenLine,
  Pin,
  PinOff,
  Search,
  ShieldAlert,
  Trash2,
} from "lucide-react"
import { Dialog as Modal } from "radix-ui"
import type { Thread } from "@/lib/chat"
import type { ConversationRunIndicator } from "@/lib/background-runs"
import { restoreReply } from "@/lib/reasoning.mjs"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
import { Textarea } from "./ui/textarea"
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
} from "./ui/dropdown-menu"

const title = (t: Thread) => t.title || t.messages[0].content.replace(/\s+/g, " ").slice(0, 100)
function dayLabel(time: number) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  if (time >= +today) return "Today"
  today.setDate(today.getDate() - 1)
  if (time >= +today) return "Yesterday"
  today.setDate(today.getDate() - 6)
  return time >= +today ? "Last 7 days" : "Earlier"
}

export type Library = {
  threads: Thread[]
  current: string
  indicators?: Map<string, ConversationRunIndicator>
  select: (t: Thread) => void
  change: (id: string, patch: Partial<Thread>) => void
  remove: (id: string) => void
}

export function RunStatusGlyph({ indicator }: { indicator?: ConversationRunIndicator }) {
  if (!indicator) return null
  return (
    <span
      className="row-run-status"
      data-kind={indicator.kind}
      title={indicator.label}
      aria-label={indicator.label}
    >
      {indicator.kind === "running" || indicator.kind === "queued" ? (
        <Loader2 aria-hidden />
      ) : indicator.kind === "awaiting_approval" || indicator.kind === "paused" ? (
        <ShieldAlert aria-hidden />
      ) : indicator.kind === "completed" ? (
        <Check aria-hidden />
      ) : (
        <AlertCircle aria-hidden />
      )}
    </span>
  )
}

type ChatAction = "rename" | "delete"

function ChatDialog({
  action,
  initialTitle,
  onConfirm,
  close,
  restore,
}: {
  action: ChatAction
  initialTitle: string
  onConfirm: (value: string) => void
  close: () => void
  restore: () => void
}) {
  const rename = action === "rename"
  const [value, setValue] = useState(initialTitle)
  const input = useRef<HTMLTextAreaElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const valid = !!value.trim() && value.trim() !== initialTitle

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        className="chat-action-dialog"
        {...(rename ? { "aria-describedby": undefined } : {})}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          if (rename) {
            input.current?.focus()
            input.current?.select()
          } else cancel.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          restore()
        }}
      >
        <DialogTitle>{rename ? "Rename chat" : "Delete chat?"}</DialogTitle>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (!rename || valid) onConfirm(value.trim())
          }}
        >
          {rename ? (
            <Textarea
              ref={input}
              rows={1}
              aria-label="Chat title"
              placeholder="Chat title"
              enterKeyHint="done"
              autoComplete="off"
              maxLength={100}
              value={value}
              onChange={(event) => setValue(event.target.value.replace(/[\r\n]+/g, " "))}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return
                event.preventDefault()
                event.currentTarget.form?.requestSubmit()
              }}
            />
          ) : (
            <Modal.Description>
              <strong>
                <bdi>{initialTitle}</bdi>
              </strong>
              This chat will be permanently deleted.
            </Modal.Description>
          )}
          <div className="chat-action-buttons">
            <Button ref={cancel} type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={rename ? "default" : "destructive"}
              disabled={rename && !valid}
            >
              {rename ? "Save" : "Delete"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function HistoryRow({ thread: t, library }: { thread: Thread; library: Library }) {
  const [action, setAction] = useState<ChatAction | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const { current, select, remove, change } = library
  function open(action: ChatAction) {
    returnTo.current = trigger.current
    setAction(action)
  }
  const indicator = current === t.id ? undefined : library.indicators?.get(t.id)
  return (
    <div className="history-row" data-active={current === t.id}>
      <Button
        size="sm"
        variant="ghost"
        className="history-link"
        aria-current={current === t.id ? "page" : undefined}
        title={title(t)}
        onClick={() => select(t)}
      >
        {t.pinned ? <Pin /> : <MessageCircle />}
        <span className="truncate">{title(t)}</span>
        <RunStatusGlyph indicator={indicator} />
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={"Options for " + title(t)}
            ref={trigger}
            className="history-more"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          onCloseAutoFocus={(e) => {
            if (action) e.preventDefault()
          }}
        >
          <DropdownMenuItem onSelect={() => change(t.id, { pinned: !t.pinned })}>
            {t.pinned ? <PinOff /> : <Pin />}
            {t.pinned ? "Unpin" : "Pin chat"}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => open("rename")}>
            <PenLine />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem className="danger" onSelect={() => open("delete")}>
            <Trash2 />
            Delete chat
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {action && (
        <ChatDialog
          action={action}
          initialTitle={title(t)}
          close={() => setAction(null)}
          restore={() => returnTo.current?.focus({ preventScroll: true })}
          onConfirm={(value) => {
            setAction(null)
            if (action === "rename") return change(t.id, { title: value })
            // Deleting unmounts the menu trigger. Keep focus in the same sidebar.
            const row = trigger.current?.closest(".history-row")
            returnTo.current =
              row?.nextElementSibling?.querySelector<HTMLElement>(".history-link") ??
              row?.previousElementSibling?.querySelector<HTMLElement>(".history-link") ??
              row?.closest(".sidebar-inner")?.querySelector<HTMLElement>(".new-chat") ??
              null
            remove(t.id)
          }}
        />
      )}
    </div>
  )
}

export function HistoryList({
  library,
  children,
}: {
  library: Library
  children?: React.ReactNode
}) {
  const groups = ["Pinned", "Today", "Yesterday", "Last 7 days", "Earlier"]
  return (
    <div className="history-list" aria-label="Chat history">
      {children}
      {!library.threads.length && (
        <>
          <h3>Recent chats</h3>
          <p>No chats yet</p>
        </>
      )}
      {groups.map((group) => {
        const rows = library.threads.filter(
          (t) => (t.pinned ? "Pinned" : dayLabel(t.updated)) === group,
        )
        return (
          rows.length > 0 && (
            <section key={group}>
              <h3>{group}</h3>
              {rows.map((thread) => (
                <HistoryRow key={thread.id} thread={thread} library={library} />
              ))}
            </section>
          )
        )
      })}
    </div>
  )
}

export function SearchChats({
  threads,
  projects = [],
  select,
  close,
}: {
  threads: Thread[]
  select: Library["select"]
  projects?: { id: string; name: string }[]
  close: () => void
}) {
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const word = query.trim().toLowerCase()
  const matches = threads.flatMap((t) => {
    const project = projects.find((p) => p.id === t.projectId)
    let text = ""
    for (const message of t.messages) {
      const value = restoreReply(message).content
      if (value.toLowerCase().includes(word)) {
        text = value
        break
      }
    }
    if (
      !text &&
      !title(t).toLowerCase().includes(word) &&
      !project?.name.toLowerCase().includes(word)
    )
      return []
    const start = Math.max(0, text.toLowerCase().indexOf(word) - 24)
    return [
      {
        t,
        detail:
          project?.name ||
          (word && text && text !== title(t)
            ? (start ? "…" : "") + text.slice(start, start + 120)
            : ""),
      },
    ]
  })
  const current = matches[active]
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <DialogContent className="search-panel" aria-describedby={undefined}>
        <DialogTitle className="sr-only">Search chats</DialogTitle>
        <div className="search-field">
          <Search />
          <Input
            role="combobox"
            autoFocus
            autoComplete="off"
            aria-label="Search"
            aria-autocomplete="list"
            aria-expanded
            aria-controls="results"
            aria-activedescendant={current ? "hit-" + active : undefined}
            placeholder="Search chats"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={(e) => {
              if (!matches.length || e.nativeEvent.isComposing) return
              if (e.key === "Enter" && current) select(current.t)
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault()
                const next =
                  (active + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length
                setActive(next)
                document.getElementById("hit-" + next)?.scrollIntoView({ block: "nearest" })
              }
            }}
          />
        </div>
        <div className="results" id="results" role="listbox" aria-label="Chats">
          <h3>{word ? "Results" : "Recent chats"}</h3>
          {matches.map(({ t, detail }, i) => (
            <Button
              key={t.id}
              id={"hit-" + i}
              role="option"
              aria-selected={i === active}
              tabIndex={-1}
              variant="ghost"
              onPointerMove={() => setActive(i)}
              onClick={() => select(t)}
            >
              {t.pinned ? <Pin /> : <MessageCircle />}
              <span className="min-w-0 grow text-left">
                <span className="block truncate">{title(t)}</span>
                {detail && <small className="block truncate">{detail}</small>}
              </span>
              {active === i ? (
                <CornerDownLeft />
              ) : (
                <small>
                  {new Date(t.updated).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                  })}
                </small>
              )}
            </Button>
          ))}
          {!matches.length && (
            <div className="empty-result" role="status">
              <div>
                <strong>{word ? "No matching chats" : "No chats yet"}</strong>
                {word ? "Try a shorter phrase." : "Your recent chats will appear here."}
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
