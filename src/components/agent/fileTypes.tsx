// Keep the icon set inside the lazy workspace UI. Import only the SVGs we render.
// Material Icon Theme (MIT), see public/material-icons.LICENSE.txt.
import documentIcon from "material-icon-theme/icons/document.svg?inline"
import markdownIcon from "material-icon-theme/icons/markdown.svg?inline"
import mdxIcon from "material-icon-theme/icons/mdx.svg?inline"
import asciidocIcon from "material-icon-theme/icons/asciidoc.svg?inline"
import htmlIcon from "material-icon-theme/icons/html.svg?inline"
import cssIcon from "material-icon-theme/icons/css.svg?inline"
import sassIcon from "material-icon-theme/icons/sass.svg?inline"
import lessIcon from "material-icon-theme/icons/less.svg?inline"
import vueIcon from "material-icon-theme/icons/vue.svg?inline"
import svelteIcon from "material-icon-theme/icons/svelte.svg?inline"
import astroIcon from "material-icon-theme/icons/astro.svg?inline"
import javascriptIcon from "material-icon-theme/icons/javascript.svg?inline"
import reactIcon from "material-icon-theme/icons/react.svg?inline"
import typescriptIcon from "material-icon-theme/icons/typescript.svg?inline"
import reactTsIcon from "material-icon-theme/icons/react_ts.svg?inline"
import pythonIcon from "material-icon-theme/icons/python.svg?inline"
import jupyterIcon from "material-icon-theme/icons/jupyter.svg?inline"
import rubyIcon from "material-icon-theme/icons/ruby.svg?inline"
import phpIcon from "material-icon-theme/icons/php.svg?inline"
import javaIcon from "material-icon-theme/icons/java.svg?inline"
import kotlinIcon from "material-icon-theme/icons/kotlin.svg?inline"
import swiftIcon from "material-icon-theme/icons/swift.svg?inline"
import scalaIcon from "material-icon-theme/icons/scala.svg?inline"
import cIcon from "material-icon-theme/icons/c.svg?inline"
import cppIcon from "material-icon-theme/icons/cpp.svg?inline"
import csharpIcon from "material-icon-theme/icons/csharp.svg?inline"
import hIcon from "material-icon-theme/icons/h.svg?inline"
import hppIcon from "material-icon-theme/icons/hpp.svg?inline"
import rustIcon from "material-icon-theme/icons/rust.svg?inline"
import goIcon from "material-icon-theme/icons/go.svg?inline"
import consoleIcon from "material-icon-theme/icons/console.svg?inline"
import powershellIcon from "material-icon-theme/icons/powershell.svg?inline"
import commandIcon from "material-icon-theme/icons/command.svg?inline"
import databaseIcon from "material-icon-theme/icons/database.svg?inline"
import rIcon from "material-icon-theme/icons/r.svg?inline"
import luaIcon from "material-icon-theme/icons/lua.svg?inline"
import dartIcon from "material-icon-theme/icons/dart.svg?inline"
import jsonIcon from "material-icon-theme/icons/json.svg?inline"
import yamlIcon from "material-icon-theme/icons/yaml.svg?inline"
import tomlIcon from "material-icon-theme/icons/toml.svg?inline"
import settingsIcon from "material-icon-theme/icons/settings.svg?inline"
import xmlIcon from "material-icon-theme/icons/xml.svg?inline"
import tableIcon from "material-icon-theme/icons/table.svg?inline"
import graphqlIcon from "material-icon-theme/icons/graphql.svg?inline"
import protoIcon from "material-icon-theme/icons/proto.svg?inline"
import texIcon from "material-icon-theme/icons/tex.svg?inline"
import svgIcon from "material-icon-theme/icons/svg.svg?inline"
import makefileIcon from "material-icon-theme/icons/makefile.svg?inline"
import dockerIcon from "material-icon-theme/icons/docker.svg?inline"
import readmeIcon from "material-icon-theme/icons/readme.svg?inline"
import licenseIcon from "material-icon-theme/icons/license.svg?inline"
import pythonMiscIcon from "material-icon-theme/icons/python-misc.svg?inline"
import npmIcon from "material-icon-theme/icons/npm.svg?inline"
import tsconfigIcon from "material-icon-theme/icons/tsconfig.svg?inline"
import jsconfigIcon from "material-icon-theme/icons/jsconfig.svg?inline"
import pnpmIcon from "material-icon-theme/icons/pnpm.svg?inline"
import typescriptDefIcon from "material-icon-theme/icons/typescript-def.svg?inline"
import viteIcon from "material-icon-theme/icons/vite.svg?inline"

