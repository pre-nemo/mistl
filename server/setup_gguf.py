"""Install a project-local CPU runner. Verify native code before downloading weights."""
import os
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parents[1] / ".models"
wheel = root / "gguf-python"
portable = root / "gguf-avx2"


def works(folder):
    if not folder.exists():
        return False
    probe = "import llama_cpp as lib; import huggingface_hub; lib.llama_backend_init(); lib.llama_supports_gpu_offload()"
    return subprocess.run([sys.executable, "-c", probe], env=dict(os.environ, PYTHONPATH=str(folder))).returncode == 0


def install(folder, args, **settings):
    subprocess.run([
        sys.executable, "-m", "pip", "install", "--upgrade", "--target", str(folder),
        "llama-cpp-python==0.3.38", "huggingface_hub", *args,
    ], env={**os.environ, **settings}, check=True)


if __name__ == "__main__":
    if not works(portable) and not works(wheel):
        try:
            install(wheel, ["--only-binary=llama-cpp-python", "--extra-index-url",
                            "https://abetlen.github.io/llama-cpp-python/whl/cpu"])
        except subprocess.CalledProcessError:
            print("No matching wheel. Trying a local build.")
        if not works(wheel):
            print("Building for this CPU. A C++ compiler and CMake are required.")
            install(portable, ["--no-binary=llama-cpp-python", "--no-cache-dir"],
                    CMAKE_ARGS="-DGGML_NATIVE=OFF -DGGML_AVX512=OFF -DGGML_OPENMP=OFF",
                    CMAKE_BUILD_PARALLEL_LEVEL="4")
            if not works(portable):
                raise SystemExit("This CPU cannot initialize llama.cpp. Try a notebook GPU.")
    print("llama.cpp ready. Click Check again in Mistl.")
