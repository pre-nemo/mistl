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


class ToolCallDelta(dict):
    """A native structured tool-call delta emitted by an engine's chat parser."""


def ui_chunks(engine, chat, stop, usage=None):
    """Keep generated text for usage metrics separate from UI channel markers."""
    first = True
    separate = False
    parts = engine.stream(chat, stop) if usage is None else engine.stream(chat, stop, usage)
    for text in parts:
        if not text:
            continue
        if isinstance(text, ToolCallDelta):
            if separate:
                separate = False
                yield "", "</think>"
            yield None, text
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
                match = re.search(
                    r"(<(?:think|thinking|reasoning|thought|analysis)>|"
                    r"<\|channel>thought|<\|begin_of_thought\|>|"
                    r"(?:<\|start\|>assistant\s+)?(?:<\|channel\|>(?:analysis|commentary|thought|thinking|reasoning)\s*)?(?:to=self)?<\|message\|>)\s*$",
                    tail,
                    re.I,
                )
                if match and not text.lstrip().lower().startswith(match[1].lower()):
                    if match[1].lower() != "<|message|>":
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


def open_gguf(path, size, gpu, llama_type=None):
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
        return (llama_type or cpp.Llama)(model_path=path, n_ctx=size, n_gpu_layers=-1 if gpu else 0, verbose=False)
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
        import llama_cpp as cpp

        class MeteredLlama(cpp.Llama):
            # The chat formatter can insert tokens, reuse a cached prefix, buffer
            # UTF-8 or split one token across deltas. Observe the ID stream before
            # decoding. Never change the prompt, sampling or stopping criteria.
            usage = None

            def generate(self, tokens, *args, **kwargs):
                usage = self.usage
                if usage is not None:
                    prev = getattr(self, "_input_ids", None)
                    if prev is not None and len(prev) > 0:
                        try:
                            prev_n = min(len(prev), int(getattr(self, "n_tokens", len(prev))))
                            if prev_n > 0:
                                usage["cached_tokens"] = int(
                                    cpp.Llama.longest_token_prefix(prev[:prev_n], tokens)
                                )
                        except Exception:
                            pass
                stream = super().generate(tokens, *args, **kwargs)
                if usage is None:
                    yield from stream
                    return
                usage["prompt_tokens"] = len(tokens)
                is_end = getattr(cpp, "llama_vocab_is_eog", None)
                vocab = getattr(self._model, "vocab", None)
                if not is_end or vocab is None:
                    # Older bindings don't expose the same end-token predicate.
                    yield from stream
                    return
                usage["completion_tokens"] = 0
                for token in stream:
                    if not is_end(vocab, token):
                        usage["completion_tokens"] += 1
                    yield token

        self.model = open_gguf(path, size, gpu, MeteredLlama)
        meta = self.model.metadata
        maximum = token_size(meta.get(str(meta.get("general.architecture")) + ".context_length")) or guess
        self.context = context_info(maximum, requested)
        cache_cost(self.context, meta, gguf=True)
        self.context["capacity"] = min(self.model.n_ctx(), self.context["capacity"], size)
        template = self.model.metadata.get("tokenizer.chat_template")
        if not template:
            raise SetupError("This GGUF has no chat template. Choose an instruct GGUF with a template.")
        self.capabilities = inspect_template_capabilities(
            template,
            architecture=str(meta.get("general.architecture") or ""),
            supports_json_schema=True,
            model_name=str(meta.get("general.name") or ""),
        )

    def _token_text(self, tok_id):
        if type(tok_id) is not int or tok_id < 0:
            return ""
        try:
            return self.model.detokenize([tok_id], special=True).decode("utf-8", "ignore")
        except Exception:
            try:
                raw = self.model._model.token_get_text(tok_id)
                return raw.decode("utf-8", "ignore") if isinstance(raw, bytes) else str(raw or "")
            except Exception:
                return ""

    def _get_jinja_tool_handler(self):
        if getattr(self, "_jinja_tool_handler_ready", False):
            return getattr(self, "_jinja_tool_handler", None)
        self._jinja_tool_handler_ready = True
        self._jinja_tool_handler = None
        self._jinja_tool_formatter = None
        caps = getattr(self, "capabilities", None) or {}
        if not caps.get("supportsTemplateTools"):
            return None
        template = (getattr(self.model, "metadata", None) or {}).get("tokenizer.chat_template")
        if not isinstance(template, str) or not template:
            return None
        try:
            from llama_cpp import llama_chat_format
            eos_id = self.model.token_eos() if callable(getattr(self.model, "token_eos", None)) else None
            bos_id = self.model.token_bos() if callable(getattr(self.model, "token_bos", None)) else None
            eos_str = self._token_text(eos_id)
            bos_str = self._token_text(bos_id)
            stop_ids = [eos_id] if type(eos_id) is int and eos_id >= 0 else []
            for stop_tok in ("<|im_end|>", "<|eot_id|>", "<|eom_id|>", "<end_of_turn>", "<|call|>", "<|end|>", "<|endoftext|>", "<|end_of_text|>", "<｜end▁of▁sentence｜>", "<|eot|>", "</s>"):
                try:
                    encoded = self.model.tokenize(stop_tok.encode("utf-8"), add_bos=False, special=True)
                    if isinstance(encoded, list) and len(encoded) == 1 and type(encoded[0]) is int and encoded[0] >= 0:
                        if encoded[0] not in stop_ids:
                            stop_ids.append(encoded[0])
                except Exception:
                    pass
            kwargs = {
                "template": template,
                "eos_token": eos_str,
                "bos_token": bos_str,
                "add_generation_prompt": True,
            }
            if stop_ids:
                kwargs["stop_token_ids"] = stop_ids
            try:
                formatter = llama_chat_format.Jinja2ChatFormatter(**kwargs)
            except TypeError:
                kwargs.pop("stop_token_ids", None)
                formatter = llama_chat_format.Jinja2ChatFormatter(**kwargs)
            self._jinja_tool_formatter = formatter
            self._jinja_tool_handler = formatter.to_chat_handler()
        except Exception:
            self._jinja_tool_handler = None
        return self._jinja_tool_handler

    def _build_kept_special_tokens(self):
        if getattr(self, "_kept_special_tokens", None) is not None:
            return self._kept_special_tokens
        kept = {}
        candidates = (
            "<|tool_call|>", "<|/tool_call|>",
            "〈tool_call〉", "〈/tool_call〉",
            "<|tool_call_start|>", "<|tool_call_end|>",
            "<|tool_call>", "<tool_call|>",
            "<|tool_call_begin|>", "<｜tool▁call▁begin｜>", "<｜tool▁call▁end｜>",
            "<|python_tag|>", "[TOOL_CALLS]",
            "<start_function_call>", "<end_function_call>",
            "<|start|>", "<|end|>", "<|call|>", "<|channel|>", "<|message|>",
            "<think>", "</think>", "<|begin_of_thought|>", "<|end_of_thought|>",
        )
        for tok in candidates:
            try:
                encoded = self.model.tokenize(tok.encode("utf-8"), add_bos=False, special=True)
                if isinstance(encoded, list) and len(encoded) == 1 and type(encoded[0]) is int and encoded[0] >= 0:
                    kept[encoded[0]] = tok
            except Exception:
                pass
        self._kept_special_tokens = kept
        return kept

    def _build_tool_grammar(self, tools, shape="mistl_object"):
        if not isinstance(tools, list) or not tools:
            return None
        key_name = "tool" if shape == "mistl_object" else "name"
        args_key = "parameters" if shape in ("name_parameters", "type_name_parameters") else "arguments"
        branches = []
        names = []
        for t in tools:
            if not isinstance(t, dict):
                continue
            fn = t.get("function") if isinstance(t.get("function"), dict) else t
            name = str(fn.get("name") or "")
            if not name:
                continue
            names.append(name)
            params = fn.get("parameters")
            if isinstance(params, dict) and params.get("type") == "object":
                arg_schema = params
            else:
                arg_schema = {"type": "object"}
            # Dict insertion order is preserved by json.dumps (sort_keys=False) and directly
            # governs llama-cpp-python's json_schema_to_gbnf field ordering.
            if shape == "type_name_parameters":
                props = {
                    "type": {"const": "function"},
                    key_name: {"const": name},
                    args_key: arg_schema,
                }
                req = ["type", key_name, args_key]
            else:
                props = {
                    key_name: {"const": name},
                    args_key: arg_schema,
                }
                req = [key_name, args_key]
            branches.append({
                "type": "object",
                "properties": props,
                "required": req,
                "additionalProperties": False,
            })
        if not names:
            return None
        if shape == "name_array":
            strict_schema = {
                "type": "array",
                "minItems": 1,
                "maxItems": 6,
                "items": {"anyOf": branches},
            }
            fallback_schema = {
                "type": "array",
                "minItems": 1,
                "maxItems": 6,
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string", "enum": names},
                        "arguments": {"type": "object"},
                    },
                    "required": ["name", "arguments"],
                    "additionalProperties": False,
                },
            }
        elif shape == "type_name_parameters":
            strict_schema = {"anyOf": branches}
            fallback_schema = {
                "type": "object",
                "properties": {
                    "type": {"const": "function"},
                    key_name: {"type": "string", "enum": names},
                    args_key: {"type": "object"},
                },
                "required": ["type", key_name, args_key],
                "additionalProperties": False,
            }
        else:
            strict_schema = {"anyOf": branches}
            fallback_schema = {
                "type": "object",
                "properties": {
                    key_name: {"type": "string", "enum": names},
                    args_key: {"type": "object"},
                },
                "required": [key_name, args_key],
                "additionalProperties": False,
            }
        try:
            import llama_cpp as cpp
            if not (hasattr(cpp, "LlamaGrammar") and hasattr(cpp.LlamaGrammar, "from_json_schema")):
                return None
            if branches:
                try:
                    return cpp.LlamaGrammar.from_json_schema(json.dumps(strict_schema))
                except Exception:
                    pass
            return cpp.LlamaGrammar.from_json_schema(json.dumps(fallback_schema))
        except Exception:
            pass
        return None

    def _build_mistl_tool_grammar(self, tools):
        return self._build_tool_grammar(tools, shape="mistl_object")

    def _render_prompt_string(self, messages, tools=None):
        model = self.model
        handler = self._get_jinja_tool_handler() if (isinstance(tools, list) and tools) else None
        call_msgs = self._prepare_jinja_tool_messages(messages, tools=tools) if (isinstance(tools, list) and tools) else messages
        formatter = getattr(self, "_jinja_tool_formatter", None)
        if isinstance(tools, list) and tools and formatter is not None:
            template_str = str((getattr(model, "metadata", None) or {}).get("tokenizer.chat_template") or "")
            fmt_kwargs = {"messages": call_msgs, "tools": tools}
            if "tools_in_user_message" in template_str:
                fmt_kwargs["tools_in_user_message"] = False
            try:
                formatted = formatter(**fmt_kwargs)
                prompt = getattr(formatted, "prompt", formatted)
                if isinstance(prompt, str) and prompt:
                    return prompt
            except TypeError:
                if "tools_in_user_message" in fmt_kwargs:
                    try:
                        formatted = formatter(messages=call_msgs, tools=tools)
                        prompt = getattr(formatted, "prompt", formatted)
                        if isinstance(prompt, str) and prompt:
                            return prompt
                    except Exception:
                        pass
            except Exception:
                pass
        if handler is None:
            handler = model.chat_handler or getattr(model, "_chat_handlers", {}).get(model.chat_format)
            if not handler:
                from llama_cpp import llama_chat_format
                handler = llama_chat_format.get_chat_completion_handler(model.chat_format)

        class Captured(Exception):
            pass

        class TokenizerOnly:
            verbose = False
            def tokenize(self, *args, **kwargs):
                prompt = args[0] if args else kwargs.get("text", b"")
                if isinstance(prompt, bytes):
                    prompt = prompt.decode("utf-8", "ignore")
                raise Captured(prompt)
            def create_completion(self, prompt, *args, **kwargs):
                if isinstance(prompt, bytes):
                    prompt = prompt.decode("utf-8", "ignore")
                raise Captured(prompt)

        kw = {"llama": TokenizerOnly(), "messages": call_msgs}
        if isinstance(tools, list) and tools and handler is self._get_jinja_tool_handler():
            kw["tools"] = tools
        try:
            handler(**kw)
        except Captured as cap:
            return cap.args[0]
        return None

    def _stream_preserved_tokens(self, prompt_str, chat, limit, stop, usage=None, tools=None, lazy_grammar=False, lazy_spec=None):
        """Token-level streaming that preserves special tool tokens dropped by llama-cpp-python's
        default detokenize(special=False) and enables two-stage KV-cache-warm lazy GBNF grammar
        matching llama.cpp's grammar_lazy across native and protocol tool dialects."""
        if not isinstance(prompt_str, str) or not prompt_str:
            return None
        self.prompt_tail = prompt_str[-80:]
        bos_id = self.model.token_bos() if callable(getattr(self.model, "token_bos", None)) else -1
        bos_str = self._token_text(bos_id) if type(bos_id) is int and bos_id >= 0 else ""
        need_bos = bool(bos_str) and not prompt_str.startswith(bos_str)
        try:
            tokens = self.model.tokenize(prompt_str.encode("utf-8"), add_bos=need_bos, special=True)
        except TypeError:
            try:
                tokens = self.model.tokenize(prompt_str.encode("utf-8"), add_bos=need_bos)
            except Exception:
                return None
        except Exception:
            return None
        if not isinstance(tokens, list) or not all(type(t) is int for t in tokens):
            return None
        kept = self._build_kept_special_tokens()
        eos_id = self.model.token_eos() if callable(getattr(self.model, "token_eos", None)) else -1
        stop_ids = {eos_id} if type(eos_id) is int and eos_id >= 0 else set()
        for stop_tok in ("<|im_end|>", "<|eot_id|>", "<|eom_id|>", "<end_of_turn>", "<|call|>", "<|end|>", "<|endoftext|>", "<|eot|>", "</s>"):
            try:
                enc = self.model.tokenize(stop_tok.encode("utf-8"), add_bos=False, special=True)
                if isinstance(enc, list) and len(enc) == 1 and type(enc[0]) is int and enc[0] >= 0:
                    stop_ids.add(enc[0])
            except Exception:
                pass
        stage1_prompt_tokens = len(tokens)
        if usage is not None:
            usage["prompt_tokens"] = stage1_prompt_tokens
        if lazy_spec is None and lazy_grammar:
            lazy_specs = [{
                "trigger": "<mistl_tool>",
                "shape": "mistl_object",
                "closer": "</mistl_tool>",
                "backtrack_prefix": "",
            }]
        elif isinstance(lazy_spec, dict):
            lazy_specs = [lazy_spec]
        elif isinstance(lazy_spec, list):
            lazy_specs = [s for s in lazy_spec if isinstance(s, dict) and (s.get("trigger") or s.get("trigger_re"))]
        else:
            lazy_specs = []
        grammars_by_shape = {}
        if lazy_specs and isinstance(tools, list) and tools:
            for spec in lazy_specs:
                sh = spec.get("shape", "mistl_object")
                if sh not in grammars_by_shape:
                    g = self._build_tool_grammar(tools, shape=sh)
                    if g is not None:
                        grammars_by_shape[sh] = g
        compiled_specs = []
        for spec in lazy_specs:
            sh = spec.get("shape", "mistl_object")
            if sh not in grammars_by_shape:
                continue
            entry = dict(spec)
            if entry.get("trigger_re"):
                entry["_re"] = re.compile(entry["trigger_re"] + r"\s*$")
            entry["_grammar"] = grammars_by_shape[sh]
            compiled_specs.append(entry)
        temp = float(chat["temperature"])
        top_p = float(chat["top_p"]) if isinstance(chat.get("top_p"), (int, float)) else 0.95
        top_k = int(chat["top_k"]) if isinstance(chat.get("top_k"), int) and chat["top_k"] > 0 else 40
        stops = [s for s in (chat.get("stop") or []) if isinstance(s, str)][:8]

        def _gen():
            import codecs
            decoder = codecs.getincrementaldecoder("utf-8")("ignore")
            emitted_tokens = []
            emitted_text = ""
            at_line_start = True
            line_buf = ""
            active_fence = ""
            in_tool_code_fence = False
            triggered_lazy = False
            matched_spec = None
            matched_bt_idx = -1
            trigger_piece = ""
            finish_reason = "stop"
            stage1_cached = None

            def _track_fences(chunk):
                nonlocal at_line_start, line_buf, active_fence, in_tool_code_fence
                for ch in chunk:
                    if at_line_start:
                        if ch == "\n":
                            stripped = line_buf.lstrip()
                            m = re.match(r"^(`{3,}|~{3,})\s*(\S*)", stripped)
                            if m:
                                fence_tok = m.group(1)[0] * len(m.group(1))
                                lang = m.group(2).lower()
                                if in_tool_code_fence and len(fence_tok) >= 3:
                                    in_tool_code_fence = False
                                elif not active_fence and lang == "tool_code":
                                    in_tool_code_fence = True
                                elif not active_fence:
                                    active_fence = fence_tok
                                elif m.group(1)[0] == active_fence[0] and len(fence_tok) >= len(active_fence):
                                    active_fence = ""
                            line_buf = ""
                            continue
                        line_buf += ch
                        if len(line_buf) > 48:
                            at_line_start = False
                            line_buf = ""
                    elif ch == "\n":
                        at_line_start = True
                        line_buf = ""

            def _decode_tok(tok, prev_tok=None):
                if tok in kept:
                    flushed = decoder.decode(b"", final=False)
                    return flushed + kept[tok]
                try:
                    raw = (
                        self.model.detokenize([tok], prev_tokens=[prev_tok], special=False)
                        if prev_tok is not None
                        else self.model.detokenize([tok], special=False)
                    )
                except TypeError:
                    raw = self.model.detokenize([tok], special=False)
                if isinstance(raw, bytes):
                    return decoder.decode(raw, final=False)
                return str(raw or "")

            def _hit_stop(text):
                for s in stops:
                    if s and text.endswith(s):
                        return s
                return ""

            # Stage 1: Unconstrained streaming (preserves special tool tokens & prose quality).
            # Always pass repeat_penalty=1.1 (matching create_chat_completion default) so models
            # never fall into Llama.generate()'s repeat_penalty=1.0 infinite loop trap.
            gen_kwargs = {"temp": temp, "top_p": top_p, "top_k": top_k, "repeat_penalty": 1.1}
            for tok in self.model.generate(tokens, **gen_kwargs):
                if stop.is_set():
                    finish_reason = "stop"
                    break
                if tok in stop_ids:
                    break
                prev_tok = emitted_tokens[-1] if emitted_tokens else None
                emitted_tokens.append(tok)
                if len(emitted_tokens) >= limit:
                    finish_reason = "length"
                    break
                piece = _decode_tok(tok, prev_tok=prev_tok)
                if not piece:
                    continue
                emitted_text += piece
                if compiled_specs and not active_fence:
                    for spec in compiled_specs:
                        trig = spec.get("trigger")
                        if trig:
                            tag_idx = emitted_text.rfind(trig)
                            if tag_idx >= 0 and emitted_text[tag_idx + len(trig):].strip() == "":
                                yield piece
                                matched_spec = spec
                                trigger_piece = piece
                                bt = spec.get("backtrack_prefix", "")
                                if bt:
                                    matched_bt_idx = emitted_text.rfind(bt, tag_idx)
                                    if matched_bt_idx < 0:
                                        matched_bt_idx = emitted_text.rfind(bt)
                                triggered_lazy = True
                                break
                        elif "_re" in spec:
                            rm = spec["_re"].search(emitted_text)
                            if rm:
                                yield piece
                                matched_spec = spec
                                trigger_piece = piece
                                bt = spec.get("backtrack_prefix", "")
                                if bt:
                                    found_bt = emitted_text.find(bt, rm.start())
                                    matched_bt_idx = found_bt if found_bt >= 0 else rm.start()
                                triggered_lazy = True
                                break
                    if triggered_lazy:
                        break
                _track_fences(piece)
                hit = _hit_stop(emitted_text)
                if hit:
                    trimmed = piece[:-len(hit)] if len(piece) >= len(hit) else ""
                    if trimmed:
                        yield trimmed
                    break
                yield piece

            if usage is not None and "cached_tokens" in usage:
                stage1_cached = usage.get("cached_tokens")

            # Stage 2: KV-cache-warm grammar-constrained JSON payload when the dialect trigger
            # opened outside a Markdown code fence. Tracks balanced JSON depth so generation stops
            # immediately after the root object/array closes (preventing GBNF whitespace hangs).
            if triggered_lazy and matched_spec is not None and not stop.is_set():
                grammar = matched_spec["_grammar"]
                closer = matched_spec.get("closer", "")
                backtrack_prefix = matched_spec.get("backtrack_prefix", "")
                remaining = max(0, limit - len(emitted_tokens))
                skip_buf = ""
                if backtrack_prefix and matched_bt_idx >= 0:
                    if backtrack_prefix == trigger_piece and not matched_spec.get("_re") and len(emitted_tokens) >= 1:
                        stage2_tokens = tokens + emitted_tokens[:-1]
                        skip_buf = emitted_text[matched_bt_idx:]
                    else:
                        bt_text = prompt_str + emitted_text[:matched_bt_idx]
                        try:
                            re_toks = self.model.tokenize(bt_text.encode("utf-8"), add_bos=need_bos, special=True)
                            if isinstance(re_toks, list) and all(type(t) is int for t in re_toks):
                                stage2_tokens = re_toks
                                skip_buf = emitted_text[matched_bt_idx:]
                            else:
                                stage2_tokens = tokens + emitted_tokens
                        except Exception:
                            stage2_tokens = tokens + emitted_tokens
                else:
                    stage2_tokens = tokens + emitted_tokens
                stage2_count = 0
                j_depth = 0
                j_in_str = False
                j_escaped = False
                j_started = False
                j_done = False
                for tok in self.model.generate(stage2_tokens, grammar=grammar, **gen_kwargs):
                    if stop.is_set():
                        break
                    if tok in stop_ids:
                        break
                    prev_tok = emitted_tokens[-1] if emitted_tokens else None
                    emitted_tokens.append(tok)
                    stage2_count += 1
                    raw_piece = _decode_tok(tok, prev_tok=prev_tok)
                    if raw_piece:
                        # Update JSON balance over the raw Stage 2 stream (before prefix stripping)
                        # so replayed prefixes like '[' or '{"name":' stay accurately balanced.
                        cut_idx = len(raw_piece)
                        for ci, ch in enumerate(raw_piece):
                            if j_in_str:
                                if j_escaped:
                                    j_escaped = False
                                elif ch == "\\":
                                    j_escaped = True
                                elif ch == '"':
                                    j_in_str = False
                            else:
                                if ch == '"':
                                    j_in_str = True
                                elif ch in "{[":
                                    j_depth += 1
                                    j_started = True
                                elif ch in "}]":
                                    if j_started:
                                        j_depth -= 1
                                        if j_depth <= 0:
                                            cut_idx = ci + 1
                                            j_done = True
                                            break
                        piece = raw_piece[:cut_idx]
                        if skip_buf:
                            # Consume Stage 2 prefix ignoring insignificant JSON whitespace between
                            # '{', key, and ':' so replayed headers like '{"type":' never corrupt keys.
                            si = 0
                            pi = 0
                            while si < len(skip_buf) and pi < len(piece):
                                while si < len(skip_buf) and skip_buf[si].isspace():
                                    si += 1
                                if si >= len(skip_buf):
                                    break
                                while pi < len(piece) and piece[pi].isspace():
                                    pi += 1
                                if pi >= len(piece):
                                    break
                                if piece[pi] == skip_buf[si]:
                                    pi += 1
                                    si += 1
                                else:
                                    break
                            while si < len(skip_buf) and skip_buf[si].isspace():
                                si += 1
                            skip_buf = skip_buf[si:]
                            piece = piece[pi:]
                        if piece:
                            yield piece
                        if j_done:
                            break
                    if stage2_count >= remaining:
                        finish_reason = "length"
                        break
                if not stop.is_set() and finish_reason != "length" and closer:
                    yield closer

            tail = decoder.decode(b"", final=True)
            if tail:
                yield tail
            if usage is not None:
                usage["prompt_tokens"] = stage1_prompt_tokens
                if stage1_cached is not None:
                    usage["cached_tokens"] = stage1_cached
                usage["completion_tokens"] = len(emitted_tokens)
                usage["finish_reason"] = finish_reason

        return _gen()

    def _prepare_jinja_tool_messages(self, messages, tools=None):
        """Convert JSON-string tool_calls arguments to dicts when templates call .items(),
        inject `message['tools']` for Phi-style templates, ensure Granite tool instructions
        when a system message is present, and avoid None content crashes."""
        model = getattr(self, "model", None)
        meta = getattr(model, "metadata", None) or {}
        template = meta.get("tokenizer.chat_template", "") or ""
        caps = getattr(self, "capabilities", None) or {}
        out = [dict(m) for m in messages]
        changed = False
        if isinstance(tools, list) and tools and caps.get("messageToolsField"):
            out = _attach_message_tools_field(out, tools)
            changed = True
        if isinstance(tools, list) and tools and caps.get("chatTemplateKind") == "granite":
            granite_out = _ensure_granite_tool_instructions(out, tools)
            if granite_out is not out:
                out = granite_out
                changed = True
        if template and not re.search(r"tool_calls", template):
            # Templates without `tool_calls` (e.g. Phi-4-mini, Granite 3.2) concatenate
            # `message['content']` directly and ignore `tool_calls` objects.
            has_structured = any(
                m.get("role") == "tool" or (m.get("role") == "assistant" and isinstance(m.get("tool_calls"), list))
                for m in out
            )
            if has_structured:
                out = normalize_tool_messages(out, kind=caps.get("chatTemplateKind", ""))
                changed = True
            return out if changed else messages
        if template and re.search(r"only supports single tool-calls|tool_calls\|length\s*==\s*1", template):
            # Llama 3.1/3.2 Jinja templates raise if an assistant message carries >1 tool_calls.
            # Split multi-call turns into sequential [assistant([tc_i]), tool_i] pairs.
            split_out = []
            i = 0
            while i < len(out):
                msg = out[i]
                tcs = msg.get("tool_calls")
                if msg.get("role") == "assistant" and isinstance(tcs, list) and len(tcs) > 1:
                    changed = True
                    tool_replies = []
                    j = i + 1
                    while j < len(out) and out[j].get("role") == "tool":
                        tool_replies.append(out[j])
                        j += 1
                    replies_by_id = {
                        str(tr.get("tool_call_id")): tr for tr in tool_replies if tr.get("tool_call_id")
                    }
                    used_replies = set()
                    for idx, tc in enumerate(tcs):
                        split_out.append({**msg, "tool_calls": [tc]})
                        tc_id = str((tc or {}).get("id") or "")
                        if tc_id and tc_id in replies_by_id:
                            split_out.append(replies_by_id[tc_id])
                            used_replies.add(tc_id)
                        elif idx < len(tool_replies):
                            split_out.append(tool_replies[idx])
                    for tr in tool_replies:
                        tr_id = str(tr.get("tool_call_id") or "")
                        if tr_id and tr_id not in used_replies and tr not in split_out:
                            split_out.append(tr)
                    i = j
                    continue
                split_out.append(msg)
                i += 1
            out = split_out
        normalized = []
        for msg in out:
            if (
                msg.get("role") == "assistant"
                and isinstance(msg.get("tool_calls"), list)
                and msg["tool_calls"]
            ):
                new_tcs = []
                msg_changed = False
                for tc in msg["tool_calls"]:
                    fn = tc.get("function") if isinstance(tc, dict) else None
                    raw_args = (fn or {}).get("arguments")
                    if isinstance(raw_args, str):
                        try:
                            parsed = json.loads(raw_args or "{}")
                            if isinstance(parsed, dict):
                                new_tcs.append({**tc, "function": {**fn, "arguments": parsed}})
                                msg_changed = True
                                continue
                        except Exception:
                            pass
                    new_tcs.append(tc)
                if msg_changed or msg.get("content") is None:
                    updated = {**msg, "tool_calls": new_tcs}
                    if updated.get("content") is None:
                        updated["content"] = ""
                    normalized.append(updated)
                    changed = True
                    continue
            normalized.append(msg)
        return normalized if changed else messages

    def _prepare_messages(self, messages):
        meta = getattr(self.model, "metadata", None) or {}
        template = meta.get("tokenizer.chat_template", "")
        fmt = str(getattr(self.model, "chat_format", "") or "").lower()
        if not template_supports_system(template) or fmt in ("gemma", "mistral-instruct"):
            return fold_system_messages(messages)
        return messages

    def prompt_size(self, messages, tools=None):
        return self._prompt_info(self._prepare_messages(messages), True, tools=tools)[0]

    def _prompt_info(self, messages, count, tools=None):
        # Run llama.cpp's chosen chat formatter against a tokenizer-only object.
        # It has no inference methods, even for an unfamiliar chat handler.
        model = self.model
        handler = None
        if isinstance(tools, list) and tools:
            handler = self._get_jinja_tool_handler()
        if handler is None:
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

        def invoke_handler(h, msgs):
            kw = {"llama": TokenizerOnly(), "messages": msgs}
            if isinstance(tools, list) and tools and h is self._get_jinja_tool_handler():
                kw["tools"] = tools
            return h(**kw)

        try:
            call_msgs = self._prepare_jinja_tool_messages(messages, tools=tools) if (isinstance(tools, list) and tools) else messages
            invoke_handler(handler, call_msgs)
        except Counted as result:
            return result.args
        except Exception as err:
            err_low = str(err).lower()
            if isinstance(tools, list) and tools and handler is self._get_jinja_tool_handler():
                try:
                    invoke_handler(handler, messages)
                except Counted as result:
                    return result.args
                except Exception:
                    pass
            if "system" in err_low:
                try:
                    fallback = model.chat_handler or getattr(model, "_chat_handlers", {}).get(model.chat_format)
                    invoke_handler(fallback or handler, fold_system_messages(messages))
                except Counted as result:
                    return result.args
            if handler is not model.chat_handler:
                fallback = model.chat_handler or getattr(model, "_chat_handlers", {}).get(model.chat_format)
                if fallback:
                    try:
                        fallback(llama=TokenizerOnly(), messages=messages)
                    except Counted as result:
                        return result.args
            raise
        raise ValueError("Prompt count unavailable.")

    def stream(self, chat, stop, usage=None):
        with self.lock:
            if stop.is_set():
                return
            messages = self._prepare_messages(chat["messages"])
            tools = chat.get("tools")
            protocol_tools = chat.get("protocol_tools")
            has_tools = isinstance(tools, list) and len(tools) > 0
            has_protocol_tools = (not has_tools) and isinstance(protocol_tools, list) and len(protocol_tools) > 0
            # llama.cpp accounts for the formatted prompt in its allocated
            # context. A smaller per-turn budget also needs an explicit count.
            limit = min(reply_limit(chat), self.context["capacity"])
            self.prompt_tail = ""
            if chat.get("context_window") or self.model.n_ctx() != self.context["capacity"]:
                count, self.prompt_tail = self._prompt_info(messages, True, tools=tools if has_tools else None)
                limit = reply_budget(self.context, chat, count)
            elif re.search(r"think|thought|reasoning|analysis|to=self|<\|channel\|>|<\|message\|>", self.model.metadata.get("tokenizer.chat_template", ""), re.I):
                try:
                    _, self.prompt_tail = self._prompt_info(messages, False, tools=tools if has_tools else None)
                except Exception:
                    # Custom formatters may not support a tokenizer-only probe.
                    pass
            self.model.usage = usage
            stream = None
            extra = {}
            if isinstance(chat.get("top_p"), (int, float)):
                extra["top_p"] = float(chat["top_p"])
            if isinstance(chat.get("top_k"), int) and chat["top_k"] > 0:
                extra["top_k"] = chat["top_k"]
            if isinstance(chat.get("stop"), list) and all(isinstance(s, str) for s in chat["stop"]):
                extra["stop"] = chat["stop"][:8]
            if isinstance(chat.get("response_format"), dict):
                rf = chat["response_format"]
                extra["response_format"] = rf
                schema_obj = rf.get("schema") or (rf.get("json_schema") or {}).get("schema")
                if isinstance(schema_obj, dict) and "grammar" not in extra:
                    try:
                        import llama_cpp as cpp
                        if hasattr(cpp, "LlamaGrammar") and hasattr(cpp.LlamaGrammar, "from_json_schema"):
                            extra["grammar"] = cpp.LlamaGrammar.from_json_schema(json.dumps(schema_obj))
                    except Exception:
                        pass
            if has_tools:
                extra["tools"] = tools
                extra["tool_choice"] = chat.get("tool_choice") or "auto"
            try:
                if has_tools or has_protocol_tools:
                    # Prefer direct token-level streaming on real llama.cpp instances so special
                    # tool tokens (`<|tool_call|>`, `[TOOL_CALLS]`, etc.) survive detokenization,
                    # and non-native / protocol models get two-stage KV-cache-warm lazy GBNF grammar.
                    is_real_llama = (
                        not type(self.model).__module__.startswith("unittest.mock")
                        and callable(getattr(self.model, "generate", None))
                        and callable(getattr(self.model, "tokenize", None))
                        and callable(getattr(self.model, "detokenize", None))
                        and "response_format" not in extra
                        and "grammar" not in extra
                    )
                    if is_real_llama:
                        use_lazy = has_protocol_tools or not self.capabilities.get("supportsTemplateTools", False)
                        active_tools = protocol_tools if has_protocol_tools else tools
                        tpl_str = str((getattr(self.model, "metadata", None) or {}).get("tokenizer.chat_template") or "")
                        cap_kind = self.capabilities.get("chatTemplateKind", "")
                        if use_lazy:
                            lazy_spec = {
                                "trigger": "<mistl_tool>",
                                "shape": "mistl_object",
                                "closer": "</mistl_tool>",
                                "backtrack_prefix": "",
                            }
                        elif cap_kind == "hermes_json" and "<function=" not in tpl_str:
                            lazy_spec = {
                                "trigger": "<tool_call>",
                                "shape": "name_object",
                                "closer": "</tool_call>",
                                "backtrack_prefix": "",
                            }
                        elif cap_kind == "granite":
                            lazy_spec = [
                                {
                                    "trigger": "<|tool_call|>",
                                    "shape": "name_array",
                                    "closer": "",
                                    "backtrack_prefix": "",
                                },
                                {
                                    "trigger": "〈tool_call〉",
                                    "shape": "name_array",
                                    "closer": "",
                                    "backtrack_prefix": "",
                                },
                            ]
                        elif cap_kind == "mistral" and "[ARGS]" not in tpl_str:
                            lazy_spec = {
                                "trigger": "[TOOL_CALLS]",
                                "shape": "name_array",
                                "closer": "",
                                "backtrack_prefix": "",
                            }
                        elif cap_kind == "phi":
                            lazy_spec = [
                                {
                                    "trigger": "<|tool_call|>",
                                    "shape": "name_array",
                                    "closer": "<|/tool_call|>",
                                    "backtrack_prefix": "",
                                },
                                {
                                    "trigger": "functools[",
                                    "shape": "name_array",
                                    "closer": "",
                                    "backtrack_prefix": "[",
                                },
                            ]
                        elif cap_kind == "llama_python":
                            lazy_spec = [
                                {
                                    "trigger_re": r'(?:^|\n)[ \t]*\{\s*"name"\s*:',
                                    "shape": "name_parameters",
                                    "closer": "",
                                    "backtrack_prefix": "{",
                                },
                                {
                                    "trigger_re": r'(?:^|\n)[ \t]*\{\s*"type"\s*:',
                                    "shape": "type_name_parameters",
                                    "closer": "",
                                    "backtrack_prefix": "{",
                                },
                            ]
                        else:
                            lazy_spec = None
                        render_msgs = messages
                        if use_lazy:
                            if has_tools and limit >= 48:
                                render_msgs = inject_protocol_tools_if_needed(messages, active_tools, False)
                            render_msgs = normalize_tool_messages(render_msgs)
                            if not self.capabilities.get("supportsSystem"):
                                render_msgs = fold_system_messages(render_msgs)
                        try:
                            prompt_str = self._render_prompt_string(
                                render_msgs,
                                tools=None if use_lazy else active_tools,
                            )
                        except Exception:
                            prompt_str = None
                        if prompt_str:
                            preserved = self._stream_preserved_tokens(
                                prompt_str, chat, limit, stop, usage=usage,
                                tools=active_tools if lazy_spec is not None else None,
                                lazy_grammar=bool(lazy_spec is not None),
                                lazy_spec=lazy_spec,
                            )
                            if preserved is not None:
                                try:
                                    for chunk in preserved:
                                        if stop.is_set():
                                            break
                                        if chunk:
                                            yield chunk
                                finally:
                                    self.model.usage = None
                                return
                if has_tools:
                    # Legacy llama-cpp-python handlers (e.g. chatml) silently drop `tools`.
                    # Render via Jinja2ChatFormatter when the model's template declares tool support.
                    # Try dict-typed tool_calls arguments first (HF templates call .items()), then string args.
                    tool_handler = self._get_jinja_tool_handler()
                    if tool_handler is not None:
                        dict_msgs = self._prepare_jinja_tool_messages(messages, tools=tools)
                        candidates = [dict_msgs, messages] if dict_msgs is not messages else [messages]
                        for candidate_msgs in candidates:
                            try:
                                stream = tool_handler(
                                    llama=self.model,
                                    messages=candidate_msgs,
                                    stream=True,
                                    temperature=float(chat["temperature"]),
                                    max_tokens=limit,
                                    **extra,
                                )
                                break
                            except TypeError:
                                # Handler may not accept custom `grammar` kwarg on older llama-cpp-python builds.
                                if "grammar" in extra:
                                    try:
                                        no_gram = {k: v for k, v in extra.items() if k != "grammar"}
                                        stream = tool_handler(
                                            llama=self.model,
                                            messages=candidate_msgs,
                                            stream=True,
                                            temperature=float(chat["temperature"]),
                                            max_tokens=limit,
                                            **no_gram,
                                        )
                                        break
                                    except Exception:
                                        stream = None
                                else:
                                    stream = None
                            except Exception:
                                stream = None
                    if stream is None:
                        if limit >= 48:
                            messages = inject_protocol_tools_if_needed(messages, tools, False)
                        messages = normalize_tool_messages(messages)
                        if not self.capabilities.get("supportsSystem"):
                            messages = fold_system_messages(messages)
                        extra.pop("tools", None)
                        extra.pop("tool_choice", None)
                if stream is None:
                    try:
                        stream = self.model.create_chat_completion(
                            messages=messages, stream=True, temperature=float(chat["temperature"]),
                            max_tokens=limit, **extra,
                        )
                    except Exception as err:
                        err_low = str(err).lower()
                        if "system" in err_low:
                            fallback_msgs = fold_system_messages(messages)
                            try:
                                stream = self.model.create_chat_completion(
                                    messages=fallback_msgs, stream=True,
                                    temperature=float(chat["temperature"]), max_tokens=limit, **extra,
                                )
                            except Exception:
                                safe_extra = {k: v for k, v in extra.items() if k in ("top_p", "stop")}
                                stream = self.model.create_chat_completion(
                                    messages=normalize_tool_messages(fallback_msgs), stream=True,
                                    temperature=float(chat["temperature"]), max_tokens=limit, **safe_extra,
                                )
                        elif extra.get("tools") or extra.get("response_format") or extra.get("top_k"):
                            # Fall back cleanly only before any token has been generated.
                            safe_extra = {k: v for k, v in extra.items() if k in ("top_p", "stop")}
                            safe_msgs = normalize_tool_messages(messages) if extra.get("tools") else messages
                            stream = self.model.create_chat_completion(
                                messages=safe_msgs, stream=True,
                                temperature=float(chat["temperature"]), max_tokens=limit, **safe_extra,
                            )
                        else:
                            raise
                for part in stream:
                    if stop.is_set():
                        break
                    if usage is not None and part.get("usage"):
                        for key in ("prompt_tokens", "completion_tokens"):
                            count = part["usage"].get(key)
                            if type(count) is int and count >= 0:
                                usage[key] = count
                        details = part["usage"].get("prompt_tokens_details")
                        if isinstance(details, dict) and type(details.get("cached_tokens")) is int:
                            usage["cached_tokens"] = details["cached_tokens"]
                    if not part.get("choices"):
                        continue
                    choice = part["choices"][0]
                    if usage is not None and choice.get("finish_reason"):
                        usage["finish_reason"] = choice["finish_reason"]
                    delta = choice.get("delta") or {}
                    thought = delta.get("reasoning_content") or delta.get("reasoning") or delta.get("thinking")
                    if isinstance(thought, str) and thought:
                        yield ReasoningText(thought)
                    tool_calls = delta.get("tool_calls")
                    if isinstance(tool_calls, list) and tool_calls:
                        yield ToolCallDelta({"tool_calls": tool_calls})
                    text = delta.get("content")
                    if text:
                        yield text
            finally:
                self.model.usage = None
                if hasattr(stream, "close"):
                    stream.close()


