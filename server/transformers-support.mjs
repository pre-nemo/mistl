// MODEL_FOR_CAUSAL_LM_MAPPING_NAMES keys from Transformers 4.57.6 and 5.27.1.
// Only the Colab worker is managed. Local installations can have other versions.
// Update together with ensure_dependencies in colab_worker.py.
const common = new Set(
  `
 apertus arcee aria_text bamba bart bert bert-generation big_bird bigbird_pegasus biogpt
 bitnet blenderbot blenderbot-small bloom blt camembert codegen cohere cohere2 cpmant ctrl
 data2vec-text dbrx deepseek_v2 deepseek_v3 diffllama doge dots1 electra emu3 ernie ernie4_5
 ernie4_5_moe exaone4 falcon falcon_h1 falcon_mamba flex_olmo fuyu gemma gemma2 gemma3
 gemma3_text gemma3n gemma3n_text git glm glm4 glm4_moe got_ocr2 gpt-sw3 gpt2 gpt_bigcode
 gpt_neo gpt_neox gpt_neox_japanese gpt_oss gptj granite granitemoe granitemoehybrid
 granitemoeshared helium hunyuan_v1_dense hunyuan_v1_moe jamba jetmoe lfm2 llama llama4
 llama4_text longcat_flash mamba mamba2 marian mbart megatron-bert minimax ministral mistral
 mixtral mllama modernbert-decoder moshi mpt musicgen musicgen_melody mvp nemotron olmo olmo2
 olmo3 olmoe openai-gpt opt pegasus persimmon phi phi3 phi4_multimodal phimoe plbart
 prophetnet qwen2 qwen2_moe qwen3 qwen3_moe qwen3_next recurrent_gemma reformer rembert
 roberta roberta-prelayernorm roc_bert roformer rwkv seed_oss smollm3 stablelm starcoder2
 trocr vaultgemma whisper xglm xlm xlm-roberta xlm-roberta-xl xlnet xlstm xmod zamba zamba2
`
    .trim()
    .split(/\s+/),
)
const legacy = new Set(
  `
 code_llama mega open-llama qdqbert speech_to_text_2 transfo-xl xlm-prophetnet
`
    .trim()
    .split(/\s+/),
)
const modern = new Set(
  `
 afmoe apertus1p5_text axk1 axk2 bailing_hybrid beam cohere2_moe cohere_compass_text cwm
 deepseek_v32 deepseek_v4 dory dots3_note dots3_note_text ergo exaone exaone_moe flint gemma4
 gemma4_assistant gemma4_text gemma4_unified gemma4_unified_assistant gemma4_unified_text
 glm4_moe_lite glm_moe_dsa granite_swa granitemoe_swa hrm_text hy_v3 hy_v4 hyperclovax
 inkling2_loop_text inkling2_text inkling_text internlm3 iquestcoder jais2 kimi_linear
 kolibri1 kolibri1_1 laguna lara_mini lfm2_moe lfm3 mellum mimo_v2_flash minicpm3
 minicpm5_moe minimax_m2 minimax_m3_vl_text ministral3 moss_transcribe_diarize nanochat
 nemotron_h olmo_hybrid param2moe qwen3_5 qwen3_5_moe qwen3_5_moe_text qwen3_5_text qwen4
 qwen4_exp qwen4_exp_text qwen4_moe qwen4_moe_text qwen4_text sarvam_mla sarvam_moe
 solar_open youtu zaya
`
    .trim()
    .split(/\s+/),
)

// These native conditional classes can take text through the same chat path.
const conditional = new Map([
  ["gemma3", "Gemma3"],
  ["gemma3n", "Gemma3n"],
  ["mistral3", "Mistral3"],
  ["qwen2_vl", "Qwen2VL"],
  ["qwen2_5_vl", "Qwen2_5_VL"],
  ["qwen3_vl", "Qwen3VL"],
  ["qwen3_vl_moe", "Qwen3VLMoe"],
])
const modernConditional = new Map([
  ["gemma4", "Gemma4"],
  ["gemma4_unified", "Gemma4Unified"],
  ["qwen3_5", "Qwen3_5"],
  ["qwen3_5_moe", "Qwen3_5Moe"],
  ["qwen4", "Qwen4"],
  ["qwen4_exp", "Qwen4Exp"],
  ["qwen4_moe", "Qwen4Moe"],
  ["mistral_large4", "MistralLarge4"],
])

export function textConditional(arch) {
  return [...conditional.values(), ...modernConditional.values()].some(
    (name) => arch === name + "ForConditionalGeneration",
  )
}

export function transformersSupport(config) {
  const id = config.model_type
  if (
    [
      "musicgen",
      "musicgen_melody",
      "whisper",
      "speech_to_text_2",
      "gemma4_assistant",
      "gemma4_unified_assistant",
    ].includes(id)
  )
    return { colabIssue: "Choose a full text chat model." }
  const arch = config.architectures?.[0]
  const imageText = textConditional(arch)
  if (
    imageText &&
    modernConditional.has(id) &&
    arch === modernConditional.get(id) + "ForConditionalGeneration"
  )
    return { transformersVersion: "5.27.1" }
  if (imageText && conditional.has(id) && arch === conditional.get(id) + "ForConditionalGeneration")
    return {}
  if (!imageText && common.has(id)) return {}
  if (!imageText && modern.has(id)) return { transformersVersion: "5.27.1" }
  if (!imageText && legacy.has(id)) return { transformersVersion: "4.57.6" }
  return {
    colabIssue: config.auto_map
      ? "This model needs custom repository code. Choose a version with built-in support."
      : "Colab’s Transformers build doesn’t recognize this architecture.",
  }
}
