"""Optional backends. This module is embedded verbatim in exported notebooks."""
import json
import os
import re
import struct
from functools import partial
from threading import Lock


class SetupError(RuntimeError):
    pass


def engine_for(plan):
    kind = plan.get("format", "")
    loader = {"": "Transformers", "bitsandbytes": "Transformers", "gguf": "llama.cpp",
              "mlx": "MLX LM", "exl2": "ExLlamaV2", "exl3": "ExLlamaV3",
              "awq": "vLLM", "gptq": "vLLM", "fp8": "vLLM", "compressed-tensors": "vLLM"}.get(kind)
    if not loader or (plan.get("engine") and plan["engine"] != loader) or (kind and plan.get("fourBit")):
        raise SetupError("The engine does not match these weights. Reopen the model.")
    if kind == "gguf":
        file = plan.get("file", "")
        if re.search(r"(?:^|[/._ -])(?:dstrix|dspark|draft(?:er)?|dflash|eagle3|mtp|mmproj|imatrix|projector|ggml-vocab|lora|adapter|speculative|vision-encoder|audio-encoder)(?:[/._ -]|$)", file, re.I):
            raise SetupError("This is a helper file. Choose the main chat model.")
        if re.search(r"(?:^|[/._ -])(?:[it]?q\d[\w]*_strix|q4_0_[48]_[48]|iq4_nl_[48]_[48])(?:[/._ -]|$)|-(?!00001)\d{5}-of-\d{5}\.gguf$", file, re.I):
            raise SetupError("Choose the first file of a standard GGUF model.")
        if re.search(r"(?:^|[/._ -])(?:rocmiq|rocmfpx)(?:[/._ -]|$)", file, re.I):
            raise SetupError("This file needs the ROCmFPX version of llama.cpp.")
    return loader


# Ignore tokenizer "unlimited" sentinels. A sliding attention window is not
# necessarily the context limit of the full model.
def token_size(value):
    if isinstance(value, str) and value.isdecimal() and len(value) <= 9:
        value = int(value)
    return value if type(value) is int and 0 < value <= 2**24 else None


def model_limit(config, tokenizer=None):
    def field(obj, key):
        return obj.get(key) if isinstance(obj, dict) else getattr(obj, key, None)

    for src in (field(config, "text_config"), field(config, "language_config"), config):
        for key in ("max_position_embeddings", "n_positions", "max_seq_len",
                    "max_sequence_length", "seq_length", "n_ctx", "context_length"):
            size = token_size(field(src, key))
            if size:
                return size
    return token_size(getattr(tokenizer, "model_max_length", None))


def file_limit(path, tokenizer=None):
    try:
        with open(os.path.join(path, "config.json"), encoding="utf-8") as f:
            return model_limit(json.load(f), tokenizer)
    except (OSError, ValueError):
        return model_limit(None, tokenizer)


def gguf_limit(path):
    """Read early scalar GGUF metadata before allocating the KV cache.

    Never materialize tensor data, token arrays or arbitrary-length strings.
    The loaded engine's metadata is checked again after construction.
    """
    widths = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
    try:
        with open(path, "rb") as f:
            def number(fmt):
                return struct.unpack("<" + fmt, f.read(struct.calcsize("<" + fmt)))[0]
            if f.read(4) != b"GGUF" or number("I") not in (2, 3):
                return None
            number("Q")
            for _ in range(min(number("Q"), 4096)):
                length = number("Q")
                if length > 1024:
                    break
                key = f.read(length)
                kind = number("I")
                if kind in widths:
                    raw = f.read(widths[kind])
                    if key.endswith(b".context_length") and len(raw) == widths[kind]:
                        return token_size(int.from_bytes(raw, "little"))
                elif kind == 8:
                    f.seek(number("Q"), 1)
                elif kind == 9:
                    element, count = number("I"), number("Q")
                    if element == 8 and count <= 262144:
                        for _ in range(count):
                            f.seek(number("Q"), 1)
                    elif element in widths:
                        f.seek(count * widths[element], 1)
                    else:
                        break
                else:
                    break
    except (OSError, OverflowError, ValueError, struct.error):
        pass
    return None


