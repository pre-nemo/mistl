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

## Google Colab

For direct sign-in, configure a Google desktop OAuth client with access to the Colab scope. Save these values in a private `.env.local` beside `package.json` and restart Mistl. You can also set them as environment variables.

```dotenv
EMBER_COLAB_CLIENT_ID=
EMBER_COLAB_CLIENT_SECRET=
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
- **GGUF files** — Opening a model reads up to 128 KiB of the first file. Run can extend that check to a total of 12 MiB to inspect the template, architecture and tensor types. Mistl skips helper files such as projectors, draft models and DStrix, and blocks known unsupported compression. If the check reaches its limit, you can choose another version or explicitly try the file. Loading can still fail because of file damage, runtime dependencies or actual free memory.
- **Find other versions** — Checks up to five related Hugging Face repositories against your selected Colab GPU at the default context size, favoring original weights and the largest estimated fit.
- **No silent downgrades** — Original weights default to **16-bit** on CUDA; opt into **4-bit** under **Options**. Mistl never silently lowers precision, shortens context, or swaps files to make a model fit.

---

## Local Compute

### Managed Python runner

Install once in the project folder. For NVIDIA acceleration, use a CUDA-enabled PyTorch build; otherwise Mistl falls back to CPU. Set `EMBER_PYTHON` before starting Vite if you use a custom interpreter.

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
- **Live breakdown** — Shows **Input** (selected history, attached text, instructions), **Reply space**, and **Free** space as you type. Use **Count on Colab** to tokenize your draft on the connected runtime without generating a reply.
- **History & replies** — Limit recent turns or reply length without deleting older messages. Use **Reload model** to apply a new context allocation on the same device.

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
