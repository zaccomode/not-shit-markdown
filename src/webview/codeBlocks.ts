import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView, type NodeView } from '@tiptap/pm/view'
import { fenceLanguage, withFenceLanguage } from '../shared/fence.ts'
import type { CodeSpan, FromWebview } from '../shared/protocol.ts'
import { h } from './dom.ts'

const HIGHLIGHT_DELAY = 40
const NAME_CHANGED = 'nsm-language-names'

interface Highlighted {
  name: string | null
  spans: CodeSpan[]
}

const codeKey = new PluginKey<DecorationSet>('nsmCode')

function styleOf({ color, fontStyle }: CodeSpan): string {
  const lines = [fontStyle & 4 ? 'underline' : '', fontStyle & 8 ? 'line-through' : ''].filter(Boolean).join(' ')
  return [
    color && `color: ${color}`,
    fontStyle & 1 && 'font-style: italic',
    fontStyle & 2 && 'font-weight: bold',
    lines && `text-decoration: ${lines}`,
  ]
    .filter(Boolean)
    .join('; ')
}

/** VS Code's theme, which it describes to webviews on the body element. */
function currentTheme(): { id: string; dark: boolean } {
  const { classList, dataset } = document.body
  const dark = classList.contains('vscode-dark') || (classList.contains('vscode-high-contrast') && !classList.contains('vscode-high-contrast-light'))
  return { id: dataset.vscodeThemeId ?? '', dark }
}

function codeBlocksIn(doc: PMNode): { node: PMNode; position: number }[] {
  const blocks: { node: PMNode; position: number }[] = []
  doc.descendants((node, position) => {
    if (node.type.name === 'codeBlock') {
      blocks.push({ node, position })
    }
    return !node.isTextblock
  })
  return blocks
}

/** A code block with its language named in the corner. Clicking the name changes it. */
class CodeBlockView implements NodeView {
  readonly dom: HTMLElement
  readonly contentDOM: HTMLElement
  private readonly label: HTMLButtonElement

  constructor(
    private node: PMNode,
    private readonly view: EditorView,
    private readonly position: () => number | undefined,
    private readonly blocks: CodeBlocks,
  ) {
    this.contentDOM = h('code', { spellcheck: 'false' })
    this.label = h('button', { type: 'button', class: 'nsm-language' })
    // Keep the editor's selection.
    this.label.addEventListener('mousedown', (event) => event.preventDefault())
    this.label.addEventListener('click', () => this.pick())
    const footer = h('div', { class: 'nsm-code-footer', contenteditable: 'false' }, this.label)
    this.dom = h('div', { class: 'nsm-code' }, h('pre', {}, this.contentDOM), footer)
    this.dom.addEventListener(NAME_CHANGED, () => this.showName())
    this.showName()
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) {
      return false
    }
    this.node = node
    this.showName()
    return true
  }

  /** Key presses on the button are for the button. */
  stopEvent(event: Event): boolean {
    return event.target instanceof Node && this.label.contains(event.target)
  }

  ignoreMutation(mutation: { type: string; target: Node }): boolean {
    return mutation.type !== 'selection' && !this.contentDOM.contains(mutation.target)
  }

  private showName(): void {
    const language = fenceLanguage(this.node.attrs.language)
    const name = language ? this.blocks.nameOf(language) : 'Plain Text'
    if (this.label.textContent !== name) {
      this.label.textContent = name
      this.label.setAttribute('aria-label', `Code block language: ${name}`)
    }
    this.label.disabled = !this.view.editable
    this.label.title = this.view.editable ? 'Change language' : ''
  }

  private pick(): void {
    if (!this.view.editable) {
      return
    }
    this.blocks.pickLanguage(fenceLanguage(this.node.attrs.language), (language) => {
      const position = this.position()
      const node = position === undefined ? null : this.view.state.doc.nodeAt(position)
      if (position !== undefined && node?.type.name === 'codeBlock') {
        const info = withFenceLanguage(node.attrs.language, language)
        if (info !== node.attrs.language) {
          this.view.dispatch(this.view.state.tr.setNodeAttribute(position, 'language', info))
        }
        this.view.focus()
      }
    })
  }
}