def context_info(maximum, requested=None, fixed=True):
    maximum = token_size(maximum)
    auto = min(maximum, 8192) if fixed and maximum else maximum or 4096
    size = token_size(requested) or auto
    if maximum:
        size = min(maximum, size)
    # Fixed engines allocate at load. Dynamic engines can change on every turn.
    return {"maximum": maximum, "auto": auto, "capacity": size if fixed else maximum or size,
            "fixed": fixed}


def cache_cost(context, config, gguf=False, element_bytes=2):
    """Estimate uncompressed K + V at full length, excluding weights and overhead."""
    def field(name, metadata):
        return config.get(f"{arch}.{metadata}") if gguf else getattr(config, name, None)

    arch = config.get("general.architecture") if gguf else getattr(config, "model_type", None)
    if arch not in ("llama", "qwen2", "qwen3", "mistral"):
        return
    if field("sliding_window", "attention.sliding_window") or field("layer_types", "attention.sliding_window_pattern"):
        return
    layers = token_size(field("num_hidden_layers", "block_count"))
    heads = token_size(field("num_attention_heads", "attention.head_count"))
    kv = token_size(field("num_key_value_heads", "attention.head_count_kv"))
    width = token_size(field("hidden_size", "embedding_length"))
    if not all((layers, heads, kv, width)) or width % heads:
        return
    key = token_size(field("head_dim", "attention.key_length")) or width // heads
    value = token_size(field("head_dim", "attention.value_length")) or key
    context["cacheBytesPerToken"] = layers * kv * (key + value) * element_bytes


def reply_limit(chat):
    limit = token_size(chat.get("max_tokens"))
    if limit is None:
        raise ValueError("Choose a positive reply limit.")
    return limit


def reply_budget(context, chat, used):
    requested = token_size(chat.get("context_window")) or context["capacity"]
    capacity = min(requested, context["capacity"]) if context["fixed"] or context["maximum"] else requested
    if used >= capacity:
        raise ValueError("Context length exceeded. Increase the window or use fewer messages.")
    return min(reply_limit(chat), capacity - used)


def prompt_size(engine, messages):
    """Tokenize only. This never runs model inference."""
    if isinstance(engine, GGUFChat):
        return engine.prompt_size(messages)
    if isinstance(engine, MLXChat):
        return len(engine.tokenizer.apply_chat_template(messages, add_generation_prompt=True, tokenize=True))
    if isinstance(engine, ExLlamaChat):
        text = render_chat(engine.template, {"messages": messages})
        return int(engine.tokenizer.encode(text, add_bos=False, encode_special_tokens=True).shape[-1])
    text = render_chat(engine.tokenizer, {"messages": messages})
    return len(engine.tokenizer.encode(text, add_special_tokens=False))


def hub_access(gated, notebook):
    if not gated:
        return False
    from huggingface_hub import get_token
    if notebook:
        from getpass import getpass
        token = getpass("Hugging Face read token (after accepting model terms): ").strip()
    else:
        token = get_token()
    if not token:
        raise SetupError("Request access on the model card, then run hf auth login and try again.")
    return token


def download_gguf(repo, filename, revision, token, expected_bytes=None):
    from huggingface_hub import hf_hub_download
    match = re.search(r"-00001-of-(\d{5})\.gguf$", filename, re.I)
    count = int(match.group(1)) if match else 1
    if not 1 <= count <= 1024:
        raise SetupError("This split GGUF is not supported.")
    first, total = None, 0
    for i in range(1, count + 1):
        part = filename[:match.start()] + f"-{i:05d}-of-{count:05d}.gguf" if match else filename
        path = hf_hub_download(repo, part, revision=revision, token=token)
        if expected_bytes:
            total += os.path.getsize(path)
        first = first or path
    if expected_bytes and total != expected_bytes:
        raise SetupError("The GGUF file is incomplete. Check the download and all split files.")
    return first


