import { type ReactNode } from "react"
import { Button } from "./ui/button"

// A live trace or a broken link, recognizable even without color.
export function RuntimeSignal({ offline = false }: { offline?: boolean }) {
  return (
    <svg
      className="runtime-signal"
      data-offline={offline}
      aria-hidden
      viewBox="0 0 20 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        d={
          offline
            ? "M8 4H5a4 4 0 0 0 0 8h1m6 0h3a4 4 0 0 0 0-8h-1M12 2 8 14"
            : "M1 9h4l3-7 4 12 3-5h4"
        }
      />
    </svg>
  )
}

// Reserve the final line height before revealing short waits, so a quick
// response can skip the animation entirely.
export function Activity({ label, compact = false }: { label: string; compact?: boolean }) {
  return (
    <span className={compact ? "activity compact-activity" : "activity"} role="status">
      <span className="signal-bars" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      <span className={compact ? "sr-only" : undefined}>{label}</span>
    </span>
  )
}

type Context = "search" | "files" | "local" | "account" | "launch" | "session" | "server" | "chat"
type Copy = [title: string, hint?: string]

const fallback: Record<Context, Copy> = {
  search: ["Can’t reach Hugging Face", "Check your connection and try again."],
  files: [
    "Couldn’t load the model files",
    "Check your connection or open the model on Hugging Face.",
  ],
  local: ["Can’t reach the local model", "Check that Mistl is running on this computer."],
  account: ["Couldn’t connect to Google", "Check your connection and try again."],
  launch: ["Couldn’t start this model", "Try again or choose another model."],
  session: ["Couldn’t update the runtime", "Check your connection before trying again."],
  server: [
    "Can’t reach the local server",
    "Make sure the server is running and check its address.",
  ],
  chat: ["Couldn’t finish the reply", "Check your connection and try again."],
}

