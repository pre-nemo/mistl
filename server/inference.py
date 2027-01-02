"""Shared inference for the optional local server and the GPU notebook."""
import re
from threading import Event, Lock, Thread
from importlib.util import find_spec

import torch
from transformers import (
    AutoModelForCausalLM,
    AutoTokenizer,
    StoppingCriteria,
    StoppingCriteriaList,
    TextIteratorStreamer,
)


class Cancel(StoppingCriteria):
    def __init__(self, stop):
        self.stop = stop

    def __call__(self, input_ids, scores, **kwargs):
        return self.stop.is_set()


class ReplyDecoder:
    """Keep reasoning delimiters even when a tokenizer marks them special."""
    def __init__(self, tokenizer):
        self.tokenizer = tokenizer
        markers = {"<think>", "</think>", "<thinking>", "</thinking>", "<reasoning>", "</reasoning>",
                   "<thought>", "</thought>", "<analysis>", "</analysis>", "<|channel>", "<channel|>",
                   "<|begin_of_thought|>", "<|end_of_thought|>", "<|begin_of_solution|>", "<|end_of_solution|>",
                   "<|start|>", "<|end|>", "<|channel|>", "<|message|>", "<|return|>", "<|call|>", "<|constrain|>",
                   "<tool_call>", "</tool_call>", "<|python_tag|>", "<|eom_id|>", "[TOOL_CALLS]",
                   "<start_function_call>", "<end_function_call>", "<|tool_call>", "<tool_call|>", "<escape>",
                   "<|tool_call|>", "<|/tool_call|>", "<|tool_call_start|>", "<|tool_call_end|>",
                   "<｜tool▁calls▁begin｜>", "<｜tool▁call▁begin｜>", "<｜tool▁sep｜>",
                   "<｜tool▁call▁end｜>", "<｜tool▁calls▁end｜>"}
        self.keep = {i: token for token, i in tokenizer.get_added_vocab().items() if token.lower() in markers}

    def decode(self, ids, **kwargs):
        if isinstance(ids, int):
            ids = [ids]
        elif hasattr(ids, "tolist"):
            ids = ids.tolist()
            if isinstance(ids, int):
                ids = [ids]
        parts = []
        start = 0
        for index, token in enumerate(ids):
            if token in self.keep:
                if index > start:
                    parts.append(self.tokenizer.decode(ids[start:index], **kwargs))
                parts.append(self.keep[token])
                start = index + 1
        if start < len(ids):
            parts.append(self.tokenizer.decode(ids[start:], **kwargs))
        return "".join(parts)


class CountedStreamer(TextIteratorStreamer):
    """Queue cumulative token counts alongside decoder output, including buffered IDs."""
    generated = 0

    def put(self, value):
        if not self.next_tokens_are_prompt:
            self.generated += int(value.numel())
        super().put(value)

    def on_finalized_text(self, text, stream_end=False):
        super().on_finalized_text((text, self.generated), stream_end)