class ReasoningText(str):
    """An explicit reasoning delta, counted exactly like ordinary generated text."""


def ui_chunks(engine, chat, stop):
    """Keep generated text for usage metrics separate from UI channel markers."""
    first = True
    separate = False
    for text in engine.stream(chat, stop):
        if not text:
            continue
        prefix = ""
        if first:
            tail = getattr(engine, "prompt_tail", "")
            if isinstance(tail, str) and tail:
                engine.prompt_tail = ""
        if isinstance(text, ReasoningText):
            if not separate:
                prefix = "<think>"
            separate = True
        elif separate:
            prefix = "</think>"
            separate = False
        elif first:
            # Some templates end the assistant prompt with the opening tag, so
            # generation itself contains only its closer. Never forward prompt text.
            if isinstance(tail, str):
                match = re.search(r"(<(?:think|thinking|reasoning|thought|analysis)>|"
                                  r"<\|channel>thought|<\|begin_of_thought\|>)\s*$", tail, re.I)
                if match and not text.lstrip().lower().startswith(match[1].lower()):
                    prefix = match[1]
        first = False
        yield text, prefix + text


def gguf_error(detail):
    """Use specific backend evidence only. A generic load error is not an OOM."""
    low = detail.lower()
    if "no space left on device" in low or "disk quota exceeded" in low:
        return "Not enough disk space for this model. Free up storage or choose a smaller file."
    if re.search(r"out of memory|cuda(?:malloc| error).*memory|failed to allocate.*(?:cuda|buffer|mib|gib)", low):
        return "Not enough memory to load the GGUF. Use a larger GPU or a smaller context."
    if re.search(r"unknown model architecture|unsupported (?:model )?architecture|unknown architecture", low):
        return "This llama.cpp build doesn’t recognize the model architecture."
    if re.search(r"unsupported (?:ggml |tensor |quantization )?type|invalid (?:ggml |tensor )?type|unknown (?:tensor |quantization )?type", low):
        return "This llama.cpp build can’t read this compression."
    if re.search(r"unexpected (?:eof|end of file)|invalid magic|file (?:is )?too small|truncated|missing shard|failed to open.*-of-", low):
        return "The GGUF file is incomplete. Check the download and all split files."
    if re.search(r"missing tensor|tensor .* (?:not found|wrong shape)|wrong (?:number of tensors|shape)|error loading model vocabulary|unknown pre-tokenizer", low):
        return "The GGUF contents don’t match this llama.cpp build."
    if "failed to create llama_context" in low or "failed to initialize context" in low:
        return "Could not create the model context. Try a smaller context or a larger GPU."
    return "Could not load this GGUF with llama.cpp. Choose another version."


def open_gguf(path, size, gpu):
    # The wrapper often raises only 'Failed to load model from file'. Capture
    # native diagnostics during construction, never prompts, generated text or
    # raw model metadata. The dedicated worker loads one model at a time.
    from collections import deque
    import llama_cpp as cpp
    errors = deque(maxlen=16)
    restore = None
    try:
        from llama_cpp._logger import llama_log_callback as default_callback

        @cpp.llama_log_callback
        def capture(level, text, _):
            # The bundled ggml header uses 3/4 for warning/error. Some older
            # bindings document error as 3, and 2 is now informational.
            if text and level in (3, 4):
                errors.append(text[:500].decode("utf-8", errors="replace"))

        cpp.llama_log_set(capture, None)
        restore = default_callback
    except (ImportError, AttributeError, TypeError):
        pass  # Older local bindings may not expose the callback API.
    try:
        return cpp.Llama(model_path=path, n_ctx=size, n_gpu_layers=-1 if gpu else 0, verbose=False)
    except (RuntimeError, ValueError, OSError, MemoryError) as exc:
        detail = "out of memory" if isinstance(exc, MemoryError) else str(exc)
        raise SetupError(gguf_error("\n".join([*errors, detail]))) from exc
    finally:
        if restore is not None:
            cpp.llama_log_set(restore, None)


