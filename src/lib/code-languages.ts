// Deterministic code language registry, alias normalization, and conservative
// fallback detection. Maps directly onto Mistl's existing fileTypes icon registry
// and lowlight/highlight.js worker grammars — zero duplicate SVG assets.

export type ResolvedCodeLanguage = {
  id: string
  workerLang: string
  label: string
  iconPath: string
  detected: boolean
}

type LangEntry = {
  id: string
  workerLang: string
  label: string
  iconPath: string
  aliases: string[]
}

const LANG_ENTRIES: LangEntry[] = [
  { id: "javascript", workerLang: "javascript", label: "JavaScript", iconPath: "index.js", aliases: ["js", "javascript", "mjs", "cjs", "node"] },
  { id: "jsx", workerLang: "javascript", label: "JSX", iconPath: "App.jsx", aliases: ["jsx", "react"] },
  { id: "typescript", workerLang: "typescript", label: "TypeScript", iconPath: "index.ts", aliases: ["ts", "typescript", "mts", "cts"] },
  { id: "tsx", workerLang: "typescript", label: "TSX", iconPath: "App.tsx", aliases: ["tsx"] },
  { id: "python", workerLang: "python", label: "Python", iconPath: "main.py", aliases: ["py", "python", "python3", "py3"] },
  { id: "html", workerLang: "xml", label: "HTML", iconPath: "index.html", aliases: ["html", "htm", "xhtml"] },
  { id: "css", workerLang: "css", label: "CSS", iconPath: "styles.css", aliases: ["css"] },
  { id: "scss", workerLang: "scss", label: "SCSS", iconPath: "styles.scss", aliases: ["scss", "sass"] },
  { id: "less", workerLang: "less", label: "Less", iconPath: "styles.less", aliases: ["less"] },
  { id: "vue", workerLang: "xml", label: "Vue", iconPath: "App.vue", aliases: ["vue"] },
  { id: "svelte", workerLang: "xml", label: "Svelte", iconPath: "App.svelte", aliases: ["svelte"] },
  { id: "astro", workerLang: "xml", label: "Astro", iconPath: "index.astro", aliases: ["astro"] },
  { id: "json", workerLang: "json", label: "JSON", iconPath: "data.json", aliases: ["json", "jsonc", "json5"] },
  { id: "yaml", workerLang: "yaml", label: "YAML", iconPath: "config.yaml", aliases: ["yaml", "yml"] },
  { id: "toml", workerLang: "ini", label: "TOML", iconPath: "config.toml", aliases: ["toml"] },
  { id: "ini", workerLang: "ini", label: "INI", iconPath: "config.ini", aliases: ["ini", "cfg", "conf", "env", "dotenv"] },
  { id: "xml", workerLang: "xml", label: "XML", iconPath: "data.xml", aliases: ["xml", "rss", "atom", "plist"] },
  { id: "svg", workerLang: "xml", label: "SVG", iconPath: "icon.svg", aliases: ["svg"] },
  { id: "sql", workerLang: "sql", label: "SQL", iconPath: "query.sql", aliases: ["sql", "postgresql", "postgres", "psql", "mysql", "sqlite", "plsql"] },
  { id: "rust", workerLang: "rust", label: "Rust", iconPath: "main.rs", aliases: ["rs", "rust"] },
  { id: "go", workerLang: "go", label: "Go", iconPath: "main.go", aliases: ["go", "golang"] },
  { id: "java", workerLang: "java", label: "Java", iconPath: "Main.java", aliases: ["java"] },
  { id: "kotlin", workerLang: "kotlin", label: "Kotlin", iconPath: "Main.kt", aliases: ["kt", "kts", "kotlin"] },
  { id: "swift", workerLang: "swift", label: "Swift", iconPath: "Main.swift", aliases: ["swift"] },
  { id: "scala", workerLang: "scala", label: "Scala", iconPath: "Main.scala", aliases: ["scala"] },
  { id: "c", workerLang: "c", label: "C", iconPath: "main.c", aliases: ["c", "h"] },
  { id: "cpp", workerLang: "cpp", label: "C++", iconPath: "main.cpp", aliases: ["cpp", "c++", "cc", "cxx", "hpp", "hh"] },
  { id: "csharp", workerLang: "csharp", label: "C#", iconPath: "Program.cs", aliases: ["cs", "csharp", "c#", "dotnet"] },
  { id: "ruby", workerLang: "ruby", label: "Ruby", iconPath: "main.rb", aliases: ["rb", "ruby"] },
  { id: "php", workerLang: "php", label: "PHP", iconPath: "index.php", aliases: ["php"] },
  { id: "bash", workerLang: "bash", label: "Shell", iconPath: "script.sh", aliases: ["sh", "bash", "zsh", "shell", "console", "terminal"] },
  { id: "fish", workerLang: "fish", label: "Fish", iconPath: "config.fish", aliases: ["fish"] },
  { id: "powershell", workerLang: "powershell", label: "PowerShell", iconPath: "script.ps1", aliases: ["ps1", "powershell", "pwsh", "ps"] },
  { id: "dos", workerLang: "dos", label: "Batch", iconPath: "script.bat", aliases: ["bat", "cmd", "dos", "batch"] },
  { id: "dockerfile", workerLang: "dockerfile", label: "Dockerfile", iconPath: "Dockerfile", aliases: ["dockerfile", "docker"] },
  { id: "makefile", workerLang: "makefile", label: "Makefile", iconPath: "Makefile", aliases: ["makefile", "make", "mk"] },
  { id: "markdown", workerLang: "markdown", label: "Markdown", iconPath: "notes.md", aliases: ["md", "markdown"] },
  { id: "mdx", workerLang: "markdown", label: "MDX", iconPath: "doc.mdx", aliases: ["mdx"] },
  { id: "graphql", workerLang: "graphql", label: "GraphQL", iconPath: "schema.graphql", aliases: ["graphql", "gql"] },
  { id: "protobuf", workerLang: "protobuf", label: "Protobuf", iconPath: "schema.proto", aliases: ["proto", "protobuf"] },
  { id: "latex", workerLang: "latex", label: "LaTeX", iconPath: "doc.tex", aliases: ["tex", "latex"] },
  { id: "lua", workerLang: "lua", label: "Lua", iconPath: "init.lua", aliases: ["lua"] },
  { id: "dart", workerLang: "dart", label: "Dart", iconPath: "main.dart", aliases: ["dart"] },
  { id: "r", workerLang: "r", label: "R", iconPath: "analysis.r", aliases: ["r"] },
  { id: "csv", workerLang: "csv", label: "CSV", iconPath: "data.csv", aliases: ["csv"] },
  { id: "tsv", workerLang: "tsv", label: "TSV", iconPath: "data.tsv", aliases: ["tsv"] },
  { id: "diff", workerLang: "diff", label: "Diff", iconPath: "changes.txt", aliases: ["diff", "patch"] },
  { id: "plaintext", workerLang: "plaintext", label: "Plain text", iconPath: "notes.txt", aliases: ["text", "txt", "plain", "plaintext", "none"] },
]

