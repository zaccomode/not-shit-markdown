import { parse as parseJson } from 'jsonc-parser'
import { createOnigScanner, createOnigString, loadWASM } from 'vscode-oniguruma'
import { INITIAL, parseRawGrammar, Registry, type IRawGrammar, type IRawTheme } from 'vscode-textmate'
import type { CodeSpan } from '../shared/protocol.ts'

/** What one installed extension adds to VS Code, and a way to read its files. */
export interface Contributor {
  contributes: Contributions
  read(path: string): Promise<string>
}

interface Contributions {
  languages?: { id?: string; aliases?: string[]; extensions?: string[] }[]
  grammars?: {
    language?: string
    scopeName?: string
    path?: string
    injectTo?: string[]
  }[]
  themes?: { id?: string; label?: string; uiTheme?: string; path?: string }[]
}

export interface Language {
  id: string
  name: string
}

export interface HighlightRequest {
  /** The language as the document names it. */
  language: string
  code: string
  theme: { id: string; dark: boolean }
  /** The user's `editor.tokenColorCustomizations`. */
  customizations?: Record<string, unknown>
}

type ThemeRule = IRawTheme['settings'][number]

interface ThemeFile {
  include?: string
  colors?: Record<string, string>
  tokenColors?: ThemeRule[] | string
}

interface Grammar {
  path: string
  contributor: Contributor
}

const MAX_CODE = 100_000
const MAX_LINE = 10_000
const LINE_TIME = 200
const COLOR = /^#[0-9a-f]{3,8}$/i
// Where VS Code's token metadata keeps these, and what the bits of a font style mean.
const FONT_STYLE_SHIFT = 11
const FOREGROUND_SHIFT = 15
const DEFAULT_FOREGROUND = 1

/** Names people give code blocks that VS Code does not list for the language. */
const EXTRA_NAMES: Record<string, string> = { shell: 'shellscript', console: 'shellscript', golang: 'go' }
const PLAIN = new Set(['', 'text', 'txt', 'plain', 'plaintext'])

/** The scopes behind the simple names in `editor.tokenColorCustomizations`, as VS Code has them. */
const TOKEN_GROUPS: Record<string, string[]> = {
  comments: ['comment', 'punctuation.definition.comment'],
  strings: ['string', 'meta.embedded.assembly'],
  keywords: ['keyword - keyword.operator', 'keyword.control', 'storage', 'storage.type'],
  numbers: ['constant.numeric'],
  types: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class'],
  functions: ['entity.name.function', 'support.function'],
  variables: ['variable', 'entity.name.variable'],
}

function customRules(customizations: Record<string, unknown>, themeId: string): ThemeRule[] {
  const rulesIn = (group: Record<string, unknown>): ThemeRule[] => {
    const simple = Object.entries(TOKEN_GROUPS).flatMap(([name, scope]) => {
      const value = group[name]
      const settings = typeof value === 'string' ? { foreground: value } : value
      return settings && typeof settings === 'object' ? [{ scope, settings }] : []
    })
    return [...simple, ...(Array.isArray(group.textMateRules) ? (group.textMateRules as ThemeRule[]) : [])]
  }
  // Settings for some themes only are under "[Name]", or "[One][Two*]".
  const matching = Object.entries(customizations).filter(
    ([key, value]) =>
      value !== null &&
      typeof value === 'object' &&
      [...key.matchAll(/\[(.+?)\]/g)].some(([, name = '']) =>
        name.endsWith('*') ? themeId.startsWith(name.slice(0, -1)) : name === themeId,
      ),
  )
  return [customizations, ...matching.map(([, value]) => value as Record<string, unknown>)].flatMap(rulesIn)
}

function joinPath(file: string, relative: string): string {
  return `${file.replace(/[^/]*$/, '')}${relative}`
}

/**
 * Colours code as VS Code's text editor does. VS Code does not offer its own
 * highlighter to extensions, so this runs the same engine on the grammars and
 * the colour theme of the installed extensions.
 */
export class Highlighter {
  private contributors: Contributor[] = []
  private languageIds = new Map<string, string>()
  private names = new Map<string, string>()
  private grammars = new Map<string, Grammar>()
  private scopes = new Map<string, string>()
  private injections = new Map<string, string[]>()
  private registry: Registry | undefined
  private themes = new Map<string, Promise<IRawTheme>>()