class GGUFChat:
    def __init__(self, repo, plan, token, require_gpu, progress=None):
        from llama_cpp import llama_backend_init, llama_supports_gpu_offload
        llama_backend_init()
        self.lock = Lock()
        gpu = llama_supports_gpu_offload()
        if require_gpu and not gpu:
            raise SetupError("This llama.cpp install cannot use the GPU. Install the CUDA build.")
        self.device = "GPU" if gpu else "CPU"
        path = download_gguf(repo, plan["file"], plan.get("revision"), token, plan.get("downloadBytes"))
        if progress:
            progress("weights")
        requested = plan.get("contextSize")
        guess = gguf_limit(path)
        size = context_info(guess, requested)["capacity"]
        self.model = open_gguf(path, size, gpu)
        meta = self.model.metadata
        maximum = token_size(meta.get(str(meta.get("general.architecture")) + ".context_length")) or guess
        self.context = context_info(maximum, requested)
        cache_cost(self.context, meta, gguf=True)
        self.context["capacity"] = min(self.model.n_ctx(), self.context["capacity"], size)
        if not self.model.metadata.get("tokenizer.chat_template"):
            raise SetupError("This GGUF has no chat template. Choose an instruct GGUF with a template.")

    def prompt_size(self, messages):
        return self._prompt_info(messages, True)[0]

    def _prompt_info(self, messages, count):
        # Run llama.cpp's chosen chat formatter against a tokenizer-only object.
        # It has no inference methods, even for an unfamiliar chat handler.
        model = self.model
        handler = model.chat_handler or getattr(model, "_chat_handlers", {}).get(model.chat_format)
        if not handler:
            from llama_cpp import llama_chat_format
            handler = llama_chat_format.get_chat_completion_handler(model.chat_format)

        class Counted(Exception):
            pass

        class TokenizerOnly:
            verbose = False
            def tokenize(self, *args, **kwargs):
                prompt = args[0] if args else kwargs.get("text", b"")
                tail = prompt[-80:]
                if isinstance(tail, bytes):
                    tail = tail.decode("utf-8", "ignore")
                raise Counted(len(model.tokenize(*args, **kwargs)) if count else 0, tail)

        try:
            handler(llama=TokenizerOnly(), messages=messages)
        except Counted as result:
            return result.args
        raise ValueError("Prompt count unavailable.")

    def stream(self, chat, stop):
        with self.lock:
            if stop.is_set():
                return
            # llama.cpp accounts for the formatted prompt in its allocated
            # context. A smaller per-turn budget also needs an explicit count.
            limit = min(reply_limit(chat), self.context["capacity"])
            self.prompt_tail = ""
            if chat.get("context_window") or self.model.n_ctx() != self.context["capacity"]:
                count, self.prompt_tail = self._prompt_info(chat["messages"], True)
                limit = reply_budget(self.context, chat, count)
            elif re.search(r"think|thought|reasoning|analysis", self.model.metadata.get("tokenizer.chat_template", ""), re.I):
                try:
                    _, self.prompt_tail = self._prompt_info(chat["messages"], False)
                except Exception:
                    # Custom formatters may not support a tokenizer-only probe.
                    pass
            stream = self.model.create_chat_completion(
                messages=chat["messages"], stream=True, temperature=float(chat["temperature"]),
                max_tokens=limit,
            )
            try:
                for part in stream:
                    if stop.is_set():
                        break
                    delta = part["choices"][0]["delta"]
                    thought = delta.get("reasoning_content") or delta.get("reasoning") or delta.get("thinking")
                    if isinstance(thought, str) and thought:
                        yield ReasoningText(thought)
                    text = delta.get("content")
                    if text:
                        yield text
            finally:
                if hasattr(stream, "close"):
                    stream.close()


