import { Activity, RuntimeSignal } from "./Feedback"
import {
  LibraryBig,
  Box,
  Check,
  ChevronDown,
  Cpu,
  MessageCircleDashed,
  Plug,
  Settings2,
} from "lucide-react"
import { Button } from "./ui/button"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu"
import { IconButton } from "./Controls"
import { type Platform } from "@/lib/models"
import { type Connection, notebookModel } from "@/lib/chat"
import { isColabStarting, type ColabController } from "@/lib/colab"
import type { LocalRunner } from "./library/use-runtime"

export type View = "connect" | "settings" | "search" | "library" | null
type Props = {
  workspaceRef?: React.Ref<HTMLDivElement>
  open: (page: View) => void
  fresh: (temporary: boolean) => void
  temporary: boolean
  connection: Connection | null
  colab: ColabController
  localRunner: LocalRunner
  provider: Platform | null
  monitorOpen: boolean
  toggleMonitor: () => void
  choose: (model: string) => void
  busy: boolean
}

export function Navigation({
  workspaceRef,
  open,
  fresh,
  temporary,
  connection,
  colab,
  localRunner,
  monitorOpen,
  provider,
  toggleMonitor,
  choose,
  busy,
}: Props) {
  const isColabPill = provider === "Colab"
  const isStarting = isColabPill
    ? isColabStarting(colab.status.phase) || colab.status.phase === "reconnecting"
    : localRunner.running && localRunner.runtime.phase !== "ready"
  const failed =
    isColabPill &&
    (colab.status.phase === "failed" ||
      colab.status.phase === "disconnected" ||
      !!colab.statusError)
  const pillLabel = isColabPill ? "Colab " + (colab.status.accelerator || "GPU") : "Local"
  const download =
    isColabPill && colab.status.phase === "downloading" ? colab.status.download : null
  return (
    <header className={workspaceRef ? "workspace-header" : undefined}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" disabled={busy} className="model">
            <Box />
            <span className="truncate">
              {connection?.provider
                ? connection.model.split("/").pop()
                : (connection?.model ?? "Select model")}
            </span>
            <ChevronDown className="caret size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent sideOffset={8} align="start">
          {connection?.models.map((model) => (
            <DropdownMenuItem key={model} onSelect={() => choose(model)}>
              <Box />
              <span className="truncate">{model}</span>
              {model === connection?.model && <Check className="ml-auto" />}
            </DropdownMenuItem>
          ))}
          {connection && !notebookModel && <DropdownMenuSeparator />}
          {!notebookModel && (
            <DropdownMenuItem onSelect={() => open("library")}>
              <LibraryBig />
              Model library
            </DropdownMenuItem>
          )}
          {!notebookModel && (
            <DropdownMenuItem onSelect={() => open("connect")}>
              <Plug />
              {connection ? "Compute settings" : "Connect GPU"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => open("settings")}>
            <Settings2 />
            Chat settings
          </DropdownMenuItem>
          {workspaceRef && (
            <DropdownMenuItem onSelect={() => fresh(!temporary)}>
              <MessageCircleDashed />
              {temporary ? "Leave temporary chat" : "Temporary chat"}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="grow" />
      {workspaceRef && <div className="workspace-actions" ref={workspaceRef} />}
      {!notebookModel &&
        (provider ? (
          <Button
            variant="ghost"
            className="connect runtime-pill"
            data-state={monitorOpen ? "open" : "closed"}
            aria-haspopup="dialog"
            aria-expanded={monitorOpen}
            aria-label="Toggle runtime statistics"
            onClick={toggleMonitor}
          >
            {isStarting && !failed ? (
              <Activity compact label="Starting model" />
            ) : (
              <RuntimeSignal offline={failed} />
            )}
            <span>{pillLabel}</span>
            {failed ? (
              <span className="pill-state">{colab.status.autoReleased ? "Released" : "Check"}</span>
            ) : download?.totalBytes ? (
              <span className="pill-state">
                {Math.min(100, Math.floor((100 * download.downloadedBytes) / download.totalBytes))}%
              </span>
            ) : null}
          </Button>
        ) : (
          <Button
            disabled={busy}
            variant="ghost"
            className="connect"
            onClick={() => open("connect")}
            aria-label={connection ? "Local" : "Connect GPU"}
          >
            {connection ? (
              <>
                <RuntimeSignal />
                <span>Local</span>
              </>
            ) : (
              <>
                <Cpu />
                <span>Connect GPU</span>
              </>
            )}
          </Button>
        ))}
      {!workspaceRef && (
        <IconButton
          label={temporary ? "Leave temporary chat" : "Temporary chat"}
          side="bottom"
          aria-pressed={temporary}
          onClick={() => fresh(!temporary)}
        >
          <MessageCircleDashed />
        </IconButton>
      )}
    </header>
  )
}