class MLXChat:
    device = "Apple silicon"

    def __init__(self, path):
        from mlx_lm import load
        self.lock = Lock()
        self.model, self.tokenizer = load(path, tokenizer_config={"trust_remote_code": False})
        self.context = context_info(file_limit(path, self.tokenizer), fixed=False)
        self.capabilities = inspect_template_capabilities(
            getattr(self.tokenizer, "chat_template", "") or "",
            architecture=str(getattr(getattr(self.model, "args", None), "model_type", "") or ""),
            supports_json_schema=False,
            model_name=os.path.basename(path),
        )

    def stream(self, chat, stop, usage=None):
        from mlx_lm import stream_generate
        from mlx_lm.sample_utils import make_sampler
        with self.lock:
            tools = chat.get("tools")
            protocol_tools = chat.get("protocol_tools")
            has_tools = isinstance(tools, list) and len(tools) > 0
            has_protocol_tools = (not has_tools) and isinstance(protocol_tools, list) and len(protocol_tools) > 0
            messages = chat["messages"]
            if has_tools and not self.capabilities.get("supportsTemplateTools", False):
                messages = normalize_tool_messages(inject_protocol_tools_if_needed(messages, tools, False))
                has_tools = False
            elif has_tools and self.capabilities.get("messageToolsField"):
                messages = _attach_message_tools_field(messages, tools)
            elif has_tools and self.capabilities.get("chatTemplateKind") == "granite":
                messages = _ensure_granite_tool_instructions(messages, tools)
            if not template_supports_system(getattr(self.tokenizer, "chat_template", "")):
                messages = fold_system_messages(messages)
            try:
                kwargs = {"add_generation_prompt": True, "tokenize": True}
                if has_tools:
                    kwargs["tools"] = tools
                prompt = self.tokenizer.apply_chat_template(messages, **kwargs)
            except Exception:
                prompt = self.tokenizer.apply_chat_template(
                    normalize_tool_messages(fold_system_messages(messages)),
                    add_generation_prompt=True, tokenize=True,
                )
            if usage is not None:
                usage["prompt_tokens"] = len(prompt)
            try:
                self.prompt_tail = self.tokenizer.decode(prompt[-24:])[-80:]
            except (AttributeError, ValueError, TypeError):
                self.prompt_tail = ""
            limit = reply_budget(self.context, chat, len(prompt))
            sampler_kwargs = {"temp": float(chat["temperature"])}
            if isinstance(chat.get("top_p"), (int, float)):
                sampler_kwargs["top_p"] = float(chat["top_p"])
            if isinstance(chat.get("top_k"), int) and chat["top_k"] > 0:
                sampler_kwargs["top_k"] = chat["top_k"]
            try:
                sampler = make_sampler(**sampler_kwargs)
            except TypeError:
                sampler = make_sampler(temp=float(chat["temperature"]))
            generated = 0
            for result in stream_generate(self.model, self.tokenizer, prompt=prompt,
                                          sampler=sampler, max_tokens=limit):
                if stop.is_set():
                    break
                if type(getattr(result, "generation_tokens", None)) is int:
                    generated = result.generation_tokens
                    if usage is not None:
                        usage["completion_tokens"] = generated
                if usage is not None and getattr(result, "finish_reason", None):
                    usage["finish_reason"] = result.finish_reason
                if result.text:
                    yield result.text
            if usage is not None and not usage.get("finish_reason") and not stop.is_set():
                usage["finish_reason"] = "length" if generated >= limit else "stop"