class MLXChat:
    device = "Apple silicon"

    def __init__(self, path):
        from mlx_lm import load
        self.lock = Lock()
        self.model, self.tokenizer = load(path, tokenizer_config={"trust_remote_code": False})
        self.context = context_info(file_limit(path, self.tokenizer), fixed=False)

    def stream(self, chat, stop):
        from mlx_lm import stream_generate
        from mlx_lm.sample_utils import make_sampler
        with self.lock:
            prompt = self.tokenizer.apply_chat_template(chat["messages"], add_generation_prompt=True, tokenize=True)
            try:
                self.prompt_tail = self.tokenizer.decode(prompt[-24:])[-80:]
            except (AttributeError, ValueError, TypeError):
                self.prompt_tail = ""
            for result in stream_generate(self.model, self.tokenizer, prompt=prompt,
                                          sampler=make_sampler(temp=float(chat["temperature"])),
                                          max_tokens=reply_budget(self.context, chat, len(prompt))):
                if stop.is_set():
                    break
                if result.text:
                    yield result.text


def render_chat(tokenizer, chat):
    return tokenizer.apply_chat_template(chat["messages"], tokenize=False, add_generation_prompt=True)


class VLLMChat:
    device = "cuda"

    def __init__(self, path, kind, requested=None):
        # Single-GPU engine on the same process as the chat worker.
        os.environ["VLLM_ENABLE_V1_MULTIPROCESSING"] = "0"
        from vllm import EngineArgs, LLMEngine
        from transformers import AutoTokenizer
        self.lock = Lock()
        self.tokenizer = AutoTokenizer.from_pretrained(path, trust_remote_code=False)
        self.context = context_info(file_limit(path, self.tokenizer), requested)
        self.engine = LLMEngine.from_engine_args(EngineArgs(
            model=path, trust_remote_code=False, load_format="safetensors",
            dtype="half" if kind in ("awq", "gptq") else "auto",
            max_model_len=self.context["capacity"], max_num_seqs=1, enforce_eager=True,
        ))

    def stream(self, chat, stop):
        from uuid import uuid4
        from vllm import SamplingParams
        with self.lock:
            prompt = render_chat(self.tokenizer, chat)
            self.prompt_tail = prompt[-80:] if isinstance(prompt, str) else ""
            ids = self.tokenizer.encode(prompt, add_special_tokens=False)
            limit = reply_budget(self.context, chat, len(ids))
            rid = uuid4().hex
            self.engine.add_request(rid, {"prompt_token_ids": ids},
                                    SamplingParams(max_tokens=limit, temperature=float(chat["temperature"])))
            emitted = 0
            try:
                while self.engine.has_unfinished_requests() and not stop.is_set():
                    for result in self.engine.step():
                        if result.request_id == rid and result.outputs:
                            text = result.outputs[0].text
                            if len(text) > emitted:
                                yield text[emitted:]
                                emitted = len(text)
            finally:
                if self.engine.has_unfinished_requests():
                    self.engine.abort_request([rid])