// Translate common provider messages at the UI boundary. Raw runtime diagnostics
// stay in the logs, never in a heading or a button.
function describe(message: string, context: Context): Copy {
  if (/^The model (couldn’t finish reviewing|repeated the search)/.test(message))
    return ["The model couldn’t summarize the sources", "Open a source below or try another model."]
  if (/^(Web access needs permission|Web search is unavailable|Couldn’t read this public page|No readable web sources found)/.test(message))
    return [message, message.startsWith("Web access") ? "Check web access in the tools menu." : "Try another link or a more specific search."]
  if (message.startsWith("Set up Google sign-in in .env.local"))
    return ["Google sign-in needs setup", "Follow the Google Colab steps in the README, then restart Mistl."]
  if (/confirm (?:gpu )?release|still use compute units/i.test(message))
    return ["GPU may still be running", "Retry Release GPU or check your sessions in Colab."]
  if (/still allocated/.test(message))
    return ["The model didn’t reconnect", "Your GPU is still running. Load a model or release it."]
  if (/runtime changed|active model changed/i.test(message))
    return ["The active model changed", "Check the runtime before continuing."]
  if (/wait for the current reply/i.test(message))
    return ["A reply is still running", "Wait for it to finish before sending another message."]
  if (/already submitted/i.test(message))
    return ["Message already sent", "Mistl skipped a duplicate request."]
  if (/allocation unconfirmed/i.test(message))
    return ["GPU status unknown", "Check your sessions in Colab before starting another GPU."]
  if (/your message wasn’t sent/i.test(message))
    return ["Couldn’t reach Colab", "Your message wasn’t sent. Try again when connected."]
  if (/colab timed out while (uploading|waiting)/i.test(message))
    return [
      "Colab took too long to connect",
      "The model hadn’t started loading. Try again in a moment.",
    ]
  if (/cannot use the gpu/i.test(message))
    return ["This engine couldn’t use the GPU", "Check the runtime logs for setup details."]
  if (/session ended|runtime ended|reclaimed|lost connection to colab/i.test(message))
    return ["Colab session ended", "Start the model again to continue this chat."]
  if (/colab.*(active runtime limit|session limit)|too many active/i.test(message))
    return ["Colab session limit reached", "End an unused session in Colab, then try again."]
  if (/colab request failed \(503\)/i.test(message))
    return ["Colab is temporarily unavailable", "Wait a moment, then try again."]
  if (/isn’t eligible|isn’t available on your.*plan/.test(message))
    return ["This GPU isn’t on your plan", "Choose another GPU."]
  if (/gpu.*unavailable|out of quota|allocate this gpu|stockout/i.test(message))
    return ["GPU unavailable", "Choose another GPU or try again later."]
  if (/google session expired|sign in to google|sign-in session/i.test(message))
    return ["Google session expired", "Sign in again to continue."]
  if (/sign-in was cancelled/i.test(message)) return ["Sign-in cancelled"]
  if (/gated|read token|restricted model|access to this model|model access required/i.test(message))
    return [
      "This model needs access",
      "Request access on Hugging Face, then use a read token from the approved account.",
    ]
  if (
    /failed to create llama_context|could not create the model context|not enough gpu memory for this context/i.test(
      message,
    )
  )
    return [
      "The context couldn’t load",
      "Choose a smaller window under Options or use a GPU with more memory.",
    ]
  if (/out of memory|not enough.*(vram|ram|memory)|cuda error.*memory/i.test(message))
    return ["Not enough memory", "Try a smaller model or a GPU with more memory."]
  if (/no space left|disk full/i.test(message))
    return ["Storage is full", "Free up space or choose a smaller model."]
  if (/no chat template|no chat format/i.test(message))
    return ["This model isn’t set up for chat", "Choose a chat or instruct model."]
  if (/custom repository code|trust_remote_code/i.test(message))
    return ["This model needs custom code", "Choose a model that runs without it."]
  if (/no public model|invalid search/i.test(message))
    return ["Model not found", "Check the name or paste a public Hugging Face link."]
  if (/helper file/i.test(message))
    return ["This file needs a main model", "Paste the repository link to choose the main weights."]
  if (/architecture|unrecognized model|unsupported model type/i.test(message))
    return ["This model needs a different engine", "Try another version of the model."]
  if (/read this compression|compression format/i.test(message))
    return ["Unsupported compression", "Choose another file under Weights."]
  if (
    /gguf.*(incomplete|invalid|split)|weight index|missing files|incomplete weights/i.test(message)
  )
    return ["Incomplete model files", "Choose another file or a complete version."]
  if (/gguf contents|gguf v2|invalid gguf/i.test(message))
    return ["This GGUF isn’t compatible", "Try a different version of the model."]
  if (/could not load this gguf|failed to load model from file/i.test(message))
    return ["This file didn’t load", "Choose another GGUF version or check the runtime logs."]
  if (/model files changed/i.test(message))
    return ["The model files changed", "Reopen the model to check the latest files."]
  if (/file check paused/i.test(message))
    return ["File check paused", "No GPU requested. Retry within 2 minutes to resume."]
  if (/hugging face file check timed out/i.test(message))
    return ["Hugging Face took too long", "No GPU requested. Try again when your connection is stable."]
  if (/could not check hugging face files/i.test(message))
    return [
      "Couldn’t verify the model files",
      context === "launch" ? "No GPU requested. Check your connection and try again." : "Try again in a moment.",
    ]
  if (/gguf file is unavailable/i.test(message))
    return ["File unavailable", "Paste the model link and select another file."]
  if (/hugging face is busy|too many requests/i.test(message))
    return ["Hugging Face is busy", "Try again in a few minutes."]
  if (/no models yet/i.test(message))
    return ["No model loaded", "Start a chat model in your local server."]
  if (/localhost|server url|invalid server address/i.test(message))
    return [
      "Check the server address",
      "Use a local address starting with http://localhost or http://127.0.0.1.",
    ]
  if (/thinking ended without an answer/i.test(message))
    return [
      "The model stopped before answering",
      "Try increasing the reply limit in Manage context.",
    ]
  if (/thinking ended mid-reply/i.test(message))
    return ["The reply ended early", "Try increasing the reply limit in Manage context."]
  if (/empty reply|no output received/i.test(message))
    return [
      "The model didn’t send a reply",
      "Try a shorter prompt or increase reply length in Settings.",
    ]
  if (/context length|context window|chat too long/i.test(message))
    return ["Context window full", "Increase the window or include fewer turns."]
  if (/too large/i.test(message))
    return ["Message too long", "Shorten your message or use a smaller file."]
  if (/package setup|no cuda gpu|no module named/i.test(message))
    return ["Setup didn’t finish", "Check the runtime logs or try another model."]
  if (/not ready|no model loaded|no longer running/i.test(message))
    return ["Model isn’t ready", "Check your runtime before sending a message."]
  if (/timed out|timeout/i.test(message))
    return ["This took too long", "Check your connection and try again."]
  return fallback[context]
}

export function Notice({
  title,
  hint,
  action,
  status = false,
}: {
  title: string
  hint?: string
  action?: ReactNode
  status?: boolean
}) {
  return (
    <div className="notice" data-gentle={status}>
      <div role={status ? "status" : "alert"}>
        <strong>{title}</strong>
        {hint && <p>{hint}</p>}
      </div>
      {action}
    </div>
  )
}
export function Issue({
  message,
  context,
  retry,
  action,
}: {
  message: string
  context: Context
  retry?: () => void
  action?: ReactNode
}) {
  const [title, hint] = describe(message, context)
  return (
    <Notice
      title={title}
      hint={hint}
      action={
        action ??
        (retry && (
          <Button size="sm" variant="outline" onClick={retry}>
            Try again
          </Button>
        ))
      }
    />
  )
}
