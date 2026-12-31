import { useState } from "react"
import { Check, ChevronDown, SlidersHorizontal } from "lucide-react"
import { Popover } from "radix-ui"
import { Button } from "../ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu"
import { emptyFilters, sizes, type Filters, type Sort } from "@/lib/models"

export function Order({ sort, order }: { sort: Sort; order: (s: Sort) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost" className="sort-button">
          {sort}
          <ChevronDown className="caret" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {(["Picks", "Trending", "Popular", "Newest"] as Sort[]).map((s) => (
          <DropdownMenuItem key={s} onSelect={() => order(s)}>
            {s}
            {sort === s && <Check className="ml-auto" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const options = {
  size: Object.keys(sizes),
  family: ["qwen3", "qwen2", "llama", "phi3", "mistral", "olmo2", "gemma2"],
  license: ["apache-2.0", "mit", "cc-by-4.0", "llama3.1", "gemma"],
  format: ["Original", "Quantized", "GGUF", "GPTQ", "AWQ", "FP8", "bitsandbytes", "EXL2", "EXL3", "MLX"],
}
const labels = { size: "Parameters", family: "Architecture", license: "License", format: "Weights" }
const names: Record<string, string> = {
  bitsandbytes: "BNB",
  qwen3: "Qwen 3",
  qwen2: "Qwen 2",
  llama: "Llama",
  phi3: "Phi 3",
  mistral: "Mistral",
  olmo2: "OLMo 2",
  gemma2: "Gemma 2",
  "apache-2.0": "Apache 2.0",
  mit: "MIT",
  "cc-by-4.0": "CC BY 4.0",
  "llama3.1": "Llama 3.1",
  gemma: "Gemma",
}
export function FiltersButton({
  filters,
  apply,
  active,
}: {
  filters: Filters
  apply: (next: Filters) => void
  active: number
}) {
  const [draft, set] = useState(filters)
  const [open, show] = useState(false)
  return (
    <Popover.Root
      open={open}
      onOpenChange={(value) => {
        if (value) set(filters)
        show(value)
      }}
    >
      <Popover.Trigger asChild>
        <Button size="icon" variant="ghost" className="filters-button" aria-label="Filters">
          <SlidersHorizontal />
          {active > 0 && <span>{active}</span>}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label="Filter models"
          sideOffset={8}
          align="end"
          collisionPadding={12}
          className="model-filters"
        >
          {(Object.keys(options) as (keyof Filters)[]).map((field) => (
            <fieldset key={field}>
              <legend>{labels[field]}</legend>
              {options[field].map((opt) => (
                <Button
                  key={opt}
                  variant="ghost"
                  size="sm"
                  aria-pressed={draft[field] === opt}
                  onClick={() => set({ ...draft, [field]: draft[field] === opt ? "" : opt })}
                >
                  {names[opt] || opt}
                </Button>
              ))}
            </fieldset>
          ))}
          <div className="flex justify-between items-center">
            <Button variant="ghost" size="sm" onClick={() => set(emptyFilters)}>
              Reset
            </Button>
            <Button
              size="sm"
              onClick={() => {
                apply(draft)
                show(false)
              }}
            >
              Apply filters
            </Button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