class ExLlamaChat:
    device = "cuda"

    def __init__(self, path, kind, requested=None):
        from transformers import AutoTokenizer
        self.lock = Lock()
        self.template = AutoTokenizer.from_pretrained(path, trust_remote_code=False)
        maximum = file_limit(path, self.template)
        self.context = context_info(maximum, requested)
        self.v3 = kind == "exl3"
        if self.v3:
            from exllamav3 import Config, Model, Cache, Tokenizer, Generator
            config = Config.from_directory(path)
            self.context = context_info(model_limit(config) or maximum, requested)
            model = Model.from_config(config)
            pages = (self.context["capacity"] + 255) // 256
            cache = Cache(model, max_num_tokens=pages * 256, max_batch_size=1)
            model.load(device="cuda:0")
            self.tokenizer = Tokenizer.from_config(config)
            self.generator = Generator(model=model, cache=cache, tokenizer=self.tokenizer)
            self.stops = [i for i in config.eos_token_id_list if i is not None]
        else:
            from exllamav2 import ExLlamaV2, ExLlamaV2Config, ExLlamaV2Cache, ExLlamaV2Tokenizer
            from exllamav2.generator import ExLlamaV2StreamingGenerator
            config = ExLlamaV2Config(path)
            self.context = context_info(config.max_seq_len, requested)
            config.max_seq_len = self.context["capacity"]
            model = ExLlamaV2(config)
            cache = ExLlamaV2Cache(model, lazy=True)
            model.load_autosplit(cache)
            self.tokenizer = ExLlamaV2Tokenizer(config)
            self.generator = ExLlamaV2StreamingGenerator(model, cache, self.tokenizer)
            self.stops = [self.tokenizer.eos_token_id]
        if self.template.eos_token_id is not None and self.template.eos_token_id not in self.stops:
            self.stops.append(self.template.eos_token_id)

    def stream(self, chat, stop):
        with self.lock:
            text = render_chat(self.template, chat)
            self.prompt_tail = text[-80:]
            ids = self.tokenizer.encode(text, add_bos=False, encode_special_tokens=True)
            limit = reply_budget(self.context, chat, ids.shape[-1])
            temp = float(chat["temperature"])
            if self.v3:
                from exllamav3 import Job, TopPSampler
                job = Job(input_ids=ids, max_new_tokens=limit, stop_conditions=self.stops,
                          sampler=TopPSampler(temperature=temp, top_p=0.95))
                self.generator.enqueue(job)
                try:
                    while self.generator.num_remaining_jobs() and not stop.is_set():
                        for result in self.generator.iterate():
                            if result.get("text"):
                                yield result["text"]
                finally:
                    if self.generator.num_remaining_jobs():
                        self.generator.cancel(job)
            else:
                from exllamav2.generator import ExLlamaV2Sampler
                settings = ExLlamaV2Sampler.Settings()
                settings.temperature = temp
                self.generator.set_stop_conditions(self.stops)
                self.generator.begin_stream_ex(ids, settings)
                for _ in range(limit):
                    if stop.is_set():
                        break
                    result = self.generator.stream_ex()
                    if result["chunk"]:
                        yield result["chunk"]
                    if result["eos"]:
                        break


def load_engine(repo, plan, native, progress=None, notebook=False, require_gpu=False):
    kind = plan.get("format", "")
    loader = engine_for(plan)
    if require_gpu and loader == "MLX LM":
        raise SetupError("MLX needs Apple silicon. Select another version for Colab.")
    token = hub_access(plan.get("gated"), notebook)
    revision = plan.get("revision")
    if loader == "Transformers":
        if progress:
            progress("tokenizer")
        options = {"conditional": True} if plan.get("conditional") else {}
        engine = native(repo, **options, four_bit=plan.get("fourBit", False), progress=progress,
                        packed=kind == "bitsandbytes", revision=revision, token=token)
        engine.context = context_info(model_limit(engine.model.config, engine.tokenizer),
                                      plan.get("contextSize"), fixed=False)
        cache_cost(engine.context, engine.model.config, element_bytes=4 if engine.device == "cpu" else 2)
        engine.reply_budget = partial(reply_budget, engine.context)
        return engine
    if progress and require_gpu:
        progress("download")
    if kind == "gguf":
        return GGUFChat(repo, plan, token, notebook or require_gpu, progress)
    if kind == "exl3":
        import torch
        if torch.cuda.get_device_capability()[0] < 8:
            raise SetupError("Choose an Ampere or newer GPU for EXL3, such as A100 or L4.")
    from huggingface_hub import snapshot_download
    path = snapshot_download(repo, revision=revision, token=token, allow_patterns=[
        "*.json", "*.safetensors", "*.model", "*.txt", "*.jinja", "*.tiktoken"
    ], ignore_patterns=["*/*"])
    if progress:
        progress("weights")
    if kind == "mlx":
        return MLXChat(path)
    if kind in ("exl2", "exl3"):
        return ExLlamaChat(path, kind, plan.get("contextSize"))
    if loader == "vLLM":
        return VLLMChat(path, kind, plan.get("contextSize"))
    raise SetupError("Unsupported model format.")
