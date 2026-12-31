import { useEffect, useRef, useState } from "react"
import {
  Check,
  CornerDownLeft,
  Ellipsis,
  MessageCircle,
  PenLine,
  Pin,
  PinOff,
  Search,
  Trash2,
  X,
} from "lucide-react"
import type { Thread } from "@/lib/chat"
import { restoreReply } from "@/lib/reasoning.mjs"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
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
  select: (t: Thread) => void
  change: (id: string, patch: Partial<Thread>) => void
  remove: (id: string) => void
}

function HistoryRow({ thread: t, library }: { thread: Thread; library: Library }) {
  const [action, setAction] = useState<"rename" | "delete" | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const { current, select, remove, change } = library
  useEffect(() => {
    if (action === "rename") input.current?.select()
  }, [action])
  if (action === "rename")
    return (
      <form
        className="history-row editing"
        onSubmit={(e) => {
          e.preventDefault()
          const value = input.current!.value.trim()
          if (value) change(t.id, { title: value })
          setAction(null)
        }}
      >
        <Input
          aria-label="Chat title"
          maxLength={100}
          defaultValue={title(t)}
          ref={input}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation()
              setAction(null)
            }
          }}
        />
        <Button variant="ghost" size="icon-sm" aria-label="Save title">
          <Check />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Cancel"
          onClick={() => setAction(null)}
        >
          <X />
        </Button>
      </form>
    )
  if (action === "delete")
    return (
      <div className="history-row editing">
        <span className="truncate grow">{title(t)}</span>
        <Button variant="destructive" size="sm" onClick={() => remove(t.id)}>
          Delete
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="Cancel" onClick={() => setAction(null)}>
          <X />
        </Button>
      </div>
    )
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
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={"Options for " + title(t)}
            className="history-more"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          onCloseAutoFocus={(e) => {
            if (input.current) {
              e.preventDefault()
              input.current.select()
            }
          }}
        >
          <DropdownMenuItem onSelect={() => change(t.id, { pinned: !t.pinned })}>
            {t.pinned ? <PinOff /> : <Pin />}
            {t.pinned ? "Unpin" : "Pin chat"}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setAction("rename")}>
            <PenLine />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem className="danger" onSelect={() => setAction("delete")}>
            <Trash2 />
            Delete chat
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

export function HistoryList({ library }: { library: Library }) {
  const groups = ["Pinned", "Today", "Yesterday", "Last 7 days", "Earlier"]
  return (
    <div className="history-list" aria-label="Chat history">
      {!library.threads.length && (
        <>
          <h3>Recent chats</h3>
          <p>No chats yet</p>
        </>
      )}
      {groups.map((group) => {
        const rows = library.threads.filter((t) => (t.pinned ? "Pinned" : dayLabel(t.updated)) === group)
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
  select,
  close,
}: {
  threads: Thread[]
  select: Library["select"]
  close: () => void
}) {
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const word = query.trim().toLowerCase()
  const matches = threads.flatMap((t) => {
    let text = ""
    for (const message of t.messages) {
      const value = restoreReply(message).content
      if (value.toLowerCase().includes(word)) {
        text = value
        break
      }
    }
    if (!text && !title(t).toLowerCase().includes(word)) return []
    const start = Math.max(0, text.toLowerCase().indexOf(word) - 24)
    return [
      {
        t,
        detail:
          word && text && text !== title(t) ? (start ? "…" : "") + text.slice(start, start + 120) : "",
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
                const next = (active + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length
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
                  {new Date(t.updated).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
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