def _attach_message_tools_field(messages, tools):
    """Attach a JSON-encoded `tools` field onto the leading system message for
    chat templates (such as Microsoft Phi-4-mini) that check `'tools' in message`.
    Includes the native `<|tool_call|>...<|/tool_call|>` contract matching Phi-4-mini's
    special tokens (proven 11–18 sources in live Colab tests; lazy GBNF also accepts `functools[...]`)."""
    if not isinstance(tools, list) or not tools:
        return messages
    defs = json.dumps([t.get("function", t) if isinstance(t, dict) else t for t in tools], ensure_ascii=False)
    syntax_note = 'To call a tool, output: <|tool_call|>[{"name":"tool_name","arguments":{...}}]<|/tool_call|>'
    out = [dict(m) for m in messages]
    for m in out:
        if m.get("role") == "system":
            if "tools" not in m or m["tools"] is None:
                m["tools"] = defs
            content = str(m.get("content") or "")
            if "<|tool_call|>" not in content:
                m["content"] = f"{content}\n{syntax_note}".strip()
            return out
    out.insert(0, {"role": "system", "content": f"You are a helpful assistant.\n{syntax_note}", "tools": defs})
    return out


def _ensure_granite_tool_instructions(messages, tools):
    """IBM Granite 3.2 skips its built-in `<|tool_call|>` SFT system directive whenever
    messages[0]['role'] == 'system'. Prepend the exact official directive if absent."""
    if not isinstance(tools, list) or not tools or not messages:
        return messages
    if messages[0].get("role") != "system":
        return messages
    content = str(messages[0].get("content") or "")
    if "<|tool_call|>" in content:
        return messages
    directive = (
        "You are a helpful AI assistant with access to the following tools. "
        "When a tool is required to answer the user's query, respond with <|tool_call|> "
        "followed by a JSON list of tools used. If a tool does not exist in the provided "
        "list of tools, notify the user that you do not have the ability to fulfill the request."
    )
    out = [dict(m) for m in messages]
    out[0]["content"] = f"{directive}\n\n{content}".strip()
    return out