function registry(groups: [string, string, string][]) {
  const types = new Map<string, { icon: string; language: string }>()
  for (const [keys, icon, language] of groups) {
    for (const key of keys.split(" ")) types.set(key, { icon, language })
  }
  return types
}

// One mapping for the tree, preview and diff. Only the language ID reaches the worker.
const extensions = registry([
  ["txt", documentIcon, "plaintext"],
  ["md", markdownIcon, "markdown"],
  ["mdx", mdxIcon, "markdown"],
  ["rst", documentIcon, "rst"],
  ["adoc", asciidocIcon, "asciidoc"],
  ["htm html", htmlIcon, "xml"],
  ["css", cssIcon, "css"],
  ["scss", sassIcon, "scss"],
  ["less", lessIcon, "less"],
  ["vue", vueIcon, "xml"],
  ["svelte", svelteIcon, "xml"],
  ["astro", astroIcon, "xml"],
  ["js cjs mjs", javascriptIcon, "javascript"],
  ["jsx cjsx mjsx", reactIcon, "javascript"],
  ["ts cts mts", typescriptIcon, "typescript"],
  ["tsx ctsx mtsx", reactTsIcon, "typescript"],
  ["py pyi", pythonIcon, "python"],
  ["ipynb", jupyterIcon, "json"],
  ["rb", rubyIcon, "ruby"],
  ["php", phpIcon, "php"],
  ["java", javaIcon, "java"],
  ["kt kts", kotlinIcon, "kotlin"],
  ["swift", swiftIcon, "swift"],
  ["scala", scalaIcon, "scala"],
  ["c", cIcon, "c"],
  ["cpp cc", cppIcon, "cpp"],
  ["cs", csharpIcon, "csharp"],
  ["h", hIcon, "c"],
  ["hpp", hppIcon, "cpp"],
  ["rs", rustIcon, "rust"],
  ["go", goIcon, "go"],
  ["sh bash", consoleIcon, "bash"],
  ["fish", consoleIcon, "fish"],
  ["ps1", powershellIcon, "powershell"],
  ["bat cmd", commandIcon, "dos"],
  ["sql", databaseIcon, "sql"],
  ["r", rIcon, "r"],
  ["lua", luaIcon, "lua"],
  ["dart", dartIcon, "dart"],
  ["json jsonc", jsonIcon, "json"],
  ["yaml yml", yamlIcon, "yaml"],
  ["toml", tomlIcon, "ini"],
  ["ini", settingsIcon, "ini"],
  ["xml", xmlIcon, "xml"],
  ["csv", tableIcon, "csv"],
  ["tsv", tableIcon, "tsv"],
  ["graphql", graphqlIcon, "graphql"],
  ["proto", protoIcon, "protobuf"],
  ["tex", texIcon, "latex"],
  ["svg", svgIcon, "xml"],
  ["makefile", makefileIcon, "makefile"],
  ["dockerfile", dockerIcon, "dockerfile"],
  ["readme", readmeIcon, "markdown"],
  ["license", licenseIcon, "plaintext"],
])
const filenames = registry([
  ["requirements.txt", pythonMiscIcon, "requirements"],
  ["package.json package-lock.json", npmIcon, "json"],
  ["tsconfig.json", tsconfigIcon, "json"],
  ["jsconfig.json", jsconfigIcon, "json"],
  ["pnpm-lock.yaml", pnpmIcon, "yaml"],
  ["readme.md", readmeIcon, "markdown"],
])

export function fileType(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase()
  const named = filenames.get(name)
  if (named) return named
  if (/\.d\.[cm]?ts$/.test(name)) return { icon: typescriptDefIcon, language: "typescript" }
  const ext = name.slice(name.lastIndexOf(".") + 1)
  const type = extensions.get(ext) ?? extensions.get("txt")!
  if (/^vite\.config\.[cm]?[jt]s$/.test(name)) return { ...type, icon: viteIcon }
  return type
}

export function FileIcon({ name }: { name: string }) {
  return (
    <img
      className="file-type-icon"
      src={fileType(name).icon}
      width={18}
      height={18}
      alt=""
      draggable={false}
      decoding="async"
    />
  )
}
