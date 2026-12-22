import katex from 'katex'
import type { Node as PMNode } from '@tiptap/pm/model'
import { NodeSelection, Plugin, Selection } from '@tiptap/pm/state'
import type { EditorView, NodeView } from '@tiptap/pm/view'
import { cleanLatex, inlineMathSource, isMath } from '../markdown/math.ts'
import { h } from './dom.ts'

let macros: Record<string, string> = {}

export function setMacros(value: Record<string, string>): void {
  macros = value
}

/** Draws a formula in `element`, or its source when it is not valid. Returns what is wrong with it. */
export function drawMath(element: HTMLElement, latex: string, display: boolean): string | null {
  let error: string | null = null
  element.replaceChildren()
  if (latex.trim() !== '') {
    try {
      katex.render(latex, element, {
        displayMode: display,
        throwOnError: true,
        strict: 'ignore',
        trust: false,
        maxSize: 100,
        // A formula can define macros, which should not reach the next one.
        macros: { ...macros },
      })
    } catch (failure) {
      error = (failure instanceof Error ? failure.message : String(failure)).replace(/^KaTeX parse error: /, '')
      element.replaceChildren(inlineMathSource(latex, display))
    }
  }
  element.classList.toggle('nsm-math-error', error !== null)
  element.classList.toggle('nsm-math-empty', latex.trim() === '')
  return error
}

/** Draws the formulas in content made from the document's own HTML, such as a removed passage. */
export function drawMathIn(root: HTMLElement): void {
  const found = [root, ...root.querySelectorAll<HTMLElement>('[data-latex]')].filter((element) => element.dataset.latex !== undefined)
  for (const element of found) {
    element.classList.add('nsm-math')
    drawMath(element, element.dataset.latex ?? '', element.tagName === 'DIV' || element.dataset.display !== undefined)
  }
}

function latexOf(node: PMNode): string {
  return String(node.attrs.latex ?? '')
}

class FormulaView implements NodeView {
  readonly dom: HTMLElement
  error: string | null = null

  constructor(
    public node: PMNode,
    readonly position: () => number | undefined,
    private readonly formulas: Formulas,
    editable: boolean,
  ) {
    this.dom = h(node.isInline ? 'span' : 'div', { class: 'nsm-math', contenteditable: 'false' })
    this.dom.addEventListener('click', (event) => {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey) {
        this.formulas.open(this)
      }
    })
    this.draw(latexOf(node))
    if (editable && latexOf(node) === '') {
      // Just added, so there is something to write. Its place in the page is not settled until this update ends.
      setTimeout(() => this.formulas.open(this))
    }
  }

  get isBlock(): boolean {
    return !this.node.isInline
  }

  draw(latex: string): void {
    this.error = drawMath(this.dom, latex, this.isBlock || this.node.attrs.display === true)
    this.dom.title = this.error ?? ''
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) {
      return false
    }
    const changed = !node.eq(this.node)
    this.node = node
    if (changed && !this.formulas.isEditing(this)) {
      this.draw(latexOf(node))
    }
    return true
  }

  selectNode(): void {
    this.dom.classList.add('ProseMirror-selectednode')
  }

  deselectNode(): void {
    this.dom.classList.remove('ProseMirror-selectednode')
  }

  ignoreMutation(): boolean {
    return true
  }

  destroy(): void {
    this.formulas.gone(this)
  }
}

/** Draws formulas, and edits them in a box below that shows the result as it is typed. */
export class Formulas {
  private view: EditorView | undefined
  private readonly views = new WeakMap<globalThis.Node, FormulaView>()
  private editing: FormulaView | null = null
  /** What the formula was before it was edited. */
  private original = ''
  private readonly popover: HTMLElement
  private readonly input: HTMLTextAreaElement
  private readonly problem: HTMLElement
  private readonly hint: HTMLElement

  constructor(private readonly host: () => HTMLElement) {
    this.input = h('textarea', { class: 'nsm-input nsm-formula-input', rows: '1', spellcheck: 'false', 'aria-label': 'LaTeX', placeholder: 'LaTeX, such as \\frac{a}{b}' })
    this.problem = h('div', { class: 'nsm-formula-problem', role: 'status' })
    this.hint = h('div', { class: 'nsm-formula-hint' })
    this.popover = h('div', { class: 'nsm-formula', hidden: true }, this.input, this.problem, this.hint)
    this.input.addEventListener('input', () => this.preview())
    this.input.addEventListener('blur', () => this.commit())
    this.input.addEventListener('keydown', (event) => this.handleKey(event))
  }

