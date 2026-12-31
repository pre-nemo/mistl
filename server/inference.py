"""Shared inference for the optional local server and the GPU notebook."""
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
                   "<|begin_of_thought|>", "<|end_of_thought|>", "<|begin_of_solution|>", "<|end_of_solution|>"}
        self.keep = {i: token for token, i in tokenizer.get_added_vocab().items() if token.lower() in markers}

    def decode(self, ids, **kwargs):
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

    def stream(self, chat, stop):
        text = self.tokenizer.apply_chat_template(
            chat["messages"], tokenize=False, add_generation_prompt=True
        )
        self.prompt_tail = text[-80:]
        inputs = self.tokenizer(text, return_tensors="pt", add_special_tokens=False)
        limit = self.reply_budget(chat, inputs.input_ids.shape[-1])
        output = TextIteratorStreamer(self.output_decoder, skip_prompt=True, skip_special_tokens=True)
        errors = []

        @torch.inference_mode()
        def run():
            try:
                with self.lock:
                    if stop.is_set():
                        output.end()
                        return
                    self.model.generate(
                        **inputs.to(self.device),
                        do_sample=True,
                        temperature=float(chat["temperature"]),
                        max_new_tokens=limit,
                        pad_token_id=self.tokenizer.eos_token_id,
                        streamer=output,
                        stopping_criteria=StoppingCriteriaList([Cancel(stop)]),
                    )
            except Exception as error:
                errors.append(error)
                output.end()

        worker = Thread(target=run, daemon=True)
        worker.start()
        try:
            for part in output:
                if stop.is_set():
                    break
                if part:
                    yield part
            if errors:
                raise errors[0]
        finally:
            stop.set()
            worker.join()