const ALIAS_MAP = new Map<string, LangEntry>()
for (const entry of LANG_ENTRIES) {
  for (const alias of entry.aliases) {
    ALIAS_MAP.set(alias, entry)
  }
}

const PLAIN: ResolvedCodeLanguage = {
  id: "plaintext",
  workerLang: "plaintext",
  label: "Plain text",
  iconPath: "notes.txt",
  detected: false,
}

// Conservative, deterministic structural detection ONLY when a fenced block omits a language tag.
// Never guesses aggressively on plain prose or ambiguous snippets — falls back to Plain text.
export function detectLanguageDeterministically(code: string): LangEntry | null {
  const sample = code.trim().slice(0, 4000)
  if (sample.length < 12) return null

  if (/^<!doctype\s+html\b/i.test(sample) || /^<html[\s>]/i.test(sample)) {
    return ALIAS_MAP.get("html")!
  }
  if (/^<svg[\s>]/i.test(sample) && /<\/svg>\s*$/i.test(sample)) {
    return ALIAS_MAP.get("svg")!
  }
  if (/^<\?xml\b/i.test(sample)) {
    return ALIAS_MAP.get("xml")!
  }
  if (/^#!\/(?:usr\/bin\/env\s+)?(?:ba|z|da)?sh\b/.test(sample)) {
    return ALIAS_MAP.get("bash")!
  }
  if (/^#!\/(?:usr\/bin\/env\s+)?python3?\b/.test(sample)) {
    return ALIAS_MAP.get("python")!
  }
  if (
    (sample.startsWith("{") && sample.endsWith("}")) ||
    (sample.startsWith("[") && sample.endsWith("]"))
  ) {
    if (sample.includes('"') && sample.length <= 24_000) {
      try {
        const parsed = JSON.parse(sample)
        if (parsed && typeof parsed === "object") return ALIAS_MAP.get("json")!
      } catch {
        // Not valid JSON; continue structural checks
      }
    }
  }
  if (/^FROM\s+[\w./:-]+/m.test(sample) && /^(?:RUN|COPY|WORKDIR|CMD|ENTRYPOINT|EXPOSE)\s+/m.test(sample)) {
    return ALIAS_MAP.get("dockerfile")!
  }
  if (/^(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(?:OR\s+REPLACE\s+)?TABLE|ALTER\s+TABLE|WITH\s+\w+\s+AS)\b/i.test(sample)) {
    return ALIAS_MAP.get("sql")!
  }
  if (/^\s*#include\s*[<"][\w./-]+[>"]/m.test(sample)) {
    if (/\b(?:std::|iostream|vector<|namespace\s+|template\s*<|class\s+\w+)/.test(sample)) {
      return ALIAS_MAP.get("cpp")!
    }
    return ALIAS_MAP.get("c")!
  }
  if (/^\s*package\s+[a-z_]\w*\s*$/m.test(sample) && /\bfunc\s+(?:\([^)]+\)\s*)?\w+\s*\(/.test(sample)) {
    return ALIAS_MAP.get("go")!
  }
  if (/\bfn\s+main\s*\(\s*\)|\buse\s+std::|\bpub\s+(?:fn|struct|enum|trait)\b|\blet\s+mut\s+\w+/.test(sample)) {
    return ALIAS_MAP.get("rust")!
  }
  if (/^\s*public\s+(?:class|interface|enum|record)\s+\w+/m.test(sample) && /System\.out\.|void\s+main\s*\(/.test(sample)) {
    return ALIAS_MAP.get("java")!
  }
  if (
    /^\s*(?:async\s+)?def\s+[a-zA-Z_]\w*\s*\([^)]*\)\s*(?:->\s*[^:]+)?:/m.test(sample) ||
    (/^\s*from\s+[\w.]+\s+import\s+/m.test(sample) && /^\s*(?:def |class |for |if )/m.test(sample))
  ) {
    return ALIAS_MAP.get("python")!
  }
  if (
    /^\s*(?:export\s+)?(?:interface|type)\s+[A-Z]\w*/m.test(sample) ||
    /\b(?:function|const|let)\s+\w+[^=\n]*:\s*(?:string|number|boolean|void|unknown|Promise<|Record<)/.test(sample)
  ) {
    return /<[A-Z][A-Za-z0-9]*[\s/>]/.test(sample) ? ALIAS_MAP.get("tsx")! : ALIAS_MAP.get("ts")!
  }
  if (
    /^\s*(?:import\s+[\s\S]+?\s+from\s+["']|export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class)\b|const\s+\w+\s*=\s*(?:async\s*)?\()/m.test(sample)
  ) {
    return ALIAS_MAP.get("js")!
  }
  if (
    /^\s*(?::root|@media\s*\(|@(?:keyframes|layer|import)\b|[.#]?[a-zA-Z][\w-]*\s*\{[\s\S]{4,400}[a-z-]+\s*:\s*[^;{}]+;)/m.test(
      sample,
    ) &&
    !sample.includes("function ") &&
    !sample.includes("=>")
  ) {
    return ALIAS_MAP.get("css")!
  }
  if (
    /<(?:div|section|main|header|footer|nav|article|button|form|input|head|body|script|style)\b[^>]*>/i.test(sample) &&
    /<\/(?:div|section|main|header|footer|nav|article|button|form|head|body|script|style)>/i.test(sample)
  ) {
    return ALIAS_MAP.get("html")!
  }
  return null
}

export function resolveCodeLanguage(rawTag = "", code = ""): ResolvedCodeLanguage {
  const cleaned = String(rawTag || "")
    .trim()
    .replace(/^language-/i, "")
    .split(/[\s{:,]/)[0]
    .toLowerCase()

  if (cleaned) {
    const exact = ALIAS_MAP.get(cleaned)
    if (exact) {
      return {
        id: exact.id,
        workerLang: exact.workerLang,
        label: exact.label,
        iconPath: exact.iconPath,
        detected: false,
      }
    }
    // Preserve clean unknown explicit language label while falling back safely to plaintext highlighting.
    const safeLabel = cleaned.slice(0, 24).replace(/[^a-z0-9+#._-]/gi, "")
    return {
      ...PLAIN,
      id: safeLabel || "plaintext",
      label: safeLabel || "Plain text",
    }
  }

  const detected = detectLanguageDeterministically(code)
  if (detected) {
    return {
      id: detected.id,
      workerLang: detected.workerLang,
      label: detected.label,
      iconPath: detected.iconPath,
      detected: true,
    }
  }
  return PLAIN
}
