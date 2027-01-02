import { randomUUID } from "node:crypto"

function exactKeys(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

// Trusted definitions supply the policy, the preview, and the implementation.
// The adapter can only select a tool and supply its declared arguments.
export function createRegistry(definitions) {
  const tools = new Map()
  for (const tool of definitions) {
    if (tools.has(tool.name) || !["read", "review"].includes(tool.permission))
      throw Error("Invalid tool registration.")
    tools.set(tool.name, tool)
  }

  return function prepare(raw) {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 4096) return null
    let call
    try {
      call = JSON.parse(raw)
    } catch {
      return null
    }
    // JSON.parse keeps only the last occurrence of duplicate keys. This
    // protocol uses flat scalar arguments, so count separators outside strings
    // and reject ambiguous requests before resolving a tool.
    const fields = raw.match(/"(?:\\.|[^"\\])*"|:/g)?.filter((token) => token === ":").length
    if (fields === 1 && exactKeys(call, ["done"]) && call.done === true) return { done: true }
    if (!exactKeys(call, ["tool", "arguments"])) return null
    const tool = tools.get(call.tool)
    if (!tool || fields !== 2 + tool.keys.length || !exactKeys(call.arguments, tool.keys))
      return null
    const args = Object.freeze(call.arguments)
    if (!tool.validate(args)) return null

    const id = randomUUID()
    const proposal = tool.permission === "review" ? { ...tool.preview(args), id } : undefined
    let used = false
    return {
      id,
      name: tool.name,
      label: typeof tool.label === "function" ? tool.label(args) : tool.label,
      fingerprint: JSON.stringify([tool.name, ...tool.keys.map((key) => args[key])]),
      proposal,
      execute(signal, approvalId) {
        signal.throwIfAborted()
        if (used || (proposal && approvalId !== id)) throw Error("Invalid operation.")
        used = true
        const value = tool.execute(args)
        if (!tool.validResult(value) || Buffer.byteLength(JSON.stringify(value)) > 4096)
          throw Error("Incomplete tool result.")
        return { name: tool.name, value }
      },
    }
  }
}

// A fresh fixture per task. No operating system paths or workspace handles
// enter the simulation, even when the user has selected a folder in Mistl.
export function createPortfolio() {
  const files = new Map([
    ["index.html", "<h1>My portfolio</h1>"],
    ["styles.css", "h1 { font-size: 2rem; }"],
    ["script.js", ""],
  ])
  return createRegistry([
    {
      name: "list_files",
      permission: "read",
      keys: [],
      validate: () => true,
      execute: () => [...files.keys()],
      validResult: (names) => names.length === files.size && names.every((name) => files.has(name)),
      label: "Found 3 sample files",
    },
    {
      name: "read_file",
      permission: "read",
      keys: ["path"],
      validate: ({ path }) => files.has(path),
      execute: ({ path }) => ({ path, text: files.get(path) }),
      validResult: ({ path, text }) => typeof text === "string" && files.get(path) === text,
      label: ({ path }) => "Read " + path,
    },
    {
      name: "edit_file",
      permission: "review",
      keys: ["path", "before", "after"],
      validate: ({ path, before, after }) =>
        path === "index.html" &&
        before === "<h1>My portfolio</h1>" &&
        before === files.get(path) &&
        after === "<h1>Selected work</h1>",
      preview: ({ path, before, after }) => ({ path, before, after }),
      execute({ path, before, after }) {
        if (files.get(path) !== before) throw Error("The sample changed.")
        files.set(path, after)
        return { path, updated: files.get(path) === after }
      },
      validResult: (value) => value.updated === true,
      label: "Updated index.html in the sample",
    },
  ])
}
