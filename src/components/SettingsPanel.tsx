import { Notice } from "./Feedback"
import { Mistl } from "./Mistl"
import { useEffect, useState, type ReactNode } from "react"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Database,
  Download,
  Palette,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  UserRound,
} from "lucide-react"
import { Switch } from "radix-ui"
import {
  defaults,
  styles,
  notebookModel,
  type Connection,
  type Settings,
  type Thread,
} from "@/lib/chat"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
import { Textarea } from "./ui/textarea"
import { Slider } from "./ui/slider"

import mark from "/mistl.svg?inline"

export const sections = {
  General: UserRound,
  Appearance: Palette,
  Responses: SlidersHorizontal,
  Data: Database,
}
export type Section = keyof typeof sections
export function currentSection(): Section | null {
  const part = location.hash.split("/")[1]
  return location.hash.startsWith("#settings/") && Object.hasOwn(sections, part)
    ? (part as Section)
    : null
}

function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="pref-row">
      <div>
        {title}
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  )
}
function Toggle({
  label,
  value,
  set,
}: {
  label: string
  value: boolean
  set: (v: boolean) => void
}) {
  return (
    <Switch.Root data-slot="switch" aria-label={label} checked={value} onCheckedChange={set}>
      <Switch.Thumb />
    </Switch.Root>
  )
}

function Choice({
  options,
  value,
  change,
  label,
}: {
  label: string
  options: string[]
  value: string
  change: (v: string) => void
}) {
  return (
    <div role="group" aria-label={label} className="segments">
      {options.map((opt) => (
        <Button
          key={opt}
          size="sm"
          variant="ghost"
          aria-pressed={opt === value}
          onClick={() => change(opt)}
        >
          {opt}
        </Button>
      ))}
    </div>
  )
}

type Props = {
  contextLabel: string
  replyOverride: number
  manageContext: () => void
  savingFailed: boolean
  settings: Settings
  set: (s: Settings) => void
  section: Section
  navigate: (page: Section | null) => void
  threads: Thread[]
  clear: () => void
  connection: Connection | null
  connect: () => void
  busy: boolean
}
type SearchCfg = {
  provider: "builtin" | "searxng" | "brave" | "tavily"
  searxngUrl: string
  hasBraveKey: boolean
  hasTavilyKey: boolean
}

const SEARCH_PROVIDER_LABELS: Record<SearchCfg["provider"], string> = {
  builtin: "Built-in",
  searxng: "SearXNG",
  brave: "Brave",
  tavily: "Tavily",
}

function WebSearchSettings() {
  const [cfg, setCfg] = useState<SearchCfg | null>(null)
  const [urlDraft, setUrlDraft] = useState("")
  const [keyDraft, setKeyDraft] = useState("")
  const [status, setStatus] = useState("")
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let active = true
    fetch("/api/workspace-agent/search-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get" }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data) return
        setCfg(data)
        setUrlDraft(data.searxngUrl || "")
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  async function save(patch: Record<string, unknown>) {
    setSaving(true)
    setStatus("")
    try {
      const res = await fetch("/api/workspace-agent/search-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data) throw Error(data?.message || "Could not save search settings.")
      setCfg(data)
      setUrlDraft(data.searxngUrl || "")
      setKeyDraft("")
      setStatus("Saved")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : "Could not save search settings.")
    } finally {
      setSaving(false)
    }
  }

  if (!cfg) return null
  const labelToKey = Object.fromEntries(
    Object.entries(SEARCH_PROVIDER_LABELS).map(([k, v]) => [v, k]),
  ) as Record<string, SearchCfg["provider"]>

  return (
    <section>
      <h3>Web search</h3>
      <Row
        title="Provider"
        hint={
          cfg.provider === "builtin"
            ? "Uses public zero-key sources"
            : cfg.provider === "searxng"
              ? "Self-hosted SearXNG JSON API"
              : cfg.provider === "brave"
                ? cfg.hasBraveKey
                  ? "API key saved locally"
                  : "Enter your Brave Search API key"
                : cfg.hasTavilyKey
                  ? "API key saved locally"
                  : "Enter your Tavily API key"
        }
      >
        <Choice
          label="Web search provider"
          options={Object.values(SEARCH_PROVIDER_LABELS)}
          value={SEARCH_PROVIDER_LABELS[cfg.provider]}
          change={(label) => void save({ provider: labelToKey[label] })}
        />
      </Row>
      {cfg.provider === "searxng" && (
        <Row title="SearXNG URL" hint="Local or remote instance">
          <div className="flex items-center gap-2">
            <Input
              aria-label="SearXNG URL"
              placeholder="http://localhost:8888"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => void save({ provider: "searxng", searxngUrl: urlDraft.trim() })}
            >
              Save
            </Button>
          </div>
        </Row>
      )}
      {cfg.provider === "brave" && (
        <Row title="Brave API key" hint={cfg.hasBraveKey ? "Saved on disk (hidden)" : "Stored locally only"}>
          <div className="flex items-center gap-2">
            <Input
              type="password"
              aria-label="Brave API key"
              placeholder={cfg.hasBraveKey ? "Replace saved key" : "BSA…"}
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={saving || !keyDraft.trim()}
              onClick={() => void save({ provider: "brave", braveApiKey: keyDraft.trim() })}
            >
              Save
            </Button>
          </div>
        </Row>
      )}
      {cfg.provider === "tavily" && (
        <Row title="Tavily API key" hint={cfg.hasTavilyKey ? "Saved on disk (hidden)" : "Stored locally only"}>
          <div className="flex items-center gap-2">
            <Input
              type="password"
              aria-label="Tavily API key"
              placeholder={cfg.hasTavilyKey ? "Replace saved key" : "tvly-…"}
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={saving || !keyDraft.trim()}
              onClick={() => void save({ provider: "tavily", tavilyApiKey: keyDraft.trim() })}
            >
              Save
            </Button>
          </div>
        </Row>
      )}
      {status && (
        <small role="status" className="block px-1 pt-1 text-[var(--secondary)]">
          {status}
        </small>
      )}
    </section>
  )
}

