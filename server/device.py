"""Probe the same interpreter and optional backends as the managed worker."""
import json
from importlib.util import find_spec
from pathlib import Path
import platform
import sys


def enable_gguf():
    for folder in ("gguf-avx2", "gguf-python"):
        path = Path(__file__).resolve().parents[1] / ".models" / folder
        sys.path.append(str(path))


def device():
    enable_gguf()
    names = ("torch", "transformers", "safetensors", "huggingface_hub", "bitsandbytes",
             "accelerate", "vllm", "exllamav2", "exllamav3", "mlx_lm", "llama_cpp")
    packages = [name for name in names if find_spec(name)]
    hardware = {
        "packages": packages, "system": sys.platform, "apple": sys.platform == "darwin" and platform.machine() == "arm64",
        "kind": "cpu", "name": "CPU", "ggufGpu": False,
    }
    if "llama_cpp" in packages:
        try:
            from llama_cpp import llama_supports_gpu_offload, llama_backend_init
            llama_backend_init()
            hardware["ggufGpu"] = bool(llama_supports_gpu_offload())
        except (ImportError, OSError, RuntimeError):
            packages.remove("llama_cpp")
    if "torch" in packages:
        import torch
        if torch.cuda.is_available():
            free, total = torch.cuda.mem_get_info()
            hardware.update(kind="cuda", name=torch.cuda.get_device_name(0), free=free, total=total,
                            capability=list(torch.cuda.get_device_capability()))
    return hardware


if __name__ == "__main__":
    print(json.dumps(device()))
