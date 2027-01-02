import { Notice } from "./Feedback"
import { useEffect, useRef, useState, type RefObject } from "react"
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileText,
  Globe,
  Plus,
  FolderSearch,
  Mic,
  Paperclip,
  SlidersHorizontal,
  Square,
  X,
} from "lucide-react"
import { styles, type Settings, type Attachment } from "@/lib/chat"
import { Button } from "./ui/button"
import { Textarea } from "./ui/textarea"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu"
import { IconButton, Panel } from "./Controls"

type Speech = {
  start: () => void
  abort: () => void
  lang: string
  onresult: (event: { results: { transcript: string }[][] }) => void
  onend: () => void
  onerror: (e: { error: string }) => void
}
const SpeechAPI = (window as Window & { webkitSpeechRecognition?: new () => Speech })
  .webkitSpeechRecognition
const choices = Object.keys(styles) as Settings["style"][]
type Props = {
  permissions?: React.ReactNode
  selectedFile?: boolean
  tools?: {
    webMode: "off" | "ask" | "allow"
    change: (mode: "off" | "ask" | "allow") => void
    force: string
    choose: (mode: string) => void
  }
  placeholder?: string
  contextControl: React.ReactNode
  text: string
  update: (next: string) => void
  input: RefObject<HTMLTextAreaElement | null>
  file?: Attachment
  attach: (file?: Attachment) => void
  settings: Settings
  style: (style: Settings["style"]) => void
  tune: () => void
  busy: boolean
  send: () => void
  stop: () => void
}