def inject_protocol_tools_if_needed(messages, tools, supports_template_tools):
    """Inject a compact <mistl_tool> contract server-side ONLY when a template lacks native tool support."""
    if supports_template_tools or not isinstance(tools, list) or not tools:
        return messages
    if any("<mistl_tool>" in str(m.get("content") or "") for m in messages):
        return messages
    specs = []
    for t in tools:
        fn = (t or {}).get("function") or t or {}
        name = fn.get("name")
        if not name:
            continue
        params = (fn.get("parameters") or {}).get("properties") or {}
        req = set((fn.get("parameters") or {}).get("required") or [])
        sig = ", ".join(f"{k}{'' if k in req else '?'}" for k in params.keys())
        desc = str(fn.get("description") or "").split(".")[0]
        specs.append(f"- {name}({sig}): {desc}")
    if not specs:
        return messages
    contract = (
        "Optional live tools (use ONLY when the answer needs live or external info):\n"
        + "\n".join(specs)
        + '\nTo call a tool, output ONLY the bare tag (no Markdown code fences, no text after it) and wait for the result:\n'
        + '<mistl_tool>{"tool":"TOOL_NAME","arguments":{...}}</mistl_tool>\n'
        + "For timeless general knowledge, answer directly in plain prose without tool tags."
    )
    out = [dict(m) for m in messages]
    if out and out[0].get("role") == "system":
        out[0]["content"] = f"{out[0].get('content') or ''}\n\n{contract}".strip()
    else:
        out.insert(0, {"role": "system", "content": contract})
    return out


