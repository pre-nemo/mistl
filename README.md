<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/banner-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/banner-light.png" />
    <img src="./docs/banner-dark.png" alt="Mistl — Pick a model. Choose your compute." width="100%" />
  </picture>
</p>

<p align="center">
  <strong>Open-weight models, without the setup maze.</strong><br />
  Browse Hugging Face, run on your computer or your Google Colab GPU, and chat in one quiet interface.
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#google-colab">Google Colab</a> &nbsp;·&nbsp;
  <a href="#local-compute">Local Compute</a> &nbsp;·&nbsp;
  <a href="#models--engines">Models &amp; Engines</a> &nbsp;·&nbsp;
  <a href="#context-window">Context Window</a> &nbsp;·&nbsp;
  <a href="#privacy--controls">Privacy &amp; Controls</a> &nbsp;·&nbsp;
  <a href="#verify">Verify</a>
</p>

---

## Quick Start

Requires **Node 22.13+**.

```sh
npm ci
npm run dev
```

Open the localhost URL shown in your terminal, then select **Model library** in the sidebar or model menu. Choose a starter pick, search Hugging Face, or paste any repository link such as `https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct`.

| Compute | How to start |
| --- | --- |
| **Google Colab GPU** | [Configure sign-in](#google-colab), then **Connect GPU → Google Colab → Sign in with Google**, choose an eligible GPU, pick a model, and click **Run** |
| **This computer** | Install the optional Python packages below once, then choose **Local → Run locally** |
| **Ollama or LM Studio** | Start your local server with a chat model, then pick its preset under **Connect GPU → Local** |

---

## Workspaces & Autonomous Agent

In the sidebar, use **Workspaces → +** to choose a local folder or enter its full path on the computer running Mistl. Start multiple chats under the same folder and use **Search chats** to find them by workspace name. Removing a workspace keeps your files untouched and moves its conversations into regular history.

Mistl saves the folder location, identity, name and preferred model in this browser. Open the menu above the composer to change or forget the saved model, start another chat, or disconnect. **Disconnect folder** forgets the folder location and opens a regular chat with your draft; choose **Reconnect folder** and pick the original folder to restore access.

### Autonomous tasks, review & undo

When a workspace is connected, the model uses authorized tools directly to inspect your project, read relevant files, propose edits, create files or folders, run optional terminal commands, and verify changes against disk before reporting completion:

- **Permissions** — Open the shield menu in the composer to configure **File changes** (`Read only`, `Ask first`, `Allow edits`), **Terminal** (`Off`, `Ask first`, `Allow safe commands`), and **Web search** (`Off`, `Ask first`, `Allow`). Approvals are bound to the exact operation, workspace, and file revision.
- **No artificial checkpoints** — Agent tasks run without hardcoded step, time, or task-token checkpoints. Loop/invalid-call guards and physical context-window compaction still protect against broken runs.
- **Diff review & undo** — Click **Review changes** or any changed file row to open the right-side diff drawer with unified/split views, syntax highlighting, inline character diffs, and an adaptive file switcher (single-row tabs for 2–4 files, dropdown + pager for 5+ files or narrow screens). Repeated edits to the same file are grouped into one net diff. **Undo file** and **Undo task** restore exact bytes when files haven't been modified externally.
- **Activity & timing** — Expand the activity summary to inspect real operations and optional **Technical details**. Live and completed **Worked for** / **Thought for** durations track active model time (excluding time spent waiting for approvals).
- **Background execution & reload recovery** — Switch between chats, workspaces, Settings, or Model library without interrupting running tasks. Server-run tasks (Workspace and Chat + Web) and active thread state persist across page reloads. Direct Chat with Web set to **Off** still streams through the browser request.
- **Rich output** — Responses render syntax-highlighted code blocks with language icons, copy, and wrap controls, plus inline and display math via KaTeX.

### Web search & citations

Web search supports four providers configured in `~/.mistl/search-config.json` (or via Settings): **Tavily**, **Brave Search**, self-hosted **SearXNG**, and **builtin** (default, no API key required). The default `builtin` provider tries DuckDuckGo first and falls back to public feeds/APIs (Google News RSS, GDELT, Wikipedia, Hacker News, MDN, Stack Overflow, GitHub, npm, and `endoflife.date`) when DuckDuckGo challenges requests with a CAPTCHA. For reliable open-web search across all languages and niche topics, configure Tavily, Brave, or a SearXNG instance.

### Security & model compatibility

Hidden files, `.gitignore`/`.mistlignore` matches, symlinks, hard links, and common credential/secret paths are blocked from workspace access. Terminal commands run with workspace scoping, environment sanitization, secret redaction, command preview, and explicit approval rules. Model tool-calling uses native function-calling templates first, falling back to grammar-constrained or structured/XML protocols when supported; reliability varies by model family and size.

### Agent preview in regular chats

Open **Agent** in the chat composer on localhost (or the folder icon on narrow screens) to preview workspace inspection or a sample edit without a model, tokens, or a GPU.

- **Sample task → Run sample** walks through an in-memory edit review.
- **Workspace → Choose folder** counts eligible project files and subfolders honoring `.gitignore` and `.mistlignore`.

The standalone notebook does not include the local Workspace Agent or Agent preview.

## Google Colab

For direct sign-in, configure a Google desktop OAuth client with access to the Colab scope. Save these values in a private `.env.local` beside `package.json` and restart Mistl. You can also set them as environment variables.

```dotenv
MISTL_COLAB_CLIENT_ID=
MISTL_COLAB_CLIENT_SECRET=
```

Keep this file out of Git. Never prefix these variables with `VITE_`. Local chat and the portable notebook work without these credentials.

Mistl allocates a Colab GPU only when you press **Run** and opens chat as soon as the model is ready. Open **Runtime** in the header at any time to check live VRAM, utilization, temperature, RAM, disk, reply speed, and Compute Units.

- **Auto-release by default** — New Colab launches default to **10 minutes** of inactivity (adjustable to 5, 10, or 30 minutes, or **Keep running**). The timer starts once ready, resets while you type, and pauses during generation. Opening Runtime or polling stats does not extend it.
- **Stop reply vs. Release GPU** — Stopping a reply keeps the GPU warm. **Release GPU** shuts down the Colab runtime and stops compute-unit usage.
- **Closing the tab** — Leaves the inactivity timer running while the local Mistl server is up. Release the GPU before stopping that server or putting your computer to sleep. If a release cannot be confirmed, check your active sessions in Colab.
- **Safe retries** — Mistl can retry connections or failed transfers on the same runtime, and never automatically resends a submitted prompt.

### Preflight checks before you run

- **Memory breakdown** — Open the memory bar to see engine, weights, runtime reserve, and estimated KV cache. Switching GPU or context recalculates locally before anything is allocated.
- **Compatibility checks** — Mistl checks the selected revision and weight files before requesting a Colab GPU. It checks chat templates, missing shards, known engine limitations and GPU requirements. For Transformers it checks the native model type and weight index. Colab-specific engine checks leave local installations available.
- **GGUF files** — Opening a model reads up to 128 KiB of its first file. Run can inspect up to 12 MiB, or 16 MiB for large tokenizers, to check the template, architecture and tensor types. Mistl skips helper files and blocks known unsupported compression. If the check reaches its limit, you can choose another version or explicitly try the file.
- **Repeat launches** — Mistl keeps up to 64 completed public GGUF checks for 30 days in `gguf-checks.json` in the app data folder. Reuse requires a matching revision, file path, size, Hugging Face file hash and header prefix. Mistl rechecks GPU fit and engine support on every launch. Private, gated and token-authenticated checks stay out of this disk cache.
- **Interrupted checks** — If a public GGUF transfer times out, choose **Try again** within two minutes. Mistl can resume the last interrupted check in the same server session after matching the file. The partial data stays in memory and cannot authorize a GPU request.
- **Find other versions** — Checks up to five related Hugging Face repositories against your selected Colab GPU at the default context size, favoring original weights and the largest estimated fit.
- **No silent downgrades** — Original weights default to **16-bit** on CUDA; opt into **4-bit** under **Options**. Mistl never silently lowers precision, shortens context, or swaps files to make a model fit.

---

## Local Compute

### Managed Python runner

Install once in the project folder. For NVIDIA acceleration, use a CUDA-enabled PyTorch build; otherwise Mistl falls back to CPU. Set `MISTL_PYTHON` before starting Vite if you use a custom interpreter.

```sh
python -m pip install -r server/requirements.txt
```

- **Package probe** — The library checks your local Python environment and displays a copyable install command when an engine is missing. Use a separate environment for engines that require specific PyTorch versions (especially vLLM). Select **Check again** to refresh.
- **GGUF on CPU / Windows** — Run `python server/setup_gguf.py` to test a prebuilt wheel in `.models` and fall back to a local C++ build if needed (requires Visual Studio Desktop C++ and CMake on Windows). For GPU offload, install a matching CUDA build of `llama-cpp-python`.
- **Lifecycle** — **Run locally** starts one managed Python process on a loopback port and reuses `.models/SmolLM2-135M-Instruct` for the starter. Stop it from **Runtime** or shut down Vite to release memory.

### Manual server, Ollama & LM Studio

Run Mistl's standalone server on port `8080` in a second terminal:

```sh
npm run model
# or pass a local folder or Hugging Face model ID:
npm run model -- Qwen/Qwen2.5-1.5B-Instruct
```

Then connect via **Connect GPU → Local** (presets included for **Mistl**, **Ollama**, and **LM Studio**). Any localhost server providing `GET /v1/models` and `POST /v1/chat/completions` with OpenAI-style SSE or JSON text replies works.

---

## Models & Engines

**Picks** is a curated snapshot; search, filters, and live sorting query the public Hugging Face catalog directly. Bookmarks are stored in your browser and never download weights.

| Weight Format | Inference Engine | Where It Runs |
| --- | --- | --- |
| Original chat Safetensors | Transformers | Local CPU, Local CUDA, or Colab |
| Supported Gemma 3 & Qwen conditional checkpoints | Transformers (text chat only) | Local or Colab |
| On-load 4-bit NF4 & prepacked bitsandbytes | Transformers + bitsandbytes | CUDA (Local or Colab) |
| GGUF (with embedded chat template) | llama.cpp | CPU, Local CUDA, or Colab |
| AWQ, GPTQ, FP8, compressed-tensors | vLLM | Linux CUDA or Colab |
| EXL2, EXL3 | ExLlamaV2 / V3 | CUDA with build tools (Ampere+ for EXL3) |
| MLX | MLX LM | Local Apple silicon |

- **Format-aware pickers** — GGUF repos group complete numbered splits and start with `Q4_K_M` when available; paste a `/blob/main/…gguf` link to preselect a specific file. EXL repos let you pick bits-per-weight (`bpw`) branches and pin the exact commit.
- **Restricted models** — Request access on the model card first. For Colab, enter an approved Hugging Face read token (verified on Run, kept in memory only, never cached). Locally, run `hf auth login`.
- **Memory estimates** — Adds 10% to weight size plus a 1.5 GiB GPU (or 1 GiB CPU) reserve, plus dense-attention KV cache (`layers × KV heads × (key + value width) × element bytes × tokens`) when known. Repository Python code (`trust_remote_code`) is always disabled.

---

## Context Window

Click the **context ring** beside the composer, open **Settings → Responses → Context window**, or set **Options → Context window** before launching. Preferences are saved per model in this browser.

- **Auto sizing** — Dynamic engines use the detected model limit (planning up to 8,192 tokens by default). Up-front engines (GGUF, ExLlama, vLLM) start at `min(8192, model limit)`, or `4096` if metadata is missing.
- **Live usage** — The ring tracks chat input and the current reply, including reasoning. The popup shows the remaining space and the separate reply limit. Unused reply space stays free. Counts come from the runtime when available. Estimates are marked with ≈ or **Estimated**.
- **Next message** — The last reply stays visible until you start drafting. Switch to **Next message** to preview the next input, which excludes prior reasoning. **Count on Colab** sends your draft and selected history to the connected tokenizer without generating a reply.
- **Adjust limits** — Change window size, reply length and recent turns without deleting older messages. **Reload model** applies a new allocation on the same device when required.

---

## Privacy & Controls

On a new chat, **Miso** looks toward your pointer. Drag to turn, or tap to say hi. Hover over Miso to reveal the palette, or use **Settings → Appearance → Mascot** to change the shape and color or hide Miso. **Reduce motion** keeps a still expression on tap. The animation runs in your browser and makes no model requests.

- **Localhost-only bridge** — The Node bridge accepts same-origin requests on `localhost` / `127.0.0.1` only.
- **Local storage** — Chat history, bookmarks, and preferences stay in browser storage. Temporary chats skip saved history. Export or clear chats anytime in **Settings → Data**.
- **Attachments** — Attach a UTF-8 text or code file up to **128 KiB** via the paperclip or drag-and-drop.
- **Dictation** — Uses your browser's built-in speech service when enabled.

| Shortcut | Action |
| --- | --- |
| `Enter` | Send message (`Shift + Enter` adds a new line) |
| `Esc` | Stop current reply |
| `Ctrl / Cmd + K` | Search chat history (or focus search in Model library) |
| `Ctrl / Cmd + Shift + O` | Start a new chat |

<details>
<summary>Portable GPU notebook fallback</summary>

`npm run build` also generates `dist/Mistl.ipynb` — a self-contained Jupyter widget bundle with no tunnel or embedded tokens. Upload it to [Colab](https://colab.research.google.com/) or a CUDA PyTorch Jupyter host, enable GPU, and **Run all** to chat inside the notebook output. Follow the [Colab runtime rules](https://research.google.com/colaboratory/faq.html).

</details>

---

## Verify

Run `npm run build` to check TypeScript and build the web app and portable notebook. Run `npm run preview` to try the production build locally.
