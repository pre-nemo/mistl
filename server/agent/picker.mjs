import { execFile } from "node:child_process"
import { win32 } from "node:path"

// Only static dialog programs run on the host. A folder name travels back over
// stdout, never into a command. The workspace layer must still authorize it.
const windowsDialog = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()
$picker = [System.Windows.Forms.FolderBrowserDialog]::new()
$owner = [System.Windows.Forms.Form]::new()
try {
  $owner.ShowInTaskbar = $false
  $owner.Opacity = 0
  $owner.TopMost = $true
  $owner.Show()
  $picker.Description = 'Choose a workspace for Mistl'
  $picker.ShowNewFolderButton = $false
  if ($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($picker.SelectedPath)
    [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
  }
} finally {
  $picker.Dispose()
  $owner.Dispose()
}
`

const macDialog = `
try
  set chosenFolder to choose folder with prompt "Choose a workspace for Mistl"
  return POSIX path of chosenFolder
on error number -128
  return ""
end try
`

function pickerError(code, message) {
  return Object.assign(new Error(message), { code })
}

function unavailable() {
  return pickerError(
    "PICKER_UNAVAILABLE",
    "Can’t open the folder picker. Enter the folder path instead.",
  )
}

function command(platform) {
  if (platform === "win32") {
    const root = process.env.SystemRoot || "C:\\Windows"
    return [
      win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", windowsDialog],
    ]
  }
  if (platform === "darwin") return ["/usr/bin/osascript", ["-e", macDialog]]
  if (platform === "linux")
    return [
      "/usr/bin/zenity",
      ["--file-selection", "--directory", "--title=Choose a workspace for Mistl"],
    ]
  throw unavailable()
}

function selection(platform, stdout) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(stdout)
  // Unix dialogs append one newline. Trimming whitespace could silently
  // select a different existing directory.
  const path = platform === "win32" ? text : text.replace(/\n$/, "")
  if (!path) return null
  const absolute = platform === "win32" ? /^[a-z]:[\\/]/i.test(path) : /^\/(?!\/)/.test(path)
  if (!absolute || /[\x00-\x1f\x7f]/.test(path)) throw unavailable()
  return path
}

export function createFolderPicker(platform = process.platform, launch = execFile) {
  // One shared host desktop, even when several browser tabs are connected.
  let busy = false
  return async function pickFolder(signal) {
    if (signal?.aborted) return null
    if (busy) throw pickerError("PICKER_BUSY", "A folder picker is already open on your computer.")
    const [program, args] = command(platform)
    busy = true
    let child
    const stop = () => {
      if (!child.killed) child.kill("SIGKILL")
    }
    try {
      const stdout = await new Promise((resolve, reject) => {
        child = launch(
          program,
          args,
          {
            shell: false,
            windowsHide: true,
            encoding: "buffer",
            maxBuffer: 128 * 1024,
            timeout: 120_000,
            killSignal: "SIGKILL",
          },
          (error, output, stderr) => {
            if (error) {
              if (platform === "linux" && !error.killed && error.code === 1 && !stderr?.length)
                return resolve(null)
              return reject(error)
            }
            resolve(output)
          },
        )
        // Wait for process close before unlocking, including on cancellation.
        signal?.addEventListener("abort", stop, { once: true })
        process.once("exit", stop)
      })
      return signal?.aborted || stdout === null ? null : selection(platform, stdout)
    } catch (error) {
      if (signal?.aborted) return null
      if (error.killed)
        throw pickerError("PICKER_TIMEOUT", "The folder picker timed out. Choose a folder again.")
      throw unavailable()
    } finally {
      signal?.removeEventListener("abort", stop)
      process.off("exit", stop)
      busy = false
    }
  }
}

export const pickFolder = createFolderPicker()