def normalize_tool_messages(messages, kind=""):
    """Convert OpenAI role='tool' and assistant tool_calls messages into template-native turns
    for chat templates that reject or ignore structured tool_calls."""
    out = []
    for msg in messages:
        role = msg.get("role")
        if role == "tool":
            name = msg.get("name") or "tool"
            content = str(msg.get("content") or "")
            if kind in ("phi", "granite"):
                out.append({"role": "tool_response", "content": content})
            elif content.lstrip().startswith("<tool_result"):
                out.append({"role": "user", "content": content})
            else:
                out.append({
                    "role": "user",
                    "content": f"<tool_result name=\"{name}\">\n{content}\n</tool_result>",
                })
        elif role == "assistant" and isinstance(msg.get("tool_calls"), list) and msg["tool_calls"]:
            parts = []
            if msg.get("content"):
                parts.append(str(msg["content"]))
            if kind in ("phi", "granite"):
                calls = []
                for tc in msg["tool_calls"]:
                    fn = tc.get("function") if isinstance(tc, dict) else {}
                    name = (fn or {}).get("name") or ""
                    raw_args = (fn or {}).get("arguments")
                    if isinstance(raw_args, str):
                        try:
                            raw_args = json.loads(raw_args or "{}")
                        except Exception:
                            pass
                    if raw_args is None:
                        raw_args = {}
                    calls.append({"name": name, "arguments": raw_args})
                payload = json.dumps(calls, ensure_ascii=False)
                if kind == "phi":
                    parts.append(f"<|tool_call|>{payload}<|/tool_call|>")
                else:
                    parts.append(f"<|tool_call|>{payload}")
            else:
                for tc in msg["tool_calls"]:
                    fn = tc.get("function") if isinstance(tc, dict) else {}
                    name = (fn or {}).get("name") or ""
                    raw_args = (fn or {}).get("arguments")
                    if isinstance(raw_args, str):
                        try:
                            raw_args = json.loads(raw_args or "{}")
                        except Exception:
                            pass
                    if raw_args is None:
                        raw_args = {}
                    parts.append(f"<tool_call>{json.dumps({'name': name, 'arguments': raw_args}, ensure_ascii=False)}</tool_call>")
            out.append({"role": "assistant", "content": "\n".join(parts)})
        else:
            out.append(dict(msg))
    return out