/** Draws code in VS Code's colours, which the extension works out, and names its language. */
export class CodeBlocks {
  private view: EditorView | undefined
  private readonly names = new Map<string, string>()
  private results = new Map<string, Highlighted>()
  private readonly requests = new Map<number, { key: string; language: string }>()
  private picking: { id: number; done: (language: string | null) => void } | null = null
  private sequence = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly post: (message: FromWebview) => void) {
    let theme = JSON.stringify(currentTheme())
    new MutationObserver(() => {
      const next = JSON.stringify(currentTheme())
      if (next !== theme) {
        theme = next
        this.schedule()
      }
    }).observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-id'] })
  }

  readonly plugin = new Plugin<DecorationSet>({
    key: codeKey,
    state: {
      init: () => DecorationSet.empty,
      apply(transaction, value) {
        const drawn = transaction.getMeta(codeKey) as DecorationSet | undefined
        // Until changed code has been worked out again, its colours stay where they were.
        return drawn ?? (transaction.docChanged ? value.map(transaction.mapping, transaction.doc) : value)
      },
    },
    props: {
      decorations: (state) => codeKey.getState(state),
      nodeViews: { codeBlock: (node, view, position) => new CodeBlockView(node, view, position, this) },
    },
    view: (view) => {
      this.view = view
      this.schedule()
      return {
        update: (_view, previous) => {
          if (!previous.doc.eq(view.state.doc)) {
            this.schedule()
          }
        },
        destroy: () => clearTimeout(this.timer),
      }
    },
  })

  nameOf(language: string): string {
    return this.names.get(language) ?? language
  }

  pickLanguage(current: string, done: (language: string | null) => void): void {
    this.picking = { id: ++this.sequence, done }
    this.post({ type: 'pickLanguage', id: this.picking.id, current })
  }

  receivePicked(id: number, language: string | null): void {
    if (this.picking?.id === id) {
      const { done } = this.picking
      this.picking = null
      done(language)
    }
  }

  receiveHighlighted(id: number, result: Highlighted): void {
    const request = this.requests.get(id)
    if (!request) {
      return
    }
    this.requests.delete(id)
    this.results.set(request.key, result)
    if (result.name && this.names.get(request.language) !== result.name) {
      this.names.set(request.language, result.name)
      for (const block of this.view?.dom.querySelectorAll('.nsm-code') ?? []) {
        block.dispatchEvent(new Event(NAME_CHANGED))
      }
    }
    this.draw()
  }

  /** Forgets every colour, such as when the user changes them. */
  again(): void {
    this.results.clear()
    this.requests.clear()
    this.draw()
  }

  private schedule(): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.draw(), HIGHLIGHT_DELAY)
  }

  /** Colours the code that has been worked out, and asks for the rest. */
  private draw(): void {
    const { view } = this
    if (!view || view.isDestroyed) {
      return
    }
    const theme = currentTheme()
    const shown = codeKey.getState(view.state) ?? DecorationSet.empty
    const decorations: Decoration[] = []
    const results = new Map<string, Highlighted>()
    const waiting = new Set([...this.requests.values()].map(({ key }) => key))
    for (const { node, position } of codeBlocksIn(view.state.doc)) {
      const language = fenceLanguage(node.attrs.language)
      const code = node.textContent
      if (!language) {
        continue
      }
      const key = JSON.stringify([theme, language, code])
      const result = this.results.get(key)
      if (result) {
        results.set(key, result)
        for (const span of result.spans) {
          decorations.push(Decoration.inline(position + 1 + span.from, position + 1 + span.to, { style: styleOf(span) }))
        }
        continue
      }
      decorations.push(...shown.find(position + 1, position + 1 + node.content.size))
      if (!waiting.has(key)) {
        waiting.add(key)
        const id = ++this.sequence
        this.requests.set(id, { key, language })
        this.post({ type: 'highlight', id, language, code, theme })
      }
    }
    // Only what the document still holds is worth remembering.
    this.results = results
    view.dispatch(view.state.tr.setMeta(codeKey, DecorationSet.create(view.state.doc, decorations)).setMeta('preventUpdate', true))
  }
}