class ChatModel:
    def __init__(self, model_id, four_bit=False, progress=None, packed=False, revision=None, token=False,
                 conditional=False):
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.lock = Lock()
        self.tokenizer = AutoTokenizer.from_pretrained(model_id, trust_remote_code=False, revision=revision, token=token)
        decoder = ReplyDecoder(self.tokenizer)
        self.output_decoder = decoder if decoder.keep else self.tokenizer
        if not self.tokenizer.chat_template:
            raise ValueError("Choose an instruct or chat model with a chat template.")
        tpl = self.tokenizer.chat_template if isinstance(self.tokenizer.chat_template, str) else ""
        # Reuse engines.py capability inspection across local, Colab (mistl_engines), and notebook cells.
        _inspect = globals().get("inspect_template_capabilities")
        if _inspect is None:
            try:
                from mistl_engines import inspect_template_capabilities as _inspect
            except ImportError:
                try:
                    from engines import inspect_template_capabilities as _inspect
                except ImportError:
                    _inspect = None
        if _inspect is not None:
            self.capabilities = _inspect(tpl, architecture="", supports_json_schema=False)
        else:
            if "<function=" in tpl:
                tpl_kind = "qwen35_xml"
            elif "<|channel|>" in tpl or "to=self" in tpl:
                tpl_kind = "harmony"
            elif "<|tool_call|>" in tpl or "<|tool_call_start|>" in tpl:
                tpl_kind = "granite"
            elif "functools[" in tpl:
                tpl_kind = "phi"
            elif "<｜tool▁call▁begin｜>" in tpl or "<|tool_call_begin|>" in tpl:
                tpl_kind = "deepseek"
            elif "[TOOL_CALLS]" in tpl:
                tpl_kind = "mistral"
            elif "<start_function_call>" in tpl or "<|tool_call>" in tpl:
                tpl_kind = "gemma"
            elif "<tool_call>" in tpl:
                tpl_kind = "hermes_json"
            elif "<|python_tag|>" in tpl:
                tpl_kind = "llama_python"
            else:
                tpl_kind = "generic"
            self.capabilities = {
                "chatTemplateKind": tpl_kind,
                "hasThinking": any(m in tpl.lower() for m in ("<think>", "<thought>", "<reasoning>", "<analysis>", "to=self", "<|channel|>", "<|begin_of_thought|>")),
                "supportsSystem": "system role not supported" not in tpl.lower(),
                "supportsJsonSchema": False,
                "supportsTemplateTools": bool(re.search(r"\{%-?\s*(?:if|elif|for)\b[^%}]*\btools\b|\btools\b\s*(?:is\s+defined|\|\s*length|\band\b|\bor\b)", tpl)),
                "architecture": None,
            }
        if progress:
            progress("weights")
        dtype = torch.float32
        if self.device == "cuda":
            dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
        options = {"dtype": dtype, "use_safetensors": True, "trust_remote_code": False,
                   "token": token, "revision": revision}
        if (packed or four_bit) and self.device != "cuda":
            raise ValueError("Quantized loading needs a CUDA GPU.")
        # Stream large checkpoints directly onto the GPU when Accelerate is installed.
        if self.device == "cuda" and (packed or four_bit or find_spec("accelerate")):
            options["device_map"] = {"": 0}
        if four_bit:
            from transformers import BitsAndBytesConfig
            options["quantization_config"] = BitsAndBytesConfig(
                load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=dtype,
                bnb_4bit_use_double_quant=True,
            )
        model_class = AutoModelForCausalLM
        if conditional:
            # Use the checkpoint's native language + vision class for text chat.
            # No image placeholder, synthetic message or extra instruction is added.
            from transformers import AutoModelForImageTextToText
            model_class = AutoModelForImageTextToText
        self.model = model_class.from_pretrained(model_id, **options)
        if "device_map" not in options:
            self.model.to(self.device)
        self.model.eval()

    def stream(self, chat, stop, usage=None):
        messages = chat["messages"]
        tools = chat.get("tools")
        has_tools = isinstance(tools, list) and len(tools) > 0
        tpl_kwargs = {"tokenize": False, "add_generation_prompt": True}
        if has_tools:
            tpl_kwargs["tools"] = tools

        def fold_sys(msgs):
            system_parts = []
            rest = []
            leading = True
            for msg in msgs:
                if leading and msg.get("role") == "system":
                    if msg.get("content"):
                        system_parts.append(msg["content"])
                    continue
                leading = False
                rest.append(dict(msg))
            if system_parts:
                prefix = "\n\n".join(system_parts)
                for msg in rest:
                    if msg.get("role") == "user":
                        msg["content"] = f"{prefix}\n\n{msg.get('content') or ''}".strip()
                        return rest
                rest.insert(0, {"role": "user", "content": prefix})
            return rest if system_parts else [dict(m) for m in msgs]

        def plain_tools(msgs):
            import json as _json
            out = []
            for msg in msgs:
                role = msg.get("role")
                if role == "tool":
                    out.append({"role": "user", "content": f"<tool_result name=\"{msg.get('name') or 'tool'}\">\n{msg.get('content') or ''}\n</tool_result>"})
                elif role == "assistant" and isinstance(msg.get("tool_calls"), list) and msg["tool_calls"]:
                    parts = [str(msg["content"])] if msg.get("content") else []
                    for tc in msg["tool_calls"]:
                        fn = tc.get("function") if isinstance(tc, dict) else {}
                        parts.append(f"<tool_call>{_json.dumps({'name': (fn or {}).get('name', ''), 'arguments': (fn or {}).get('arguments', '{}')}, ensure_ascii=False)}</tool_call>")
                    out.append({"role": "assistant", "content": "\n".join(parts)})
                else:
                    out.append(dict(msg))
            return out

        try:
            text = self.tokenizer.apply_chat_template(messages, **tpl_kwargs)
        except Exception as err:
            err_low = str(err).lower()
            try:
                text = self.tokenizer.apply_chat_template(
                    fold_sys(messages) if "system" in err_low else messages,
                    **({} if not has_tools else {"tools": tools}),
                    tokenize=False, add_generation_prompt=True,
                )
            except Exception:
                text = self.tokenizer.apply_chat_template(
                    plain_tools(fold_sys(messages) if "system" in err_low else messages),
                    tokenize=False, add_generation_prompt=True,
                )
        self.prompt_tail = text[-80:]
        inputs = self.tokenizer(text, return_tensors="pt", add_special_tokens=False)
        limit = self.reply_budget(chat, inputs.input_ids.shape[-1])
        if usage is not None:
            usage["prompt_tokens"] = int(inputs.input_ids.shape[-1])
        output = CountedStreamer(self.output_decoder, skip_prompt=True, skip_special_tokens=True)
        errors = []

        @torch.inference_mode()
        def run():
            try:
                with self.lock:
                    if stop.is_set():
                        output.end()
                        return
                    temp = float(chat["temperature"])
                    gen_kwargs = {
                        "do_sample": temp > 0,
                        "max_new_tokens": limit,
                        "pad_token_id": self.tokenizer.eos_token_id,
                        "streamer": output,
                        "stopping_criteria": StoppingCriteriaList([Cancel(stop)]),
                    }
                    if temp > 0:
                        gen_kwargs["temperature"] = temp
                        if isinstance(chat.get("top_p"), (int, float)):
                            gen_kwargs["top_p"] = float(chat["top_p"])
                        if isinstance(chat.get("top_k"), int) and chat["top_k"] > 0:
                            gen_kwargs["top_k"] = chat["top_k"]
                    self.model.generate(**inputs.to(self.device), **gen_kwargs)
            except Exception as error:
                errors.append(error)
                output.end()

        worker = Thread(target=run, daemon=True)
        worker.start()
        try:
            for part, generated in output:
                if stop.is_set():
                    break
                if usage is not None:
                    usage["completion_tokens"] = generated
                if part:
                    yield part
            if errors:
                raise errors[0]
            if usage is not None and not stop.is_set():
                usage["finish_reason"] = "length" if output.generated >= limit else "stop"
        finally:
            stop.set()
            worker.join()
