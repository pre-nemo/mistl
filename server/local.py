"""Run a Transformers or optional-backend chat model on loopback for Mistl."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
import subprocess
from threading import Event, Lock, Thread
import sys
import os
import time


REPLY = Lock()
METRICS = {
    "tokensPerSec": None,
    "ttftMs": None,
    "generatedTokens": 0,
    "totalReplies": 0,
    "generating": False,
}


def parent_watch():
    # Blocking on stdin during native imports can lock the Windows CRT.
    # Wait on the parent's process handle there, and its pipe on POSIX.
    if os.name == "nt":
        import _winapi
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, os.getppid())
            _winapi.WaitForSingleObject(handle, _winapi.INFINITE)
        finally:
            os._exit(0)
    else:
        os.read(0, 1)
        os._exit(0)


def report(phase, **extra):
    if args.managed:
        print("MISTL " + json.dumps({"phase": phase, **extra}), flush=True)


def collect_local_stats():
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
        "device": getattr(model, "device", None),
        **METRICS,
    }
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            timeout=2,
            stderr=subprocess.DEVNULL,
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
        du = shutil.disk_usage(Path.cwd())
        stats["diskTotal"] = int(du.total)
        stats["diskUsed"] = int(du.used)
    except Exception:
        pass
    try:
        import psutil
        vm = psutil.virtual_memory()
        stats["ramTotal"] = int(vm.total)
        stats["ramUsed"] = int(vm.used)
        stats["cpuPct"] = round(float(psutil.cpu_percent(interval=None)), 1)
    except Exception:
        pass
    return stats


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        if self.path == "/v1/models":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            entry = {"id": name, "context_length": model.context["capacity"],
                     "mistl_context_window": True,
                     "capabilities": getattr(model, "capabilities", None)}
            self.wfile.write(json.dumps({"data": [entry]}).encode())
            return
        if self.path == "/v1/stats":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(collect_local_stats()).encode())
            return
        return self.send_error(404)

    def do_POST(self):
        if self.path not in ("/v1/chat/completions", "/v1/prompt-size"):
            return self.send_error(404)
        if self.headers.get("Origin") or self.headers.get_content_type() != "application/json":
            return self.send_error(403)
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size <= 4 * 1024**2:
            return self.send_error(413)
        chat = json.loads(self.rfile.read(size))
        if chat.get("model") != name:
            return self.send_error(404)
        if not REPLY.acquire(blocking=False):
            return self.send_error(409)
        try:
            if self.path == "/v1/prompt-size":
                try:
                    count = prompt_size(model, chat["messages"])
                except Exception:
                    return self.send_error(422)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"tokens": count}).encode())
                return
            self.stream_reply(chat)
        finally:
            REPLY.release()

    def stream_reply(self, chat):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        stop = Event()
        METRICS["generating"] = True
        t0 = time.monotonic()
        first_at = None
        chunks = 0
        chars = 0
        parts = []
        usage = {}
        last_sent_usage = None
        try:
            for text, display in ui_chunks(model, chat, stop, usage):
                usage_changed = bool(usage) and usage != last_sent_usage
                if isinstance(display, ToolCallDelta):
                    if first_at is None:
                        first_at = time.monotonic()
                        METRICS["ttftMs"] = int((first_at - t0) * 1000)
                    msg_obj = {"choices": [{"delta": {"tool_calls": display["tool_calls"]}}]}
                    if usage_changed:
                        last_sent_usage = usage.copy()
                        msg_obj["usage"] = last_sent_usage
                    self.wfile.write(f"data: {json.dumps(msg_obj)}\n\n".encode())
                    continue
                now = time.monotonic()
                if first_at is None:
                    first_at = now
                    METRICS["ttftMs"] = int((first_at - t0) * 1000)
                if text:
                    chunks += 1
                    chars += len(text)
                    if "completion_tokens" not in usage:
                        parts.append(text)
                elapsed = max(0.05, now - first_at)
                generated = usage.get("completion_tokens", max(chunks, chars / 4.0))
                METRICS["tokensPerSec"] = round(generated / elapsed, 1)
                msg_obj = {"choices": [{"delta": {"content": display}}]}
                if usage_changed:
                    last_sent_usage = usage.copy()
                    msg_obj["usage"] = last_sent_usage
                self.wfile.write(f"data: {json.dumps(msg_obj)}\n\n".encode())
            if usage:
                # Decoders may finish with a special token and no visible text.
                fr = usage.get("finish_reason")
                choices = [{"delta": {}, "finish_reason": fr}] if fr else []
                payload = json.dumps({"choices": choices, "usage": usage})
                self.wfile.write(f"data: {payload}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            end = time.monotonic()
            joined = "".join(parts)
            exact = usage.get("completion_tokens")
            tok = getattr(model, "tokenizer", None) or getattr(model, "template", None)
            if exact is None and tok is not None and hasattr(tok, "encode") and joined:
                try:
                    enc = tok.encode(joined, add_special_tokens=False)
                    exact = int(enc.shape[-1]) if hasattr(enc, "shape") else len(enc)
                except Exception:
                    exact = None
            gen_tokens = exact if exact is not None else max(chunks, int(round(chars / 4.0)))
            decode_sec = max(0.01, end - (first_at or t0))
            METRICS["tokensPerSec"] = round(gen_tokens / decode_sec, 1) if gen_tokens > 0 else 0.0
            METRICS["generatedTokens"] = gen_tokens
            METRICS["totalReplies"] = int(METRICS["totalReplies"]) + 1
        except ConnectionError:
            pass
        except Exception as error:
            print(error, flush=True)
            reason = "Context length exceeded" if "context" in str(error).lower() else "Generation failed"
            self.wfile.write(('data: ' + json.dumps({"error": reason}) + '\n\n').encode())
        finally:
            stop.set()
            METRICS["generating"] = False


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    default = "SmolLM2-135M-Instruct"
    local = Path(".models") / default
    starter = str(local) if (local / "model.safetensors").is_file() else f"HuggingFaceTB/{default}"
    parser.add_argument("model", nargs="?", default=starter, help="Local model folder or Hugging Face model ID")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--managed", action="store_true")
    parser.add_argument("--plan", type=json.loads, default={})
    args = parser.parse_args()
    name = Path(args.model).name
    if args.managed:
        Thread(target=parent_watch, daemon=True).start()
        if Path(args.model).exists():
            raise ValueError("Use a Hub repository ID, not a local directory.")
        name = args.model
        if name == "HuggingFaceTB/SmolLM2-135M-Instruct" and not args.plan.get("format"):
            args.model = starter
        args.port = 0
    from engines import load_engine, prompt_size, SetupError, ToolCallDelta, ui_chunks
    kind = args.plan.get("format", "")
    try:
        native = None
        if kind == "gguf":
            from device import enable_gguf
            enable_gguf()
        if kind in ("", "bitsandbytes"):
            from inference import ChatModel
            native = ChatModel
        model = load_engine(args.model, args.plan, native, progress=report)
    except Exception as exc:
        if not args.managed:
            raise
        detail = str(exc).lower()
        if isinstance(exc, SetupError):
            message = str(exc)
        elif "chat template" in detail:
            message = "This repository has no chat template. Try an instruct model."
        elif "out of memory" in detail or "allocate" in detail:
            message = "Not enough memory. Try a smaller model or use Google Colab GPU."
        elif "gated" in detail or "401" in detail or "403" in detail:
            message = "Accept the model terms and run hf auth login with an approved account."
        elif "trust_remote_code" in detail or "architecture" in detail:
            message = "This model needs another runtime. Custom model code is disabled."
        elif isinstance(exc, ImportError):
            message = "Install the required engine packages and check your Python environment."
        elif kind == "gguf":
            message = "Couldn’t load this GGUF. Check disk space and update llama.cpp, or choose another file."
        else:
            message = "Couldn’t load the model. Check your network, disk space and model format."
        report("failed", error=message)
        sys.exit(1)
    with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as httpd:
        report("ready", port=httpd.server_port, device=model.device, context=model.context,
               capabilities=getattr(model, "capabilities", None))
        print(f"{name} on {model.device} at http://127.0.0.1:{httpd.server_port}/v1", flush=True)
        httpd.serve_forever()
