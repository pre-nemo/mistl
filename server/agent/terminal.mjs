// Workspace-scoped isolated terminal execution for Mistl v0.7.0.
// Enforces command parsing (no unrestricted shell), allowlisted sanitized environment,
// isolated HOME/TEMP directories, path-escape blocking, risk classification,
// bounded streaming output, sensitive-output redaction, timeouts, and process-tree cleanup.
import { execFile, execFileSync, spawn } from "node:child_process"
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve, sep } from "node:path"
import { isWorkspaceCandidate, WORKSPACE_INTERNAL } from "./workspace.mjs"

const windows = process.platform === "win32"
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 64 * 1024

let cachedOsSandbox = null

function escapeSbplString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

export function detectOsSandbox(platform = process.platform) {
  if (platform === process.platform && cachedOsSandbox) return cachedOsSandbox
  let result = "isolated_env"
  if (platform === "darwin") {
    try {
      execFileSync("which", ["sandbox-exec"], { stdio: "ignore", timeout: 1500 })
      result = "seatbelt"
    } catch {
      result = "isolated_env"
    }
  } else if (platform === "linux") {
    try {
      execFileSync("which", ["bwrap"], { stdio: "ignore", timeout: 1500 })
      result = "bwrap"
    } catch {
      result = "isolated_env"
    }
  }
  if (platform === process.platform) cachedOsSandbox = result
  return result
}

export function wrapWithOsSandbox({
  program,
  args = [],
  fullCwd,
  sandboxDir,
  risk = "normal",
  sandboxMode = detectOsSandbox(),
}) {
  if (sandboxMode === "seatbelt") {
    const cwdEsc = escapeSbplString(fullCwd)
    const tmpEsc = escapeSbplString(sandboxDir)
    const netRule = risk === "normal" ? "(deny network*)" : ""
    const profile = [
      "(version 1)",
      "(allow default)",
      netRule,
      "(deny file-write*)",
      `(allow file-write* (subpath "${cwdEsc}") (subpath "${tmpEsc}") (literal "/dev/null"))`,
    ]
      .filter(Boolean)
      .join(" ")
    return {
      sandboxMode: "seatbelt",
      program: "sandbox-exec",
      args: ["-p", profile, program, ...args],
    }
  }
  if (sandboxMode === "bwrap") {
    const bwrapArgs = [
      "--unshare-pid",
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/",
      "/",
      "--bind",
      fullCwd,
      fullCwd,
      "--bind",
      sandboxDir,
      sandboxDir,
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      ...(risk === "normal" ? ["--unshare-net"] : []),
      "--chdir",
      fullCwd,
      "--",
      program,
      ...args,
    ]
    return {
      sandboxMode: "bwrap",
      program: "bwrap",
      args: bwrapArgs,
    }
  }
  return {
    sandboxMode: "isolated_env",
    program,
    args,
  }
}

