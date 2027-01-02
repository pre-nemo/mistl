"""Mistl worker running inside a Google Colab Jupyter kernel.

Uploaded alongside mistl_inference.py and mistl_engines.py over Colab's official
Jupyter Contents API. Emits structured JSON lines on stdout for Mistl's local
bridge and exposes a loopback-only control endpoint inside the Colab VM so a
second lightweight kernel can trigger clean generation stops and read live
inference metrics even while tokens are streaming.
"""
import gc
import json
import os
import re
import shutil
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import find_spec
from importlib.metadata import version
from threading import Event, Lock, Thread

CONTROL_PORT = 18492
_MODEL = None
_MODEL_ID = None
_PLAN = None
_ACTIVE_STOP = None
_REQUEST_ID = None
_CANCELLED_ID = None
_CONTROL_SERVER = None
_LOCK = Lock()
_METRICS = {
    "modelLoaded": False,
    "modelId": None,
    "device": None,
    "tokensPerSec": None,
    "ttftMs": None,
    "generatedTokens": 0,
    "totalReplies": 0,
    "generating": False,
}


def emit(prefix, payload):
    print(f"{prefix} {json.dumps(payload, ensure_ascii=False)}", flush=True)


def _redact(text):
    return re.sub(r"hf_[A-Za-z0-9]{10,}", "hf_[redacted]", str(text))


class _ControlHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        if self.path == "/metrics":
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(_METRICS).encode())
            except (BrokenPipeError, ConnectionResetError):
                # A cancelled stats poll has no bearing on model loading.
                pass
            return
        self.send_error(404)

    def do_POST(self):
        if self.path == "/stop":
            size = int(self.headers.get("Content-Length", "0"))
            if size != 36:
                self.send_error(400)
                return
            cancel_reply(self.rfile.read(size).decode("ascii"))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"stopped":true}')
            return
        self.send_error(404)


def cancel_reply(request_id):
    global _CANCELLED_ID
    # Stop may reach the monitor before the model kernel sees execute_request.
    with _LOCK:
        _CANCELLED_ID = request_id
        if _REQUEST_ID == request_id and _ACTIVE_STOP is not None:
            _ACTIVE_STOP.set()


def ensure_control_server():
    global _CONTROL_SERVER
    if _CONTROL_SERVER is not None:
        return
    try:
        ThreadingHTTPServer.allow_reuse_address = True
        srv = ThreadingHTTPServer(("127.0.0.1", CONTROL_PORT), _ControlHandler)
        Thread(target=srv.serve_forever, daemon=True).start()
        _CONTROL_SERVER = srv
    except OSError:
        pass