  readonly plugin = new Plugin({
    props: {
      nodeViews: Object.fromEntries(
        ['inlineMath', 'blockMath'].map((name) => [
          name,
          (node: PMNode, view: EditorView, position: () => number | undefined) => {
            const formula = new FormulaView(node, position, this, view.editable)
            this.views.set(formula.dom, formula)
            return formula
          },
        ]),
      ),
      handleKeyDown: (view, event) => {
        const { selection } = view.state
        if (event.key !== 'Enter' || !(selection instanceof NodeSelection) || !isMath(selection.node)) {
          return false
        }
        const dom = view.nodeDOM(selection.from)
        const formula = dom && this.views.get(dom)
        if (formula) {
          this.open(formula)
        }
        return true
      },
    },
    view: (view) => {
      this.view = view
      return {}
    },
  })

  isEditing(formula: FormulaView): boolean {
    return this.editing === formula
  }

  open(formula: FormulaView): void {
    const { view } = this
    if (!view?.editable || this.editing === formula || !formula.dom.isConnected) {
      return
    }
    this.commit()
    this.editing = formula
    formula.dom.classList.add('nsm-math-editing')
    this.original = latexOf(formula.node)
    this.input.value = this.original
    const mod = /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'
    this.hint.textContent = `${formula.isBlock ? `${mod}Enter` : 'Enter'} to finish, Esc to cancel`
    const host = this.host()
    host.append(this.popover)
    this.popover.hidden = false
    this.preview()
    this.input.focus({ preventScroll: true })
    this.popover.scrollIntoView({ block: 'nearest' })
  }

  /** Puts what has been typed so far in the document, such as for a save, and carries on. */
  write(): void {
    const position = this.editing?.position()
    if (this.editing && this.view && position !== undefined) {
      const latex = cleanLatex(this.input.value, this.editing.isBlock)
      if (latex !== '' && latex !== latexOf(this.editing.node)) {
        this.view.dispatch(this.view.state.tr.setNodeAttribute(position, 'latex', latex))
      }
    }
  }

  /** Puts what was typed in the document, and closes the box. */
  commit(refocus = false): void {
    const formula = this.close()
    const { view } = this
    const position = formula?.position()
    if (!formula || !view || position === undefined) {
      return
    }
    const latex = cleanLatex(this.input.value, formula.isBlock)
    const { state } = view
    const transaction = state.tr
    if (latex === '') {
      if (formula.isBlock) {
        const paragraph = state.schema.nodes.paragraph?.create()
        transaction.replaceWith(position, position + 1, paragraph ? [paragraph] : [])
      } else {
        transaction.delete(position, position + 1)
      }
    } else if (latex !== latexOf(formula.node)) {
      transaction.setNodeAttribute(position, 'latex', latex)
    }
    if (refocus) {
      const after = Math.min(position + (latex === '' ? 0 : 1), transaction.doc.content.size)
      transaction.setSelection(Selection.near(transaction.doc.resolve(after))).scrollIntoView()
    }
    if (transaction.docChanged || refocus) {
      view.dispatch(transaction)
    }
    formula.draw(latexOf(formula.node))
    if (refocus) {
      view.focus()
    }
  }

  /** Called when the formula is no longer in the document. */
  gone(formula: FormulaView): void {
    if (this.editing === formula) {
      this.close()
    }
  }

  private close(): FormulaView | null {
    const formula = this.editing
    // First, because hiding the box takes the focus from it, which would commit again.
    this.editing = null
    formula?.dom.classList.remove('nsm-math-editing')
    this.popover.hidden = true
    return formula
  }

  private preview(): void {
    const formula = this.editing
    if (formula) {
      formula.draw(this.input.value)
      this.problem.textContent = formula.error ?? ''
      this.problem.hidden = formula.error === null
      this.input.style.height = 'auto'
      this.input.style.height = `${this.input.scrollHeight + 2}px`
      this.place(formula)
    }
  }

  private place(formula: FormulaView): void {
    const host = this.host()
    const frame = host.getBoundingClientRect()
    const box = formula.dom.getBoundingClientRect()
    const left = box.left - frame.left
    this.popover.style.top = `${box.bottom - frame.top + host.scrollTop + 6}px`
    this.popover.style.left = `${Math.max(8, Math.min(left, host.clientWidth - this.popover.offsetWidth - 8))}px`
  }

  private handleKey(event: KeyboardEvent): void {
    const mod = event.metaKey || event.ctrlKey
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      // As it was, which for a new formula is empty and so not there.
      this.input.value = this.original
      this.commit(true)
    } else if (event.key === 'Enter' && !event.isComposing && (mod || (!event.shiftKey && this.editing?.isBlock === false))) {
      event.preventDefault()
      event.stopPropagation()
      this.commit(true)
    } else if (mod && event.key.toLowerCase() === 'a') {
      // VS Code would select everything again a moment later, and the next key would replace what was typed since.
      event.preventDefault()
      event.stopPropagation()
      this.input.select()
    } else if (mod && ['z', 'y'].includes(event.key.toLowerCase())) {
      // VS Code would undo the last change to the document instead.
      event.preventDefault()
      event.stopPropagation()
      document.execCommand(event.key.toLowerCase() === 'y' || event.shiftKey ? 'redo' : 'undo')
    }
  }
}
