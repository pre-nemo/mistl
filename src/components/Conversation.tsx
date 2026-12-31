import { Issue, Notice } from "./Feedback"
import { Button } from "./ui/button"
import { memo, useId, useLayoutEffect, useState, useRef } from "react"
import Markdown from "react-markdown"
import gfm from "remark-gfm"
import { ArrowDown, Check, ChevronDown, Copy, FileText, RefreshCw } from "lucide-react"
import type { Message } from "@/lib/chat"
import { IconButton } from "./Controls"
import logo from "/mistl.svg?inline"

const markdownPlugins = [gfm]
const markdownComponents = {
  img: () => null,
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a
      target="_blank"
      rel="noopener noreferrer"
      href={/^https?:\/\//i.test(href || "") ? href : undefined}
    >
      {children}
    </a>
  ),
}
function ReplyStatus({ label }: { label: string }) {
  const [previous, setPrevious] = useState(label)
  return (
    <span className="reply-status" role="status" aria-atomic="true">
      {previous !== label && (
        <span aria-hidden="true" onAnimationEnd={() => setPrevious(label)}>
          {previous}
        </span>
      )}
      <span key={label}>{label}</span>
    </span>
  )
}

const Reasoning = memo(function Reasoning({ text, activity }: { text: string; activity?: string }) {
  const region = useId()
  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  useLayoutEffect(() => {
    if (open) panel.current?.closest(".reasoning")?.scrollIntoView({ block: "nearest" })
  }, [open])
  useLayoutEffect(() => {
    const el = panel.current
    if (el && activity && following.current) el.scrollTop = el.scrollHeight
  }, [open, text, activity])

  return (
    <div className="reasoning">
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls={open ? region : undefined}
        aria-label={open ? "Hide reasoning" : "Show reasoning"}
        onClick={() => {
          following.current = true
          setClosing(
            open &&
              !document.documentElement.hasAttribute("data-reduce") &&
              !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
          )
          setOpen(!open)
        }}
      >
        {activity ? <ReplyStatus label={activity} /> : "Reasoning"}
        <ChevronDown className="caret" aria-hidden />
      </Button>
      <div
        className="reasoning-reveal"
        data-open={open}
        inert={!open}
        onTransitionEnd={(event) => {
          if (event.propertyName === "grid-template-rows") {
            setClosing(false)
            if (open) event.currentTarget.parentElement?.scrollIntoView({ block: "nearest" })
          }
        }}
      >
        {(open || closing) && (
          <div className="reasoning-body">
            <div
              id={region}
              ref={panel}
              tabIndex={0}
              role="region"
              aria-label="Model reasoning"
              aria-live="off"
              onScroll={({ currentTarget: el }) => {
                following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
              }}
            >
              {text}
            </div>
          </div>
        )}
      </div>
    </div>
  )
})

const Bubble = memo(function Bubble({
  message,
  pending,
  activity,
  retry,
  context,
}: {
  message: Message
  pending: boolean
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
          <span className="truncate">{message.model}</span>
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
              activity={pending ? activity || (waiting ? "Waiting for a reply…" : "") : undefined}
            />
          ) : waiting ? (
            <ReplyStatus label="Waiting for a reply…" />
          ) : null}
          {message.content && (
            <Markdown remarkPlugins={markdownPlugins} components={markdownComponents}>
              {message.content}
            </Markdown>
          )}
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
  activity,
  retry,
  context,
}: {
  messages: Message[]
  busy: boolean
  activity: string
  retry: () => void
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
  useLayoutEffect(() => {
    if (
      following.current ||
      messages.at(-1)?.role === "user" ||
      (busy && !messages.at(-1)?.content && !messages.at(-1)?.reasoning)
    )
      bottom()
  }, [messages, busy])
  return (
    <>
      <div
        className="conversation"
        ref={scroll}
        onScroll={({ currentTarget: el }) => {
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 68
          setAway(!following.current)
        }}
      >
        <div className="column" role="log" aria-label="Conversation" aria-busy={busy}>
          {messages.map((m, i) => (
            <Bubble
              key={i}
              message={m}
              pending={busy && i === messages.length - 1}
              activity={busy && i === messages.length - 1 ? activity : undefined}
              retry={!busy && i === messages.length - 1 ? retry : undefined}
              context={!busy && i === messages.length - 1 ? context : undefined}
            />
          ))}
        </div>
      </div>
      {away && (
        <div className="jump">
          <IconButton label="Jump to latest" onClick={bottom}>
            <ArrowDown />
          </IconButton>
        </div>
      )}
    </>
  )
}