def fold_system_messages(messages):
    """Merge leading system instructions into the first user turn for templates without system role."""
    system_parts = []
    rest = []
    leading = True
    for msg in messages:
        role = msg.get("role")
        content = msg.get("content") or ""
        if leading and role == "system":
            if content:
                system_parts.append(content)
            continue
        leading = False
        rest.append(dict(msg))
    if not system_parts:
        return [dict(m) for m in messages]
    prefix = "\n\n".join(system_parts)
    for msg in rest:
        if msg.get("role") == "user":
            existing = msg.get("content") or ""
            msg["content"] = f"{prefix}\n\n{existing}" if existing else prefix
            return rest
    return [{"role": "user", "content": prefix}] + rest


def template_supports_system(template):
    """Detect whether a Jinja chat template explicitly rejects or omits the system role."""
    if not isinstance(template, str) or not template:
        return True
    if re.search(r"system\s+role\s+not\s+supported", template, re.I):
        return False
    if not re.search(r"""['"]system['"]""", template):
        return False
    return True


def inspect_template_capabilities(template, architecture="", supports_json_schema=False, model_name=""):
    """Inspect a loaded model's chat template, architecture, and name for tool/reasoning protocol negotiation."""
    tpl = template if isinstance(template, str) else ""
    arch = str(architecture or "").lower()
    name = str(model_name or "")
    if "<function=" in tpl:
        kind = "qwen35_xml"
    elif "<|channel|>" in tpl or "to=self" in tpl:
        kind = "harmony"
    elif "<|tool_call|>" in tpl or "<|tool_call_start|>" in tpl or arch == "granite":
        kind = "granite"
    elif "functools[" in tpl or arch in ("phi3", "phi4", "phimoe"):
        kind = "phi"
    elif "<｜tool▁call▁begin｜>" in tpl or "<|tool_call_begin|>" in tpl or "deepseek" in arch:
        kind = "deepseek"
    elif "[TOOL_CALLS]" in tpl or "mistral" in arch:
        kind = "mistral"
    elif "<start_function_call>" in tpl or "<|tool_call>" in tpl:
        kind = "gemma"
    elif "<tool_call>" in tpl:
        kind = "hermes_json"
    elif "<|python_tag|>" in tpl:
        kind = "llama_python"
    elif re.search(r"system\s+role\s+not\s+supported", tpl, re.I) or "gemma" in arch:
        kind = "gemma"
    else:
        kind = "generic"
    has_thinking = bool(
        re.search(r"<think>|<thought>|<reasoning>|<analysis>|to=self|<\|channel\|>|<\|begin_of_thought\|>", tpl, re.I)
        or arch in ("qwen3", "qwen35", "qwen3_moe")
        or re.search(r"\b(?:r1|qwq|thinking|reasoning)\b|r1[-_ ]distill", name, re.I)
        or ("<｜Assistant｜>" in tpl and "deepseek" in f"{arch} {name}".lower())
    )
    # Require actual Jinja tool control-flow or defined-check, not stray comments mentioning "tools".
    supports_template_tools = bool(
        re.search(
            r"\{%-?\s*(?:if|elif|for)\b[^%}]*\btools\b|\btools\b\s*(?:is\s+defined|\|\s*length|\band\b|\bor\b)",
            tpl,
        )
    )
    message_tools_field = bool(
        re.search(r"""['"]tools['"]\s+in\s+message|message\[['"]tools['"]\]""", tpl)
    )
    return {
        "chatTemplateKind": kind,
        "hasThinking": has_thinking,
        "supportsSystem": template_supports_system(tpl),
        "supportsJsonSchema": bool(supports_json_schema),
        "supportsTemplateTools": supports_template_tools,
        "messageToolsField": message_tools_field,
        "architecture": arch or None,
    }