export function SettingsPage({
  contextLabel,
  replyOverride,
  manageContext,
  settings: s,
  savingFailed,
  set,
  section,
  navigate,
  threads,
  clear,
  connection,
  connect,
  busy,
}: Props) {
  const change = (patch: Partial<Settings>) => set({ ...s, ...patch })
  const [confirm, ask] = useState(false)
  useEffect(() => ask(false), [section])
  const [exportFailed, setExportFailed] = useState(false)
  function download() {
    setExportFailed(false)
    try {
      const link = document.createElement("a")
      link.href = URL.createObjectURL(
        new Blob([JSON.stringify(threads, null, 2)], { type: "application/json" }),
      )
      link.download = "Mistl-chats.json"
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 2000)
    } catch {
      setExportFailed(true)
    }
  }
  const lengths = ["Short", "Standard", "Long"]
  return (
    <div className="preferences">
      <div className="pref-nav">
        <Button variant="ghost" size="sm" onClick={() => navigate(null)}>
          <ArrowLeft />
          Back to chat
        </Button>
        <h2>Settings</h2>
        <div className="pref-links">
          {(Object.keys(sections) as Section[]).map((name) => {
            const Icon = sections[name]
            return (
              <Button
                key={name}
                variant="ghost"
                size="sm"
                aria-current={section === name ? "page" : undefined}
                onClick={() => navigate(name)}
              >
                <Icon />
                {name}
              </Button>
            )
          })}
        </div>
      </div>
      <div className="pref-scroll" key={section}>
        <main className="pref-content">
          <h1>{section}</h1>
          {savingFailed && (
            <Notice
              title="Preferences couldn’t be saved"
              hint="Changes apply to this tab. Check browser storage to keep them."
            />
          )}
          {section === "Data" && exportFailed && (
            <Notice
              title="Export didn’t start"
              hint="Check your browser’s download permissions and try again."
            />
          )}
          {section === "General" && (
            <>
              <section>
                <h3>Profile</h3>
                <Row title="Avatar">
                  <div className="flex gap-3">
                    {["Glacier", "Tide", "Dusk", "Mist"].map((color, i) => (
                      <Button
                        key={color}
                        aria-pressed={s.avatar === i}
                        aria-label={color}
                        variant="ghost"
                        size="icon-lg"
                        className={"avatar a" + i}
                        onClick={() => change({ avatar: i })}
                      >
                        {i === s.avatar && <Check />}
                      </Button>
                    ))}
                  </div>
                </Row>
                <Row title="Display name" hint="Shown in your greeting">
                  <Input
                    aria-label="Display name"
                    placeholder="Your name"
                    maxLength={24}
                    value={s.name}
                    onChange={(e) => change({ name: e.target.value })}
                  />
                </Row>
              </section>
              <section>
                <h3>Typing</h3>
                <Row
                  title="Enter to send"
                  hint={s.enter ? "Shift + Enter adds a line" : "Ctrl or ⌘ + Enter sends"}
                >
                  <Toggle
                    label="Enter to send"
                    value={s.enter}
                    set={(enter) => change({ enter })}
                  />
                </Row>
                <Row title="Prompt shortcuts">
                  <Toggle
                    label="Prompt shortcuts"
                    value={s.shortcuts}
                    set={(shortcuts) => change({ shortcuts })}
                  />
                </Row>
              </section>
              <section>
                <h3>Model</h3>
                <Row
                  title={connection?.model || "No model connected"}
                  hint={
                    notebookModel
                      ? "Notebook"
                      : connection?.provider === "colab"
                        ? `Google Colab ${connection.accelerator || "GPU"}`
                        : connection
                          ? "Local GPU / CPU"
                          : undefined
                  }
                >
                  {!notebookModel && (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={connect}>
                      {connection ? "Manage" : "Connect GPU"}
                      <ChevronRight />
                    </Button>
                  )}
                </Row>
              </section>
            </>
          )}
          {section === "Appearance" && (
            <>
              <section>
                <div className="sample" style={{ fontSize: s.fontSize }}>
                  <div className="sample-inner">
                    <span className="balloon">What is mist?</span>
                    <div>
                      <img src={mark} alt="" />Tiny water droplets suspended in the air close to
                      the ground.
                    </div>
                  </div>
                </div>
                <h3>Conversation</h3>
                <Row title="Text size">
                  <div className="type-slider">
                    <Slider
                      aria-label="Text size"
                      min={14}
                      max={20}
                      step={1}
                      value={[s.fontSize]}
                      onValueChange={([fontSize]) => change({ fontSize })}
                    />
                    <small>{s.fontSize} px</small>
                  </div>
                </Row>
                <Row title="Chat width">
                  <Choice
                    label="Chat width"
                    options={["Narrow", "Default", "Wide"]}
                    value={s.width}
                    change={(width) => change({ width })}
                  />
                </Row>
              </section>
              <section>
                <h3>Mascot</h3>
                <Row title="Show on new chats">
                  <Toggle
                    label="Show mascot"
                    value={s.showMascot}
                    set={(showMascot) => change({ showMascot })}
                  />
                </Row>
                <Row title="Miso">
                  <Mistl
                    preferences
                    look={s.mascot}
                    reduce={s.reduce}
                    save={(mascot) => change({ mascot })}
                  />
                </Row>
              </section>
              <section>
                <h3>Motion</h3>
                <Row title="Reduce motion">
                  <Toggle
                    label="Reduce motion"
                    value={s.reduce}
                    set={(reduce) => change({ reduce })}
                  />
                </Row>
              </section>
              <Button
                className="reset-link"
                variant="ghost"
                size="sm"
                onClick={() =>
                  change({
                    width: defaults.width,
                    fontSize: defaults.fontSize,
                    reduce: defaults.reduce,
                    mascot: defaults.mascot,
                    showMascot: defaults.showMascot,
                  })
                }
              >
                <RotateCcw />
                Reset appearance
              </Button>
            </>
          )}
          {section === "Responses" && (
            <>
              <section>
                <h3>Model behavior</h3>
                {connection && (
                  <Row title="Context window" hint={connection.model.split("/").pop()}>
                    <Button variant="ghost" size="sm" onClick={manageContext}>
                      {contextLabel}
                      <ChevronRight />
                    </Button>
                  </Row>
                )}
                <Row title="Response style">
                  <Choice
                    label="Response style"
                    options={Object.keys(styles)}
                    value={s.style}
                    change={(style) => change({ style: style as Settings["style"] })}
                  />
                </Row>
                <Row
                  title={replyOverride ? "Default reply length" : "Reply length"}
                  hint={
                    replyOverride
                      ? "This model uses a " +
                        replyOverride.toLocaleString() +
                        " token limit in Context window."
                      : "Up to " + [512, 2048, 4096][s.length].toLocaleString() + " tokens"
                  }
                >
                  <Choice
                    label="Reply length"
                    options={lengths}
                    value={lengths[s.length]}
                    change={(length) => change({ length: lengths.indexOf(length) })}
                  />
                </Row>
              </section>
              <WebSearchSettings />
              <section>
                <h3>Custom instructions</h3>
                <Textarea
                  aria-label="Custom instructions"
                  value={s.instructions}
                  onChange={(e) => change({ instructions: e.target.value })}
                  placeholder="Keep it brief. Give examples."
                />
              </section>
              <Button
                className="reset-link"
                variant="ghost"
                size="sm"
                onClick={() =>
                  change({ length: defaults.length, style: defaults.style, instructions: "" })
                }
              >
                <RotateCcw />
                Reset responses
              </Button>
            </>
          )}
          {section === "Data" && (
            <section>
              <h3>Chat history</h3>
              <Row title="Start new chats in temporary mode" hint="Keep new chats out of history">
                <Toggle
                  label="Start new chats in temporary mode"
                  value={s.private}
                  set={(v) => change({ private: v })}
                />
              </Row>
              <Row
                title="Saved chats"
                hint={
                  threads.length +
                  " " +
                  (threads.length === 1 ? "chat" : "chats") +
                  (notebookModel ? " in this session" : " in this browser")
                }
              >
                <Button size="sm" variant="ghost" disabled={!threads.length} onClick={download}>
                  <Download />
                  Export JSON
                </Button>
              </Row>
              <Row
                title={confirm ? "Delete all saved chats?" : "Clear history"}
                hint={confirm ? "This can’t be undone" : undefined}
              >
                <div className="flex items-center gap-2">
                  {confirm && (
                    <Button size="sm" variant="ghost" onClick={() => ask(false)}>
                      Cancel
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={confirm ? "destructive" : "ghost"}
                    className="danger"
                    disabled={busy || !threads.length}
                    onClick={() => {
                      if (confirm) clear()
                      ask(!confirm)
                    }}
                  >
                    <Trash2 />
                    {confirm ? "Delete all" : "Clear"}
                  </Button>
                </div>
              </Row>
            </section>
          )}
        </main>
      </div>
    </div>
  )
}
