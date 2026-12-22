import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { fenceLanguage, withFenceLanguage } from '../shared/fence.ts'
import { Highlighter, type Contributor } from './highlighter.ts'

const files: Record<string, string> = {
  'toy.json': JSON.stringify({
    scopeName: 'source.toy',
    patterns: [
      { begin: '/\\*', end: '\\*/', name: 'comment.block.toy' },
      { match: '\\blet\\b', name: 'keyword.toy' },
      { match: '\\d+', name: 'constant.numeric.toy' },
    ],
  }),
  'themes/base.json': '{ // A comment\n "colors": { "editor.foreground": "#111111" }, "tokenColors": [{ "scope": "keyword", "settings": { "foreground": "#aa0000", "fontStyle": "bold" } },] }',
  'themes/night.json': '{ "include": "./base.json", "tokenColors": [{ "scope": ["comment"], "settings": { "foreground": "#00bb00", "fontStyle": "italic" } }] }',
}
const toy: Contributor = {
  contributes: {
    languages: [
      { id: 'toy', aliases: ['Toy Language', 'ty'], extensions: ['.toy', '.t'] },
      { id: 'hidden', aliases: [] },
      { id: 'no-grammar', aliases: ['No Grammar'] },
    ],
    grammars: [
      { language: 'toy', scopeName: 'source.toy', path: 'toy.json' },
      { language: 'hidden', scopeName: 'source.hidden', path: 'missing.json' },
    ],
    themes: [{ id: 'Night', label: 'Night theme', uiTheme: 'vs-dark', path: 'themes/night.json' }],
  },
  read: async (path) => files[path.replace('./', '')] ?? Promise.reject(new Error(`No ${path}`)),
}
const highlighter = new Highlighter(
  () => [toy],
  () => readFile('node_modules/vscode-oniguruma/release/onig.wasm'),
)
const night = { id: 'Night', dark: true }

describe('Highlighter', () => {
  it('knows a language by its id, aliases and file extensions', () => {
    for (const name of ['toy', 'TY', 'Toy Language', 't']) {
      expect(highlighter.resolve(name)).toEqual({ id: 'toy', name: 'Toy Language' })
    }
    expect(highlighter.resolve('mermaid')).toBeUndefined()
    expect(highlighter.languages()).toEqual([{ id: 'toy', name: 'Toy Language' }])
  })

  it('colours code with the theme and what it includes, across lines', async () => {
    expect(await highlighter.highlight({ language: 'ty', code: 'let x = 1 /* a\nb */ let', theme: night })).toEqual([
      { from: 0, to: 3, color: '#AA0000', fontStyle: 2 },
      { from: 10, to: 14, color: '#00BB00', fontStyle: 1 },
      { from: 15, to: 19, color: '#00BB00', fontStyle: 1 },
      { from: 20, to: 23, color: '#AA0000', fontStyle: 2 },
    ])
  })

  it('uses the colours the user has set, for every theme or for one', async () => {
    const color = async (customizations: Record<string, unknown>) =>
      (await highlighter.highlight({ language: 'toy', code: '1', theme: night, customizations }))[0]?.color
    expect(await color({ numbers: '#123456' })).toBe('#123456')
    expect(await color({ '[Ni*]': { textMateRules: [{ scope: 'constant', settings: { foreground: '#654321' } }] } })).toBe('#654321')
    expect(await color({ '[Day]': { numbers: '#123456' } })).toBeUndefined()
  })

  it('leaves code alone when it cannot colour it', async () => {
    expect(await highlighter.highlight({ language: 'mermaid', code: 'let', theme: night })).toEqual([])
    expect(await highlighter.highlight({ language: 'hidden', code: 'let', theme: night })).toEqual([])
    const unknownTheme = await highlighter.highlight({ language: 'toy', code: 'let', theme: { id: 'Elsewhere', dark: true } })
    expect(unknownTheme).toHaveLength(1)
  })
})

describe('the language of a code block', () => {
  it('is the first word of what follows the fence', () => {
    expect(['ts', 'ts title="a"', '{.python .x}', 'js{1,2}', null].map(fenceLanguage)).toEqual(['ts', 'ts', 'python', 'js', ''])
  })

  it('is replaced without losing the rest', () => {
    expect(withFenceLanguage('ts title="ts"', 'c$&')).toBe('c$& title="ts"')
    expect(withFenceLanguage(null, 'go')).toBe('go')
    expect(withFenceLanguage('ts title="a"', null)).toBeNull()
  })
})
