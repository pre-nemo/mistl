import { gzipSync } from "node:zlib"
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

// Package the same client into a portable notebook. No public tunnel, runtime
// asset server or user credentials are needed by the notebook.
export async function page() {
  const result = await build({
    configFile: false,
    logLevel: "error",
    plugins: [react(), tailwindcss()],
    resolve: { alias: { "@": resolve("src") } },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      cssCodeSplit: false,
      lib: { entry: "src/main.tsx", formats: ["iife"], name: "Mistl" },
    },
  })
  const output = (Array.isArray(result) ? result[0] : result).output
  const js = output.find((o) => o.type === "chunk").code
  const css = output.find((o) => o.fileName.endsWith(".css")).source
  return `<!DOCTYPE html><html class="dark" lang="en"><meta charset="utf-8"><title>Mistl</title><style>${css}</style><body><div id="root"></div><script>window.emberContext=__CONTEXT__;window.emberModel=__MODEL_ID__;</script><script>${js.replace(/<\/script/gi, "<\\/script")}</script></body></html>`
}

function cell(source, cell_type = "code") {
  return {
    cell_type,
    metadata: {},
    source: source.trim().split(/(?<=\n)/),
    ...(cell_type === "code" ? { execution_count: null, outputs: [] } : {}),
  }
}
export async function notebook() {
  const bundle = gzipSync(await page()).toString("base64")
  const inference = await readFile("server/inference.py", "utf8")
  const engines = await readFile("server/engines.py", "utf8")
  const widget = await readFile("notebook/widget.py", "utf8")
  const cells = [
    cell(
      `# Mistl
Enable **GPU** and **Internet**, then **Run all**. The model downloads to this runtime. Chat in the output below. History lasts until you close or refresh the widget.`,
      "markdown",
    ),
    cell(`%pip -q install "anywidget>=0.9,<1" "transformers>=4.57,<6" safetensors accelerate`),
    cell(`MODEL_ID = "Qwen/Qwen2.5-1.5B-Instruct"  # Public chat model or local folder
FOUR_BIT = False
PLAN = {}
${inference}
${engines}
if not torch.cuda.is_available():
    raise RuntimeError("Choose a GPU accelerator in notebook settings, then Run all.")
PLAN["fourBit"] = FOUR_BIT
chat_model = load_engine(MODEL_ID, PLAN, ChatModel, notebook=True)
print("Ready on", torch.cuda.get_device_name(0))`),
    cell(`# Embedded client (compressed HTML, CSS and JS)
bundle = "${bundle}"`),
    cell(`${widget}
mistl = Mistl(chat_model, MODEL_ID, bundle)
display(mistl)`),
    cell("**Widget unavailable?** Set a prompt and rerun this optional cell.", "markdown"),
    cell(`prompt = ""
if prompt.strip():
    request = {"messages": [{"role": "user", "content": prompt}], "temperature": 0.7, "max_tokens": 1024}
    for part in chat_model.stream(request, Event()):
        print(part, end="", flush=True)`),
  ]
  return JSON.stringify({
    nbformat: 4,
    nbformat_minor: 4,
    metadata: {
      accelerator: "GPU",
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
    },
    cells,
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--stdout")) process.stdout.write(await notebook())
  else await writeFile("dist/Mistl.ipynb", await notebook())
}