def render_chat(tokenizer, chat, supports_template_tools=True):
    messages = chat["messages"]
    tools = chat.get("tools")
    has_tools = isinstance(tools, list) and len(tools) > 0
    raw_tpl = getattr(tokenizer, "chat_template", "")
    tpl = raw_tpl if isinstance(raw_tpl, str) else ""
    tpl_kind = "phi" if re.search(r"""['"]tools['"]\s+in\s+message|message\[['"]tools['"]\]""", tpl) else ("granite" if "<|tool_call|>" in tpl else "")
    if has_tools and not supports_template_tools:
        messages = normalize_tool_messages(inject_protocol_tools_if_needed(messages, tools, False), kind=tpl_kind)
        has_tools = False
    elif has_tools and tpl_kind == "phi":
        messages = _attach_message_tools_field(messages, tools)
        if not re.search(r"tool_calls", tpl):
            messages = normalize_tool_messages(messages, kind="phi")
    elif has_tools and tpl_kind == "granite":
        messages = _ensure_granite_tool_instructions(messages, tools)
        if not re.search(r"tool_calls", tpl):
            messages = normalize_tool_messages(messages, kind="granite")
    if not template_supports_system(tpl):
        messages = fold_system_messages(messages)
    kwargs = {"tokenize": False, "add_generation_prompt": True}
    if has_tools:
        kwargs["tools"] = tools
        if "tools_in_user_message" in tpl:
            kwargs["tools_in_user_message"] = False
    try:
        return tokenizer.apply_chat_template(messages, **kwargs)
    except Exception as err:
        err_low = str(err).lower()
        if "system" in err_low:
            try:
                return tokenizer.apply_chat_template(fold_system_messages(messages), **kwargs)
            except Exception:
                pass
        if has_tools:
            plain_msgs = normalize_tool_messages(fold_system_messages(messages) if "system" in err_low else messages, kind=tpl_kind)
            return tokenizer.apply_chat_template(plain_msgs, tokenize=False, add_generation_prompt=True)
        raise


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
        arch = ""
        try:
            with open(os.path.join(path, "config.json"), encoding="utf-8") as f:
                arch = str(json.load(f).get("model_type") or "")
        except (OSError, ValueError):
            pass
        self.capabilities = inspect_template_capabilities(
            getattr(self.tokenizer, "chat_template", "") or "",
            architecture=arch,
            supports_json_schema=False,
            model_name=os.path.basename(path),
        )
        try:
            engine_args = EngineArgs(
                model=path, trust_remote_code=False, load_format="safetensors",
                dtype="half" if kind in ("awq", "gptq") else "auto",
                max_model_len=self.context["capacity"], max_num_seqs=1, enforce_eager=True,
                enable_prefix_caching=True,
            )
        except TypeError:
            engine_args = EngineArgs(
                model=path, trust_remote_code=False, load_format="safetensors",
                dtype="half" if kind in ("awq", "gptq") else "auto",
                max_model_len=self.context["capacity"], max_num_seqs=1, enforce_eager=True,
            )
        self.engine = LLMEngine.from_engine_args(engine_args)

    def stream(self, chat, stop, usage=None):
        from uuid import uuid4
        from vllm import SamplingParams
        with self.lock:
            prompt = render_chat(self.tokenizer, chat, self.capabilities.get("supportsTemplateTools", False))
            self.prompt_tail = prompt[-80:] if isinstance(prompt, str) else ""
            ids = self.tokenizer.encode(prompt, add_special_tokens=False)
            if usage is not None:
                usage["prompt_tokens"] = len(ids)
            limit = reply_budget(self.context, chat, len(ids))
            sp_kwargs = {"max_tokens": limit, "temperature": float(chat["temperature"])}
            if isinstance(chat.get("top_p"), (int, float)):
                sp_kwargs["top_p"] = float(chat["top_p"])
            if isinstance(chat.get("top_k"), int) and chat["top_k"] > 0:
                sp_kwargs["top_k"] = chat["top_k"]
            if isinstance(chat.get("stop"), list) and all(isinstance(s, str) for s in chat["stop"]):
                sp_kwargs["stop"] = chat["stop"][:8]
            rid = uuid4().hex
            self.engine.add_request(rid, {"prompt_token_ids": ids}, SamplingParams(**sp_kwargs))
            emitted = 0
            try:
                while self.engine.has_unfinished_requests() and not stop.is_set():
                    for result in self.engine.step():
                        if result.request_id == rid and result.outputs:
                            out = result.outputs[0]
                            if usage is not None and getattr(out, "token_ids", None) is not None:
                                usage["completion_tokens"] = len(out.token_ids)
                            if usage is not None and getattr(out, "finish_reason", None):
                                usage["finish_reason"] = out.finish_reason
                            text = out.text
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
        arch = ""
        try:
            with open(os.path.join(path, "config.json"), encoding="utf-8") as f:
                arch = str(json.load(f).get("model_type") or "")
        except (OSError, ValueError):
            pass
        self.capabilities = inspect_template_capabilities(
            getattr(self.template, "chat_template", "") or "",
            architecture=arch,
            supports_json_schema=False,
            model_name=os.path.basename(path),
        )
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

    def stream(self, chat, stop, usage=None):
        with self.lock:
            text = render_chat(self.template, chat, self.capabilities.get("supportsTemplateTools", False))
            self.prompt_tail = text[-80:]
            ids = self.tokenizer.encode(text, add_bos=False, encode_special_tokens=True)
            if usage is not None:
                usage["prompt_tokens"] = int(ids.shape[-1])
            limit = reply_budget(self.context, chat, ids.shape[-1])
            temp = float(chat["temperature"])
            top_p = float(chat["top_p"]) if isinstance(chat.get("top_p"), (int, float)) else 0.95
            if self.v3:
                from exllamav3 import Job, TopPSampler
                job = Job(input_ids=ids, max_new_tokens=limit, stop_conditions=self.stops,
                          sampler=TopPSampler(temperature=temp, top_p=top_p))
                self.generator.enqueue(job)
                hit_eos = False
                try:
                    while self.generator.num_remaining_jobs() and not stop.is_set():
                        for result in self.generator.iterate():
                            if result.get("eos"):
                                hit_eos = True
                                if usage is not None and type(result.get("new_tokens")) is int:
                                    usage["completion_tokens"] = result["new_tokens"]
                            if result.get("text"):
                                yield result["text"]
                    if usage is not None and not stop.is_set():
                        gen = usage.get("completion_tokens", 0)
                        usage["finish_reason"] = "length" if (not hit_eos and gen >= limit) else "stop"
                finally:
                    if self.generator.num_remaining_jobs():
                        self.generator.cancel(job)
            else:
                from exllamav2.generator import ExLlamaV2Sampler
                settings = ExLlamaV2Sampler.Settings()
                settings.temperature = temp
                if isinstance(chat.get("top_p"), (int, float)):
                    settings.top_p = top_p
                if isinstance(chat.get("top_k"), int) and chat["top_k"] > 0:
                    settings.top_k = chat["top_k"]
                self.generator.set_stop_conditions(self.stops)
                self.generator.begin_stream_ex(ids, settings)
                hit_eos = False
                for _ in range(limit):
                    if stop.is_set():
                        break
                    result = self.generator.stream_ex()
                    ids_in_chunk = result.get("chunk_token_ids")
                    if usage is not None and hasattr(ids_in_chunk, "numel"):
                        usage["completion_tokens"] = usage.get("completion_tokens", 0) + int(ids_in_chunk.numel())
                    if result["chunk"]:
                        yield result["chunk"]
                    if result["eos"]:
                        hit_eos = True
                        break
                if usage is not None and not stop.is_set():
                    usage["finish_reason"] = "stop" if hit_eos else "length"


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