  constructor(
    private readonly findContributors: () => Contributor[],
    private readonly readWasm: () => Promise<Uint8Array>,
  ) {}

  /** Starts again from the extensions installed now. */
  reset(): void {
    this.registry?.dispose()
    this.registry = undefined
    this.themes.clear()
  }

  /** The languages that can be highlighted, by name. */
  languages(): Language[] {
    this.load()
    return [...this.scopes.keys()]
      .flatMap((id) => {
        const name = this.names.get(id)
        return name && !PLAIN.has(id) ? [{ id, name }] : []
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** VS Code's language for the name a code block gives. */
  resolve(name: string): Language | undefined {
    this.load()
    const key = name.toLowerCase()
    const id = PLAIN.has(key) ? undefined : (this.languageIds.get(key) ?? this.languageIds.get(EXTRA_NAMES[key] ?? ''))
    return id === undefined ? undefined : { id, name: this.names.get(id) ?? id }
  }

  async highlight({ language, code, theme, customizations = {} }: HighlightRequest): Promise<CodeSpan[]> {
    const id = this.resolve(language)?.id
    const scope = id === undefined ? undefined : this.scopes.get(id)
    if (!scope || code.length > MAX_CODE) {
      return []
    }
    const registry = this.engine()
    const key = JSON.stringify([theme, customizations])
    let colors = this.themes.get(key)
    if (!colors) {
      colors = this.readTheme(theme, customizations)
      this.themes.set(key, colors)
    }
    // It throws when the extension that lists a grammar does not have it.
    const [grammar, rules] = await Promise.all([registry.loadGrammar(scope).catch(() => null), colors])
    if (!grammar) {
      return []
    }
    // Nothing below waits, so another request cannot change the theme halfway.
    registry.setTheme(rules)
    const colorMap = registry.getColorMap()
    const spans: CodeSpan[] = []
    let state = INITIAL
    let offset = 0
    for (const line of code.split('\n')) {
      if (line.length <= MAX_LINE) {
        const { tokens, ruleStack } = grammar.tokenizeLine2(line, state, LINE_TIME)
        state = ruleStack
        for (let index = 0; index < tokens.length; index += 2) {
          const metadata = tokens[index + 1] ?? 0
          const foreground = (metadata >>> FOREGROUND_SHIFT) & 0x1ff
          const fontStyle = (metadata >>> FONT_STYLE_SHIFT) & 0xf
          const color = foreground === DEFAULT_FOREGROUND ? '' : (colorMap[foreground] ?? '')
          const from = offset + (tokens[index] ?? 0)
          const to = offset + Math.min(tokens[index + 2] ?? line.length, line.length)
          if (from < to && (COLOR.test(color) || fontStyle !== 0)) {
            spans.push({ from, to, color: COLOR.test(color) ? color : '', fontStyle })
          }
        }
      }
      offset += line.length + 1
    }
    return spans
  }

  private load(): void {
    if (this.registry) {
      return
    }
    this.contributors = this.findContributors()
    this.languageIds = new Map()
    this.names = new Map()
    this.grammars = new Map()
    this.scopes = new Map()
    this.injections = new Map()
    const languages = this.contributors.flatMap(({ contributes }) => contributes.languages ?? [])
    for (const contributor of this.contributors) {
      for (const grammar of contributor.contributes.grammars ?? []) {
        if (!grammar.scopeName || !grammar.path) {
          continue
        }
        this.grammars.set(grammar.scopeName, { path: grammar.path, contributor })
        if (grammar.language) {
          this.scopes.set(grammar.language, grammar.scopeName)
        }
        for (const target of grammar.injectTo ?? []) {
          this.injections.set(target, [...(this.injections.get(target) ?? []), grammar.scopeName])
        }
      }
    }
    // A language's own name wins over another's alias, and an alias over a file extension.
    const claim = (name: string | undefined, id: string) => {
      const key = name?.toLowerCase()
      if (key && !this.languageIds.has(key)) {
        this.languageIds.set(key, id)
      }
    }
    for (const { id } of languages) {
      if (id && this.scopes.has(id)) {
        claim(id, id)
      }
    }
    for (const { id, aliases } of languages) {
      if (id && this.scopes.has(id)) {
        aliases?.forEach((alias) => claim(alias, id))
        // An empty list of names is how an extension keeps a language out of VS Code's own picker.
        const name = aliases?.[0] ?? (aliases ? undefined : id)
        if (name && (!this.names.has(id) || this.names.get(id) === id)) {
          this.names.set(id, name)
        }
      }
    }
    for (const { id, extensions } of languages) {
      if (id && this.scopes.has(id)) {
        extensions?.forEach((extension) => claim(extension.replace(/^\./, ''), id))
      }
    }
    this.registry = new Registry({
      onigLib: this.regexEngine(),
      loadGrammar: (scopeName) => this.readGrammar(scopeName),
      getInjections: (scopeName) => {
        // Something added to `text.html` also applies in `text.html.basic`.
        const parts = scopeName.split('.')
        return parts.flatMap((_part, index) => this.injections.get(parts.slice(0, index + 1).join('.')) ?? [])
      },
    })
  }

  private engine(): Registry {
    this.load()
    return this.registry!
  }

  private static wasm: Promise<void> | undefined

  private async regexEngine() {
    Highlighter.wasm ??= this.readWasm().then((data) => loadWASM(data))
    await Highlighter.wasm
    return { createOnigScanner, createOnigString }
  }

  private async readGrammar(scopeName: string): Promise<IRawGrammar | null> {
    const grammar = this.grammars.get(scopeName)
    if (!grammar) {
      return null
    }
    try {
      return parseRawGrammar(await grammar.contributor.read(grammar.path), grammar.path)
    } catch {
      return null
    }
  }

  private async readTheme(theme: HighlightRequest['theme'], customizations: Record<string, unknown>): Promise<IRawTheme> {
    const all = this.contributors.flatMap((contributor) =>
      (contributor.contributes.themes ?? []).map((candidate) => ({ ...candidate, contributor })),
    )
    const base = theme.dark ? 'vs-dark' : 'vs'
    const candidates = [
      all.find(({ id }) => id === theme.id),
      all.find(({ label }) => label === theme.id),
      // Such as when a theme is installed where this extension cannot read it.
      all.find(({ id, label }) => (id ?? label) === (theme.dark ? 'Default Dark+' : 'Default Light+')),
      all.find(({ uiTheme }) => uiTheme === base),
    ]
    for (const found of candidates) {
      if (!found?.path) {
        continue
      }
      try {
        const { rules, foreground } = await this.readThemeFile(found.contributor, found.path)
        return {
          settings: [
            ...rules,
            ...customRules(customizations, theme.id),
            // Last, because the editor draws text no rule covers in this colour already.
            { settings: { foreground: foreground ?? (theme.dark ? '#cccccc' : '#1f1f1f') } },
          ],
        }
      } catch {
        // Try the next.
      }
    }
    return { settings: [] }
  }

  private async readThemeFile(
    contributor: Contributor,
    path: string,
    depth = 0,
  ): Promise<{ rules: ThemeRule[]; foreground?: string }> {
    const text = await contributor.read(path)
    if (!/\.jsonc?$/i.test(path)) {
      // A TextMate theme. It is the same kind of file as a TextMate grammar.
      const rules = (parseRawGrammar(text, path) as unknown as { settings?: ThemeRule[] }).settings ?? []
      return { rules, ...pick(rules.find((rule) => !rule.scope)?.settings.foreground) }
    }
    const theme = parseJson(text, [], { allowTrailingComma: true }) as ThemeFile
    const parent =
      theme.include && depth < 10 ? await this.readThemeFile(contributor, joinPath(path, theme.include), depth + 1) : null
    const own =
      typeof theme.tokenColors === 'string'
        ? (await this.readThemeFile(contributor, joinPath(path, theme.tokenColors), depth + 1)).rules
        : (theme.tokenColors ?? [])
    return {
      rules: [...(parent?.rules ?? []), ...own],
      ...pick(theme.colors?.['editor.foreground'] ?? parent?.foreground),
    }
  }
}

function pick(foreground: string | undefined): { foreground?: string } {
  return foreground === undefined ? {} : { foreground }
}