// Shell metacharacters / chaining operators disallowed to prevent command injection.
const SHELL_META_RE = /[;&|`$<>()\r\n\0]|%(?:[A-Za-z0-9_]+)%|\$\{/

const BLOCKED_PROGRAMS = new Set([
  "sudo",
  "su",
  "runas",
  "doas",
  "pkexec",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "wscript",
  "cscript",
  "mshta",
  "format",
  "diskpart",
  "bcdedit",
  "reg",
  "regedit",
  "schtasks",
  "sc",
  "net",
  "netsh",
  "shutdown",
  "reboot",
  "mkfs",
  "dd",
  "fdisk",
  "parted",
  "icacls",
  "takeown",
  "chown",
  "certutil",
  "bitsadmin",
  "wmic",
  "cmdkey",
  "env",
  "printenv",
  "set",
  "export",
  "security",
  "ssh-keygen",
])

const SAFE_DEV_PROGRAMS = new Set([
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "python",
  "python3",
  "pytest",
  "git",
  "tsc",
  "vitest",
  "jest",
  "eslint",
  "prettier",
  "vite",
  "go",
  "cargo",
  "rustc",
  "dotnet",
  "javac",
  "java",
])

const HIGH_RISK_PROGRAMS = new Set([
  "rm",
  "rmdir",
  "del",
  "erase",
  "mv",
  "move",
  "curl",
  "wget",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "pip",
  "pip3",
  "chmod",
])

const SAFE_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "ComSpec",
  "COMSPEC",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "JAVA_HOME",
  "PNPM_HOME",
  "VOLTA_HOME",
])

export function redactSensitiveOutput(text, extraSecrets = []) {
  let out = String(text ?? "")
  // Strip private key blocks, HF/GitHub/AWS/OpenAI/JWT/Bearer tokens, generic secret assignments
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  )
  out = out.replace(/\bhf_[a-zA-Z0-9]{16,}\b/g, "hf_[redacted]")
  out = out.replace(/\bgh[pors]_[a-zA-Z0-9]{20,}\b/g, "gh_[redacted]")
  out = out.replace(/\bgithub_pat_[a-zA-Z0-9_]{20,}\b/g, "github_pat_[redacted]")
  out = out.replace(/\bAKIA[A-Z0-9]{16}\b/g, "AKIA[redacted]")
  out = out.replace(/\bsk-(?:proj-)?[a-zA-Z0-9_-]{24,}\b/g, "sk-[redacted]")
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [redacted]")
  out = out.replace(
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*([^\s'"]{6,})/gi,
    "$1=[redacted]",
  )
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 8) {
      out = out.split(secret).join("[redacted]")
    }
  }
  return out
}

export function tokenizeCommand(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "Command must be a string." }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024)
    return { ok: false, reason: "Command must be between 1 and 1024 characters." }
  if (SHELL_META_RE.test(trimmed)) {
    return {
      ok: false,
      reason:
        "Shell chaining, piping, redirection, and subshell syntax are blocked. Run one direct command at a time.",
    }
  }
  const tokens = []
  let current = ""
  let quote = ""
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (quote) {
      if (ch === quote) quote = ""
      else if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) current += trimmed[++i]
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
    } else {
      current += ch
    }
  }
  if (quote) return { ok: false, reason: "Unclosed quote in command." }
  if (current) tokens.push(current)
  if (!tokens.length) return { ok: false, reason: "Empty command." }
  return { ok: true, tokens }
}

function argumentEscapesWorkspace(arg) {
  const clean = arg.replace(/^[-]{1,2}[a-zA-Z0-9_-]+=/, "")
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(clean)) return true
  if (/^[a-zA-Z]:[\\/]/.test(clean) || /^\\\\/.test(clean)) return true
  if (clean.startsWith("/") && !/^\/(?:[a-zA-Z0-9?]+)$/.test(clean)) {
    // Allow single short flags like /v if any, reject POSIX absolute paths like /etc/passwd
    if (clean.includes("/", 1) || /^\/(?:etc|usr|var|home|root|tmp|bin|proc|sys|dev|opt|private|Users|Library|System)\b/i.test(clean))
      return true
  }
  if (clean.startsWith("~")) return true
  if (/\.env(?:\.|$)|\.ssh|id_rsa|colab-auth/i.test(clean)) return true
  return false
}

function classifyCommand(program, args) {
  const prog = basename(program).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "")
  const hasPathSep = /[\\/]/.test(program)
  if (hasPathSep) {
    const normalizedRel = String(program).replaceAll("\\", "/")
    if (
      argumentEscapesWorkspace(program) ||
      !/^(?:\.\/|node_modules\/)/.test(normalizedRel)
    ) {
      return {
        allowed: false,
        reason: `Program path "${program}" must be inside the workspace (e.g. ./node_modules/.bin/...) or a standard PATH command.`,
      }
    }
  }
  if (BLOCKED_PROGRAMS.has(prog)) {
    return { allowed: false, reason: `Program "${prog}" is blocked for security.` }
  }
  for (const arg of args) {
    if (argumentEscapesWorkspace(arg)) {
      return {
        allowed: false,
        reason: `Argument "${arg}" references a path outside the authorized workspace or a sensitive file.`,
      }
    }
  }

  const riskReasons = []
  let risk = "normal"

  if (HIGH_RISK_PROGRAMS.has(prog)) {
    risk = "high"
    riskReasons.push(`"${prog}" can delete files, modify dependencies, or contact external hosts.`)
  } else if (!SAFE_DEV_PROGRAMS.has(prog)) {
    risk = "high"
    riskReasons.push(`"${prog}" is outside the standard development tool list.`)
  }

  const sub = (args[0] || "").toLowerCase()
  const joined = args.join(" ").toLowerCase()

  if (prog === "npm" || prog === "pnpm" || prog === "yarn") {
    if (["install", "i", "ci", "add", "remove", "uninstall", "publish", "login", "link", "exec"].includes(sub)) {
      risk = "high"
      riskReasons.push("Modifies dependencies or accesses external package registries.")
    }
  } else if (prog === "npx") {
    risk = "high"
    riskReasons.push("npx may download and execute external packages.")
  } else if (prog === "git") {
    if (["push", "reset", "clean", "rebase", "force", "remote", "config", "credential"].includes(sub) || joined.includes("--force") || joined.includes("--hard")) {
      risk = "high"
      riskReasons.push("Modifies Git history, remotes, or working tree destructively.")
    }
  } else if (prog === "python" || prog === "python3") {
    if (args.includes("-m") && args[args.indexOf("-m") + 1] === "pip") {
      risk = "high"
      riskReasons.push("Modifies Python packages via pip.")
    } else if (args.includes("-c") || args.includes("-e")) {
      risk = "high"
      riskReasons.push("Runs inline code directly.")
    }
  } else if (prog === "node") {
    if (args.includes("-e") || args.includes("--eval") || args.includes("-p")) {
      risk = "high"
      riskReasons.push("Runs inline JavaScript directly.")
    }
  }

  const localProgram = hasPathSep ? String(program).replaceAll("\\", "/") : ""
  return { allowed: true, program: prog, localProgram, args, risk, riskReasons }
}

async function resolveWorkspaceCwd(workspace, relativeCwd, signal) {
  const internal = workspace?.[WORKSPACE_INTERNAL]
  if (!internal) throw Object.assign(new Error("WORKSPACE_INVALID"), { code: "WORKSPACE_INVALID" })
  await internal.verify()
  signal?.throwIfAborted()
  const cleanRel = String(relativeCwd || "")
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "")
  if (cleanRel === "" || cleanRel === ".") {
    return { fullCwd: internal.root, relativeCwd: "" }
  }
  if (!isWorkspaceCandidate(cleanRel, true)) {
    throw Object.assign(new Error("Working directory must be an allowed folder inside the workspace."), {
      code: "CWD_DENIED",
    })
  }
  const full = resolve(internal.root, cleanRel)
  const realRoot = await realpath(internal.root)
  const realTarget = await realpath(full).catch(() => null)
  const st = await lstat(full).catch(() => null)
  if (
    !st ||
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    !realTarget ||
    (windows
      ? !realTarget.toLowerCase().startsWith(realRoot.toLowerCase() + sep)
      : !realTarget.startsWith(realRoot + sep))
  ) {
    throw Object.assign(new Error("Working directory is outside the workspace or is a link."), {
      code: "CWD_DENIED",
    })
  }
  return { fullCwd: realTarget, relativeCwd: cleanRel }
}

function buildIsolatedEnv(sandboxDir) {
  const env = {}
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  // Point all temp, home, and tool cache locations into the ephemeral sandbox dir
  // so commands cannot read user credentials (~/.ssh, ~/.aws, ~/.npmrc, AppData).
  env.TEMP = sandboxDir
  env.TMP = sandboxDir
  env.TMPDIR = sandboxDir
  env.HOME = sandboxDir
  env.USERPROFILE = sandboxDir
  env.APPDATA = sandboxDir
  env.LOCALAPPDATA = sandboxDir
  env.XDG_CONFIG_HOME = join(sandboxDir, "config")
  env.XDG_CACHE_HOME = join(sandboxDir, "cache")
  env.NPM_CONFIG_CACHE = join(sandboxDir, "npm-cache")
  env.NPM_CONFIG_USERCONFIG = join(sandboxDir, "empty-npmrc")
  env.GIT_CONFIG_NOSYSTEM = "1"
  env.GIT_CONFIG_GLOBAL = join(sandboxDir, "empty-gitconfig")
  env.PYTHONNOUSERSITE = "1"
  env.CI = "1"
  env.NO_COLOR = "1"
  env.FORCE_COLOR = "0"
  env.TERM = "dumb"
  return env
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return
  if (windows) {
    try {
      execFile(
        join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: 5000 },
        (err) => {
          // taskkill can start but fail in a restricted Windows session.
          if (err && child.exitCode === null && !child.killed) {
            try { child.kill("SIGKILL") } catch { /* already exited */ }
          }
        },
      )
    } catch {
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore
      }
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch {
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore
      }
    }
  }
}

export function createTerminalRunner() {
  async function inspectCommand({ workspace, command, cwd = "", timeoutMs, signal }) {
    const parsed = tokenizeCommand(command)
    if (!parsed.ok) return { allowed: false, reason: parsed.reason }
    const [program, ...args] = parsed.tokens
    const classified = classifyCommand(program, args)
    if (!classified.allowed) return classified
    let resolvedCwd
    try {
      resolvedCwd = await resolveWorkspaceCwd(workspace, cwd, signal)
    } catch (err) {
      return { allowed: false, reason: err?.message || "Invalid working directory." }
    }
    const cleanTimeout = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(1000, Number.isSafeInteger(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS),
    )
    return {
      allowed: true,
      program: classified.program,
      localProgram: classified.localProgram || "",
      args: classified.args,
      risk: classified.risk,
      riskReasons: classified.riskReasons,
      relativeCwd: resolvedCwd.relativeCwd,
      timeoutMs: cleanTimeout,
    }
  }

  async function execute({ workspace, command, cwd = "", timeoutMs, signal, onOutput }) {
    const inspected = await inspectCommand({ workspace, command, cwd, timeoutMs, signal })
    if (!inspected.allowed) {
      throw Object.assign(new Error(inspected.reason), { code: "COMMAND_BLOCKED" })
    }
    const { fullCwd, relativeCwd } = await resolveWorkspaceCwd(workspace, cwd, signal)
    const internal = workspace[WORKSPACE_INTERNAL]
    const activeSignal = signal
      ? AbortSignal.any([signal, internal.signal])
      : internal.signal
    activeSignal.throwIfAborted()

    // Create an ephemeral sandbox directory for HOME/TEMP/caches.
    // Never fall back to inherited personal host environment if isolation cannot be created.
    const sandboxDir = await mkdtemp(join(tmpdir(), "mistl-term-"))
    const env = buildIsolatedEnv(sandboxDir)
    const startedAt = Date.now()

    // On Windows, npm/npx/pnpm/yarn/tsc/vite are .cmd shims; run via Program.cmd directly without shell chaining.
    const winCmdShims = new Set(["npm", "npx", "pnpm", "yarn", "tsc", "vite", "vitest", "jest", "eslint", "prettier"])
    let spawnProg = inspected.program
    let spawnArgs = inspected.args
    let useWinCmdShim = false
    if (inspected.localProgram) {
      const realRoot = await realpath(internal.root)
      const candidatePath = resolve(fullCwd, inspected.localProgram)
      const candidates = windows && !/\.(?:exe|cmd|bat)$/i.test(candidatePath)
        ? [candidatePath + ".cmd", candidatePath + ".exe", candidatePath]
        : [candidatePath]
      let resolvedLocal = null
      for (const cand of candidates) {
        const realCand = await realpath(cand).catch(() => null)
        if (
          realCand &&
          (windows
            ? realCand.toLowerCase().startsWith(realRoot.toLowerCase() + sep)
            : realCand.startsWith(realRoot + sep))
        ) {
          resolvedLocal = realCand
          break
        }
      }
      if (!resolvedLocal) {
        throw Object.assign(
          new Error(`Local executable "${inspected.localProgram}" was not found inside the workspace.`),
          { code: "COMMAND_BLOCKED" },
        )
      }
      if (windows && /\.(?:cmd|bat)$/i.test(resolvedLocal)) {
        spawnProg = join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe")
        spawnArgs = ["/d", "/s", "/c", resolvedLocal, ...inspected.args]
        useWinCmdShim = true
      } else {
        spawnProg = resolvedLocal
      }
    } else if (windows && winCmdShims.has(inspected.program)) {
      spawnProg = join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe")
      spawnArgs = ["/d", "/s", "/c", `${inspected.program}.cmd`, ...inspected.args]
      useWinCmdShim = true
    }

    let effectiveSandboxMode = "isolated_env"
    if (!useWinCmdShim && !windows) {
      const wrapped = wrapWithOsSandbox({
        program: spawnProg,
        args: spawnArgs,
        fullCwd,
        sandboxDir,
        risk: inspected.risk,
      })
      spawnProg = wrapped.program
      spawnArgs = wrapped.args
      effectiveSandboxMode = wrapped.sandboxMode
    }

    const HEAD_LIMIT = 8 * 1024
    const TAIL_LIMIT = MAX_OUTPUT_BYTES - HEAD_LIMIT
    let headOutput = ""
    let headBytes = 0
    let tailOutput = ""
    let truncated = false
    let timedOut = false
    let cancelled = false

    const trimUtf8Tail = (str, maxBytes) => {
      const buf = Buffer.from(str, "utf8")
      if (buf.length <= maxBytes) return str
      let sliced = buf.subarray(buf.length - maxBytes).toString("utf8")
      const nl = sliced.indexOf("\n")
      if (nl !== -1 && nl < 256) sliced = sliced.slice(nl + 1)
      return sliced
    }

    const append = (buf) => {
      const raw = buf.toString("utf8")
      const clean = redactSensitiveOutput(raw)
      if (!clean) return
      if (headBytes < HEAD_LIMIT) {
        const remainingHead = HEAD_LIMIT - headBytes
        const cleanBytes = Buffer.byteLength(clean, "utf8")
        if (cleanBytes <= remainingHead) {
          headOutput += clean
          headBytes += cleanBytes
          onOutput?.(clean)
          return
        }
        const headChars = Math.max(0, Math.floor((remainingHead / cleanBytes) * clean.length))
        const headPart = clean.slice(0, headChars)
        const overflow = clean.slice(headChars)
        headOutput += headPart
        headBytes += Buffer.byteLength(headPart, "utf8")
        tailOutput += overflow
        onOutput?.(headPart)
      } else {
        tailOutput += clean
      }
      if (Buffer.byteLength(tailOutput, "utf8") > TAIL_LIMIT) {
        tailOutput = trimUtf8Tail(tailOutput, TAIL_LIMIT)
        truncated = true
      } else if (headBytes >= HEAD_LIMIT && Buffer.byteLength(tailOutput, "utf8") <= TAIL_LIMIT) {
        onOutput?.(clean)
      }
    }

    try {
      const exitCode = await new Promise((resolveExit, rejectExit) => {
        let child
        try {
          child = spawn(spawnProg, spawnArgs, {
            cwd: fullCwd,
            env,
            shell: false,
            windowsHide: true,
            windowsVerbatimArguments: useWinCmdShim ? false : undefined,
            detached: !windows,
            stdio: ["ignore", "pipe", "pipe"],
          })
        } catch (err) {
          rejectExit(err)
          return
        }

        const onAbort = () => {
          cancelled = true
          killProcessTree(child)
        }
        activeSignal.addEventListener("abort", onAbort, { once: true })

        const timer = setTimeout(() => {
          timedOut = true
          killProcessTree(child)
        }, inspected.timeoutMs)
        timer.unref()

        child.stdout?.on("data", append)
        child.stderr?.on("data", append)
        child.once("error", (err) => {
          clearTimeout(timer)
          activeSignal.removeEventListener("abort", onAbort)
          rejectExit(err)
        })
        child.once("close", (code) => {
          clearTimeout(timer)
          activeSignal.removeEventListener("abort", onAbort)
          resolveExit(typeof code === "number" ? code : timedOut || cancelled ? 130 : 1)
        })
      })

      const finalOutput = truncated
        ? `${headOutput.trimEnd()}\n... [middle output omitted — preserved head + tail] ...\n${tailOutput}`
        : headOutput + tailOutput

      return {
        command,
        cwd: relativeCwd || ".",
        exitCode,
        timedOut,
        cancelled,
        truncated,
        sandboxMode: effectiveSandboxMode,
        durationMs: Date.now() - startedAt,
        output: finalOutput.trimEnd(),
      }
    } catch (err) {
      if (err?.code === "ENOENT") {
        return {
          command,
          cwd: relativeCwd || ".",
          exitCode: 127,
          timedOut: false,
          cancelled: false,
          truncated: false,
          sandboxMode: effectiveSandboxMode,
          durationMs: Date.now() - startedAt,
          output: `Command "${inspected.program}" is not installed or not on PATH.`,
        }
      }
      throw err
    } finally {
      await rm(sandboxDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  return { inspectCommand, execute }
}