def _run_pip(args, label):
    emit("MISTL_EVENT", {"phase": "setup", "detail": label})
    env = dict(os.environ)
    env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
    proc = subprocess.Popen(
        [sys.executable, "-m", "pip", "install", "--progress-bar", "off", *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
        env=env,
    )
    tail = []
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = _redact(raw.strip())
        if not line:
            continue
        tail.append(line)
        if len(tail) > 25:
            tail.pop(0)
        if any(k in line.lower() for k in ("collecting", "downloading", "installing", "building", "successfully", "error")):
            emit("MISTL_LOG", {"line": line[:240]})
    code = proc.wait()
    if code != 0:
        raise RuntimeError(f"Package setup failed ({label}): " + (tail[-1] if tail else f"exit {code}"))


def ensure_dependencies(plan):
    import mistl_engines
    loader = mistl_engines.engine_for(plan)
    if loader == "MLX LM":
        raise RuntimeError("MLX needs Apple silicon. Select another version for Colab.")
    if plan.get("fp8Activations"):
        os.environ["VLLM_STRICT_QUANT_SCHEME"] = "1"
    # Installing vLLM may replace torch. Don't import the old torch into this kernel first.
    if loader == "vLLM" and not find_spec("vllm"):
        _run_pip(["vllm"], "Installing vLLM…")
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("No CUDA GPU detected in this Colab runtime.")
    fmt = plan.get("format", "")
    four_bit = bool(plan.get("fourBit", False))
    if fmt == "exl3" and torch.cuda.get_device_capability()[0] < 8:
        raise RuntimeError("EXL3 needs a newer GPU. Choose an L4 or A100.")
    if plan.get("fp8Activations") and torch.cuda.get_device_capability() < (8, 9):
        raise RuntimeError("This FP8 model needs native FP8 support.")
    available = torch.cuda.get_device_properties(0).total_memory
    if plan.get("weightBytes", 0) > available:
        raise RuntimeError("Not enough GPU memory for these weights. Choose a larger GPU.")
    if plan.get("minimumBytes", 0) > available:
        raise RuntimeError("Not enough GPU memory for this context. Use a smaller context or a larger GPU.")

    base = ("huggingface_hub",) if fmt == "gguf" else ("transformers", "safetensors", "accelerate", "huggingface_hub")
    need_base = [p for p in base if not find_spec(p)]
    target = plan.get("transformersVersion") if loader == "Transformers" else None
    if target not in (None, "4.57.6", "5.27.1"):
        raise RuntimeError("Unsupported Transformers version.")
    if loader == "Transformers" and "transformers" not in need_base:
        current = tuple(int(n) for n in re.findall(r"\d+",version("transformers"))[:3])
        if (target == "4.57.6" and current != (4, 57, 6)) or current < (
            (5, 27, 1) if target == "5.27.1" else (4, 57)
        ) or current >= (6, 0):
            need_base.append("transformers")
    if need_base:
        requirement = "transformers==" + target if target else "transformers>=4.57,<6"
        _run_pip([requirement if p == "transformers" else p for p in need_base],
                 "Installing model dependencies…")

    if (four_bit or fmt == "bitsandbytes") and not find_spec("bitsandbytes"):
        _run_pip(["bitsandbytes"], "Installing bitsandbytes (4-bit)…")

    if fmt == "gguf" and (not find_spec("llama_cpp") or version("llama-cpp-python") != "0.3.37"):
        cuda = tuple(map(int, (torch.version.cuda or "0.0").split(".")[:2]))
        cap = torch.cuda.get_device_capability()
        if cuda >= (13, 0) or (cuda >= (12, 4) and cap[0] < 10):
            wheel = "cu130" if cuda >= (13, 0) else "cu124"
            _run_pip(
                [
                    "llama-cpp-python==0.3.37",
                    "--only-binary=llama-cpp-python",
                    "--extra-index-url",
                    f"https://abetlen.github.io/llama-cpp-python/whl/{wheel}",
                ],
                "Installing llama.cpp CUDA…",
            )
        else:
            arch = f"{cap[0]}{cap[1]}"
            os.environ["CMAKE_ARGS"] = f"-DGGML_CUDA=on -DCMAKE_CUDA_ARCHITECTURES={arch}"
            _run_pip(["llama-cpp-python==0.3.37", "--no-binary=llama-cpp-python", "--no-cache-dir"], "Building llama.cpp for GPU…")

    if fmt == "exl2" and not find_spec("exllamav2"):
        _run_pip(["ninja", "exllamav2==0.3.2"], "Installing ExLlamaV2…")
    if fmt == "exl3" and not find_spec("exllamav3"):
        _run_pip(["ninja", "exllamav3==1.7.5"], "Installing ExLlamaV3…")


def _install_progress_hook():
    try:
        from tqdm.auto import tqdm as BaseTqdm
        import huggingface_hub.utils as hf_utils
    except Exception:
        return lambda: None

    state = {"last": 0.0}

    class MistlTqdm(BaseTqdm):
        def __init__(self, *args, **kwargs):
            kwargs["disable"] = False
            super().__init__(*args, **kwargs)
            self._t0 = time.monotonic()

        def display(self, *args, **kwargs):
            pass

        def update(self, n=1):
            res = super().update(n)
            now = time.monotonic()
            total = self.total if isinstance(self.total, (int, float)) and self.total > 0 else None
            # Only report byte-scale file transfers (> 1 MiB) so tiny json/tokenizer files don't flicker.
            if total and total >= 1_000_000 and (now - state["last"] >= 0.25 or self.n >= total):
                state["last"] = now
                elapsed = max(0.05, now - self._t0)
                emit(
                    "MISTL_EVENT",
                    {
                        "phase": "downloading",
                        "file": (self.desc or "").strip()[:120],
                        "downloadedBytes": int(self.n),
                        "totalBytes": int(total),
                        "speedBps": int(self.n / elapsed),
                    },
                )
            return res

    orig = getattr(hf_utils, "tqdm", None)
    if orig is not None:
        hf_utils.tqdm = MistlTqdm
    try:
        import huggingface_hub.file_download as fd
        orig_fd = getattr(fd, "tqdm", None)
        if orig_fd is not None:
            fd.tqdm = MistlTqdm
    except Exception:
        orig_fd = None

    def restore():
        if orig is not None:
            hf_utils.tqdm = orig
        if orig_fd is not None:
            try:
                import huggingface_hub.file_download as fd
                fd.tqdm = orig_fd
            except Exception:
                pass

    return restore


def load_model(model_id, plan, hf_token=""):
    global _MODEL, _MODEL_ID, _PLAN
    ensure_control_server()

    # Release any previously loaded model cleanly before allocating VRAM for the next one.
    if _MODEL is not None:
        _MODEL = None
        _METRICS["modelLoaded"] = False
        gc.collect()
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    emit("MISTL_EVENT", {"phase": "setup", "detail": "Preparing " + plan.get("engine", "model") + "…"})
    ensure_dependencies(plan)

    import torch
    import mistl_engines

    gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CPU"
    emit("MISTL_EVENT", {"phase": "downloading", "detail": f"Preparing {model_id.split('/')[-1]}…", "gpuName": gpu_name})

    prev_token = os.environ.get("HF_TOKEN")
    if hf_token:
        os.environ["HF_TOKEN"] = hf_token

    restore_tqdm = _install_progress_hook()

    def on_progress(stage):
        if stage == "tokenizer":
            emit("MISTL_EVENT", {"phase": "downloading", "detail": "Loading tokenizer…"})
        elif stage == "download":
            emit("MISTL_EVENT", {"phase": "downloading", "detail": "Fetching model files…"})
        elif stage == "weights":
            emit("MISTL_EVENT", {"phase": "loading", "detail": "Loading weights onto GPU…"})

    try:
        kind = plan.get("format", "")
        native = None
        if kind in ("", "bitsandbytes"):
            from mistl_inference import ChatModel
            native = ChatModel
        _MODEL = mistl_engines.load_engine(model_id, plan, native, progress=on_progress, require_gpu=True)
        _MODEL_ID = model_id
        _PLAN = plan
        _METRICS.update(
            modelLoaded=True,
            modelId=model_id,
            device=gpu_name,
            tokensPerSec=None,
            ttftMs=None,
            generatedTokens=0,
            generating=False,
        )
        emit("MISTL_EVENT", {"phase": "ready", "device": gpu_name, "modelId": model_id,
                             "context": _MODEL.context,
                             "capabilities": getattr(_MODEL, "capabilities", None)})
    except Exception as exc:
        detail = _redact(exc)
        low = detail.lower()
        if isinstance(exc, mistl_engines.SetupError):
            msg = detail
        elif "chat template" in low:
            msg = "This model has no chat template. Choose an instruct or chat model."
        elif "out of memory" in low or "cuda error: out of memory" in low:
            msg = "Not enough GPU VRAM. Try 4-bit precision, a smaller model, or a larger Colab GPU."
        elif "gated" in low or "401" in low or "403" in low or "restricted" in low:
            msg = "This model is gated. Request access on Hugging Face and enter your read token."
        elif "trust_remote_code" in low:
            msg = "This model requires custom repository code, which Mistl disables for safety."
        elif "failed to load model from file" in low:
            msg = "Could not load this GGUF with llama.cpp. Choose another version."
        else:
            msg = detail[:280] or "Could not load model on Colab."
        emit("MISTL_ERR", {"error": msg})
        raise
    finally:
        restore_tqdm()
        if hf_token:
            if prev_token is None:
                os.environ.pop("HF_TOKEN", None)
            else:
                os.environ["HF_TOKEN"] = prev_token


def count_tokens(messages):
    import mistl_engines
    emit("MISTL_COUNT", {"tokens": mistl_engines.prompt_size(_MODEL, messages)})


def stream_chat(chat, request_id=None):
    global _ACTIVE_STOP, _REQUEST_ID
    if _MODEL is None:
        emit("MISTL_ERR", {"error": "No model loaded in Colab runtime."})
        return
    stop = Event()
    with _LOCK:
        if request_id and request_id == _CANCELLED_ID:
            emit("MISTL_DONE", {"stopped": True, "generatedTokens": 0})
            return
        _ACTIVE_STOP = stop
        _REQUEST_ID = request_id
    _METRICS["generating"] = True
    t0 = time.monotonic()
    first_at = None
    chunks = 0
    chars = 0
    tok = getattr(_MODEL, "tokenizer", None) or getattr(_MODEL, "template", None)
    full_text = [] if hasattr(tok, "encode") else None
    usage = {}
    last_sent_usage = None
    try:
        import mistl_engines
        for text, display in mistl_engines.ui_chunks(_MODEL, chat, stop, usage):
            if stop.is_set():
                break
            usage_changed = bool(usage) and usage != last_sent_usage
            if isinstance(display, mistl_engines.ToolCallDelta):
                now = time.monotonic()
                if first_at is None:
                    first_at = now
                    _METRICS["ttftMs"] = int((first_at - t0) * 1000)
                payload = {"tc": display["tool_calls"]}
                if usage_changed:
                    last_sent_usage = usage.copy()
                    payload["usage"] = last_sent_usage
                emit("MISTL_CHUNK", payload)
                continue
            if not text and not display:
                continue
            now = time.monotonic()
            if first_at is None:
                first_at = now
                _METRICS["ttftMs"] = int((first_at - t0) * 1000)
            if text:
                chunks += 1
                chars += len(text)
                if full_text is not None and "completion_tokens" not in usage:
                    full_text.append(text)
            if usage_changed:
                last_sent_usage = usage.copy()
                emit("MISTL_CHUNK", {"t": display, "usage": last_sent_usage})
            else:
                emit("MISTL_CHUNK", {"t": display})
            elapsed_decode = max(0.05, now - first_at)
            generated = usage.get("completion_tokens", max(chunks, chars / 4.0))
            _METRICS["tokensPerSec"] = round(generated / elapsed_decode, 1)
        end = time.monotonic()
        exact_tokens = usage.get("completion_tokens")
        if exact_tokens is None and full_text:
            try:
                encoded = tok.encode("".join(full_text), add_special_tokens=False)
                exact_tokens = int(encoded.shape[-1]) if hasattr(encoded, "shape") else len(encoded)
            except Exception:
                exact_tokens = None
        gen_tokens = exact_tokens if exact_tokens is not None else max(chunks, int(round(chars / 4.0)))
        decode_sec = max(0.01, end - (first_at or t0))
        tps = round(gen_tokens / decode_sec, 1) if gen_tokens > 0 else 0.0
        ttft = int((first_at - t0) * 1000) if first_at is not None else None
        _METRICS["tokensPerSec"] = tps
        _METRICS["ttftMs"] = ttft
        _METRICS["generatedTokens"] = gen_tokens
        _METRICS["totalReplies"] = int(_METRICS.get("totalReplies", 0)) + 1
        emit("MISTL_DONE", {
            "usage": usage,
            "finishReason": usage.get("finish_reason") or ("length" if gen_tokens >= int(chat.get("max_tokens") or 10**9) else "stop"),
            "tokensPerSec": tps,
            "ttftMs": ttft,
            "generatedTokens": gen_tokens,
            "elapsedMs": int((end - t0) * 1000),
            "stopped": bool(request_id and request_id == _CANCELLED_ID),
        })
    except Exception as exc:
        emit("MISTL_ERR", {"error": _redact(exc)[:260]})
    finally:
        stop.set()
        with _LOCK:
            _REQUEST_ID = None
            _ACTIVE_STOP = None
        _METRICS["generating"] = False


def collect_stats():
    """Collect real hardware & inference stats. Safe to call from a second kernel."""
    stats = {
        "ts": int(time.time() * 1000),
        "gpuName": None,
        "vramUsed": None,
        "vramTotal": None,
        "gpuUtil": None,
        "gpuTemp": None,
        "gpuPower": None,
        "gpuPowerLimit": None,
        "ramUsed": None,
        "ramTotal": None,
        "diskUsed": None,
        "diskTotal": None,
        "cpuPct": None,
    }
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=3,
        ).strip()
        if out:
            parts = [p.strip() for p in out.splitlines()[0].split(",")]
            if len(parts) >= 7:
                stats["gpuName"] = parts[0]
                stats["vramUsed"] = int(float(parts[1]) * 1024 * 1024)
                stats["vramTotal"] = int(float(parts[2]) * 1024 * 1024)
                stats["gpuUtil"] = int(round(float(parts[3]))) if parts[3] not in ("N/A", "[N/A]", "") else None
                stats["gpuTemp"] = int(round(float(parts[4]))) if parts[4] not in ("N/A", "[N/A]", "") else None
                stats["gpuPower"] = round(float(parts[5]), 1) if parts[5] not in ("N/A", "[N/A]", "") else None
                stats["gpuPowerLimit"] = round(float(parts[6]), 1) if parts[6] not in ("N/A", "[N/A]", "") else None
    except Exception:
        pass

    try:
        mem = {}
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                k, _, rest = line.partition(":")
                if k in ("MemTotal", "MemAvailable"):
                    mem[k] = int(rest.strip().split()[0]) * 1024
        if "MemTotal" in mem and "MemAvailable" in mem:
            stats["ramTotal"] = mem["MemTotal"]
            stats["ramUsed"] = max(0, mem["MemTotal"] - mem["MemAvailable"])
    except Exception:
        pass

    try:
        du = shutil.disk_usage("/")
        stats["diskTotal"] = int(du.total)
        stats["diskUsed"] = int(du.used)
    except Exception:
        pass

    try:
        import psutil
        stats["cpuPct"] = round(float(psutil.cpu_percent(interval=0.1)), 1)
    except Exception:
        pass

    try:
        import urllib.request
        with urllib.request.urlopen(f"http://127.0.0.1:{CONTROL_PORT}/metrics", timeout=0.6) as r:
            metrics = json.loads(r.read().decode())
            stats.update(metrics)
    except Exception:
        pass

    emit("MISTL_STATS", stats)