export function Composer({
  permissions,
  selectedFile,
  tools,
  placeholder,
  contextControl,
  text,
  update,
  input,
  file,
  attach,
  settings,
  style,
  tune,
  busy,
  send,
  stop,
}: Props) {
  const upload = useRef<HTMLInputElement>(null)
  const [error, setError] = useState("")
  const [voice, setVoice] = useState(false)
  const [mic, setMic] = useState<Speech | null>(null)
  useEffect(
    () => () => {
      if (mic) {
        mic.onresult = mic.onerror = mic.onend = () => {}
        mic.abort()
      }
    },
    [mic],
  )
  async function read(f?: File) {
    if (!f) return
    if (selectedFile) return setError("Remove the workspace file before attaching another.")
    try {
      if (f.size > 128 * 1024) return setError("Choose a file up to 128 KB.")
      if (!f.size) return setError("That file is empty.")
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(await f.arrayBuffer())
      if (!contents.trim()) return setError("That file is empty.")
      if (contents.includes("\0")) throw Error()
      attach({ name: f.name, text: contents })
      setError("")
      input.current?.focus()
    } catch {
      setError("Choose a plain text or code file.")
    }
  }

  function dictate() {
    if (!SpeechAPI) return
    setVoice(false)
    setError("")
    const speech = new SpeechAPI()
    speech.lang = navigator.language
    speech.onend = () => setMic(null)
    speech.onerror = (e) => {
      if (e.error === "aborted") return
      setError(
        e.error === "not-allowed"
          ? "Allow microphone access in your browser."
          : e.error === "no-speech"
            ? "No speech detected. Try speaking again."
            : e.error === "network"
              ? "Voice typing lost connection. Try typing instead."
              : "Check your microphone and try again.",
      )
    }
    speech.onresult = (e) => {
      update([input.current?.value, e.results[0][0].transcript].filter(Boolean).join(" "))
      input.current?.focus()
    }
    setMic(speech)
    try {
      speech.start()
    } catch {
      setMic(null)
      setError("Voice typing couldn’t start. Check microphone access.")
    }
  }
  function submit() {
    if (busy || !text.trim()) return
    mic?.abort()
    setError("")
    send()
  }
  return (
    <div
      className="composer"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        void read(e.dataTransfer.files[0])
      }}
    >
      {tools?.force && !file && !selectedFile && (
        <Button
          size="sm"
          variant="ghost"
          className="turn-choice"
          onClick={() => tools.choose("")}
          aria-label="Remove tool choice"
        >
          {tools.force === "web" ? (
            <>
              <Globe /> Web search
            </>
          ) : tools.force === "workspace" ? (
            <>
              <FolderSearch /> Workspace
            </>
          ) : (
            "Answer without tools"
          )}
          <X />
        </Button>
      )}
      {file && (
        <div className="file">
          <FileText />
          <span className="truncate">{file.name}</span>
          <IconButton size="icon-sm" label="Remove file" onClick={() => attach()}>
            <X />
          </IconButton>
        </div>
      )}
      {error && (
        <Notice
          title={error}
          action={
            <IconButton label="Dismiss" onClick={() => setError("")}>
              <X />
            </IconButton>
          }
        />
      )}
      <Textarea
        ref={input}
        readOnly={busy && selectedFile}
        aria-label="Message"
        rows={1}
        value={text}
        onChange={(e) => update(e.target.value)}
        placeholder={placeholder || "Ask anything"}
        onKeyDown={(e) => {
          if (
            e.key === "Enter" &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            (settings.enter || e.ctrlKey || e.metaKey)
          ) {
            e.preventDefault()
            submit()
          }
        }}
      />
      <div className="toolbar">
        <input
          hidden
          ref={upload}
          type="file"
          accept="text/*,.md,.csv,.ts,.js,.json,.py,.yml,.rs,.go,.tsx,.jsx,.sql"
          onChange={(e) => {
            void read(e.target.files?.[0])
            e.target.value = ""
          }}
        />
        {tools && !selectedFile ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton label="Attachments and tools" disabled={busy}>
                <Plus />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="top" sideOffset={8} className="turn-tools">
              <DropdownMenuItem onSelect={() => upload.current?.click()}>
                <Paperclip /> Attach text or code
              </DropdownMenuItem>
              {permissions && !file && (
                <DropdownMenuItem onSelect={() => tools.choose("workspace")}>
                  <FolderSearch /> Use workspace
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                disabled={!!file || tools.webMode === "off"}
                onSelect={() => tools.choose("web")}
              >
                <Globe /> Search the web
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <div className="turn-label">
                Web access{permissions ? " in workspace" : " in this chat"}
              </div>
              {(["off", "ask", "allow"] as const).map((mode) => (
                <DropdownMenuItem key={mode} onSelect={() => tools.change(mode)}>
                  {{ off: "Off", ask: "Ask first", allow: "Allow automatically" }[mode]}
                  {mode === tools.webMode && <Check className="ml-auto" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <IconButton
            label="Attach text or code"
            disabled={selectedFile}
            onClick={() => upload.current?.click()}
          >
            <Paperclip />
          </IconButton>
        )}
        <span className="rule" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="style-button">
              <SlidersHorizontal />
              <span>{settings.style}</span>
              <ChevronDown className="caret size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={8}>
            {choices.map((choice, i) => (
              <DropdownMenuItem key={choice} onSelect={() => style(choice)}>
                <span className="meter" data-level={i}>
                  <i />
                  <i />
                  <i />
                </span>
                {choice}
                {choice === settings.style && <Check className="ml-auto" />}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={tune}>
              <SlidersHorizontal />
              Settings
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {permissions}
        {!permissions && tools && !selectedFile && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="web-mode-button"
                aria-label="Web access"
                title={`Web access: ${{ off: "Off", ask: "Ask first", allow: "Allow" }[tools.webMode]}`}
              >
                <Globe />
                <span>
                  {{ off: "Web off", ask: "Web: Ask", allow: "Web: Allow" }[tools.webMode]}
                </span>
                <ChevronDown className="caret size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="top" sideOffset={8} className="turn-tools">
              {(["off", "ask", "allow"] as const).map((mode) => (
                <DropdownMenuItem key={mode} onSelect={() => tools.change(mode)}>
                  <span>
                    {{ off: "Off", ask: "Ask first", allow: "Allow automatically" }[mode]}
                  </span>
                  {mode === tools.webMode && <Check className="ml-auto" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <div className="grow" />
        {contextControl}
        {SpeechAPI && (
          <IconButton
            className={mic ? "recording" : ""}
            label={mic ? "Stop listening" : "Dictate"}
            onClick={() => (mic ? mic.abort() : setVoice(true))}
          >
            <Mic />
          </IconButton>
        )}
        <IconButton
          label={busy ? "Stop generating" : "Send message"}
          className="send"
          disabled={!busy && !text.trim()}
          onClick={busy ? stop : submit}
        >
          {busy ? (
            <Square fill="currentColor" className="size-3.5" />
          ) : (
            <ArrowUp strokeWidth={2.1} className="size-5" />
          )}
        </IconButton>
      </div>
      {voice && (
        <Panel title="Voice typing" close={() => setVoice(false)}>
          <p className="hint">
            Your browser may send audio to its speech service. Review the text before sending.
          </p>
          <Button onClick={dictate}>
            <Mic />
            Start listening
          </Button>
        </Panel>
      )}
    </div>
  )
}
