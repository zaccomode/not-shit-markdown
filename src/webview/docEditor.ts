import { Editor, Extension } from '@tiptap/core'
import { Placeholder } from '@tiptap/extensions'
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model'
import type { Transaction } from '@tiptap/pm/state'
import { MarkdownCodec } from '../markdown/codec.ts'
import { createExtensions } from '../markdown/extensions.ts'
import { cleanLatex, MATH_HINT } from '../markdown/math.ts'
import { diffNodes, SourceMap } from '../markdown/sourceMap.ts'
import { findAnchor, makeAnchor } from '../shared/anchor.ts'
import type { SourceSelection } from '../shared/protocol.ts'
import type { TaskProgress } from '../shared/tasks.ts'
import { changesPlugin } from './changes.ts'
import type { CodeBlocks } from './codeBlocks.ts'
import { docText, toTextRange } from './docText.ts'
import type { Formulas } from './formulas.ts'

const REMOTE = 'nsmRemote'
const FLUSH_DELAY = 150
const MARKDOWN_HINT = /^(?:#{1,6} |[-*+] |\d+[.)] |> |```|~~~|\|.+\|)|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\)|`[^`\n]+`/m

export interface DocEditorEvents {
  /** The editor's text should be written to the document. */
  onEdit(id: number, text: string, baseVersion: number): void
  /** The content changed, whoever changed it. */
  onContentChange(): void
  /** The selection or content changed in any way. */
  onTransaction(): void
  onLink(href: string): void
}

export interface DocEditorOptions {
  text: string
  version: number
  resourceBase: string
  editable: boolean
  codeBlocks: CodeBlocks
  formulas: Formulas
}

function isEmptyParagraph(node: PMNode | undefined): boolean {
  return node !== undefined && node.type.name === 'paragraph' && node.content.size === 0
}

function childrenOf(doc: PMNode): PMNode[] {
  const children: PMNode[] = []
  doc.forEach((child) => children.push(child))
  return children
}

/**
 * The rich text editor, kept in step with the VS Code text document.
 *
 * The document is the source of truth. Local changes are sent to it as text
 * derived from a known document version; anything the document does in return
 * (including undo, and edits by Copilot or other editors) is patched back in.
 */
export class DocEditor {
  readonly editor: Editor
  private readonly codec: MarkdownCodec
  private map: SourceMap
  /** The last document state this editor is known to match. */
  private base: { version: number; text: string }
  /** An edit sent to the document and not yet acknowledged. */
  private inflight: { id: number; text: string } | null = null
  private dirty = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private sequence = 0
  private settledWaiters: (() => void)[] = []
  /** Source to restore formatting from when a change is undone. */
  private reference: SourceMap | null = null
  private readonly formulas: Formulas

  constructor(
    element: HTMLElement,
    options: DocEditorOptions,
    private readonly events: DocEditorEvents,
  ) {
    this.formulas = options.formulas
    const resolveImage = (source: string) =>
      /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(source) ? source : `${options.resourceBase}/${source}`
    const extensions = createExtensions({ resolveImage })

    this.editor = new Editor({
      element,
      injectCSS: false,
      editable: options.editable,
      extensions: [
        ...extensions,
        Placeholder.configure({ placeholder: 'Start writing, or paste Markdown…' }),
        Extension.create({
          name: 'nsmChanges',
          addProseMirrorPlugins: () => [changesPlugin(), options.codeBlocks.plugin, options.formulas.plugin],
        }),
      ],
      editorProps: {
        attributes: { class: 'nsm-prose' },
        handleClick: (_view, _position, event) => {
          const link = (event.target as HTMLElement | null)?.closest('a')
          const href = link?.getAttribute('href')
          if (href && (event.metaKey || event.ctrlKey)) {
            this.events.onLink(href)
            return true
          }
          return false
        },
        handlePaste: (_view, event) => this.pasteMarkdown(event),
      },
      onUpdate: ({ transaction }) => this.handleUpdate(transaction),
      onTransaction: () => this.events.onTransaction(),
      onBlur: () => this.flush(),
    })

    // VS Code also runs its own shortcut for a key pressed here, and this one hides the side bar.
    element.addEventListener('keydown', (event) => {
      const isBold = (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b'
      if (isBold && event.defaultPrevented) {
        event.stopPropagation()
      }
    })

    this.codec = new MarkdownCodec(extensions, this.editor.schema)
    this.map = SourceMap.parse(this.codec, '')
    this.base = { version: options.version, text: options.text }
    this.applyRemote(options.text)
  }

  /** Sends pending changes and resolves once the document has them all. */
  settle(): Promise<void> {
    this.formulas.write()
    this.flush()
    if (!this.inflight && !this.dirty) {
      return Promise.resolve()
    }
    return new Promise((resolve) => this.settledWaiters.push(resolve))
  }

  /** Handles the document's current text, as sent by the extension. */
  receiveSync(text: string, version: number, ack?: number): void {
    this.applySync(text, version, ack)
    if (!this.inflight && !this.dirty) {
      for (const resolve of this.settledWaiters.splice(0)) {
        resolve()
      }
    }
  }

  private applySync(text: string, version: number, ack?: number): void {
    if (this.inflight) {
      if (ack !== this.inflight.id) {
        // Superseded: the reply to our edit carries the final text.
        return
      }
      const sent = this.inflight.text
      this.inflight = null
      if (text === sent) {
        this.base = { version, text }
        this.flush()
        return
      }
    }
    // The document differs from this editor. Changes not yet sent are merged
    // by the extension, which then replies with the combined text.
    if (this.dirty && this.flush()) {
      return
    }
    if (text !== this.base.text) {
      this.applyRemote(text)
    }
    this.base = { version, text }
  }

  /** Sends pending changes to the document. Returns true when an edit was sent. */
  flush(): boolean {
    clearTimeout(this.timer)
    if (!this.dirty || this.inflight) {
      return false
    }
    this.dirty = false
    this.map = this.map.rebase(this.editor.state.doc, this.reference)
    const text = this.map.toString()
    if (text === this.base.text) {
      return false
    }
    this.inflight = { id: ++this.sequence, text }
    this.events.onEdit(this.inflight.id, text, this.base.version)
    return true
  }

  /** The Markdown the editor currently holds. */
  markdown(): string {
    return this.map.rebase(this.editor.state.doc, this.reference).toString()
  }

  /** Reads another version of the document, to compare this one with. */
  parseOther(text: string): { map: SourceMap; doc: PMNode } {
    const map = SourceMap.parse(this.codec, text, this.map)
    return { map, doc: this.editor.schema.topNodeType.create(null, map.nodes()) }
  }

  setReference(reference: SourceMap | null): void {
    this.reference = reference
  }

  /** The source of the document as the editor currently holds it. */
  currentMap(): SourceMap {
    return this.map.rebase(this.editor.state.doc, this.reference)
  }

  /** Where the selection, or the block the cursor is in, is in the Markdown source. */
  sourceSelection(): SourceSelection {
    const { doc, selection } = this.editor.state
    const { text, spans } = this.currentMap().layout()
    const first = doc.resolve(selection.from).index(0)
    const last = Math.max(first, selection.empty ? first : doc.resolve(selection.to - 1).index(0))
    const covered = spans.slice(first, last + 1).filter((span) => span !== null)
    const start = covered[0]?.start ?? text.length
    const end = covered.at(-1)?.end ?? start
    if (selection.empty) {
      return { start, end }
    }
    const from = doc.resolve(selection.from).posAtIndex(first, 0)
    const rendered = docText(doc.cut(from, doc.resolve(selection.from).posAtIndex(last + 1, 0)))
    // Cutting the document shifts positions back by where the cut starts.
    const range = toTextRange(rendered, selection.from - from, selection.to - from)
    const block = text.slice(start, end)
    const found = findAnchor(block, makeAnchor(rendered.text, range.start, range.end), { markdown: true })
    if (!found) {
      return { start, end }
    }
    // Take in the syntax around the quote: a heading's #, a list marker, closing **.
    const lineStart = block.lastIndexOf('\n', found.start - 1) + 1
    const lead = block.slice(lineStart, found.start)
    const tail = /^[*_~`]*/.exec(block.slice(found.end))?.[0].length ?? 0
    return {
      start: start + (/^[\s>#*+\-_~`|[\]xX\d.)]*$/.test(lead) ? lineStart : found.start),
      end: start + found.end + tail,
    }
  }

  /** The selection as Markdown. */
  selectionMarkdown(): string {
    const { doc, selection } = this.editor.state
    return childrenOf(doc.cut(selection.from, selection.to))
      .map((node) => this.codec.serializeNode(node))
      .filter((markdown) => markdown !== '')
      .join('\n\n')
  }

  /** Adds a formula to write, or makes one of the selected text. */
  insertFormula(): void {
    const { state, view } = this.editor
    const { selection, schema, doc } = state
    const { $from, $to } = selection
    const { inlineMath, blockMath } = schema.nodes
    if (!inlineMath || !blockMath || !$from.sameParent($to) || !$from.parent.inlineContent || $from.parent.type.spec.code) {
      return
    }
    if ($from.parent.type.name === 'paragraph' && $from.parent.content.size === 0) {
      view.dispatch(state.tr.replaceWith($from.before(), $from.after(), blockMath.create()))
      return
    }
    // Next to a letter, a dollar sign is only a dollar sign.
    const isWord = (text: string) => /[\p{L}\p{N}_$]/u.test(text)
    const before = isWord(doc.textBetween(Math.max($from.start(), $from.pos - 1), $from.pos)) ? [schema.text(' ')] : []
    const after = isWord(doc.textBetween($to.pos, Math.min($to.end(), $to.pos + 1))) ? [schema.text(' ')] : []
    const latex = cleanLatex(doc.textBetween($from.pos, $to.pos, ' '), false)
    view.dispatch(state.tr.replaceWith($from.pos, $to.pos, [...before, inlineMath.create({ latex }), ...after]))
  }

  taskProgress(): TaskProgress {
    const progress = { total: 0, done: 0 }
    this.editor.state.doc.descendants((node) => {
      if (node.type.name === 'taskItem') {
        progress.total += 1
        progress.done += node.attrs.checked === true ? 1 : 0
      }
    })
    return progress
  }

  private handleUpdate(transaction: Transaction): void {
    if (transaction.getMeta(REMOTE) === true || !transaction.docChanged) {
      return
    }
    this.dirty = true
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), FLUSH_DELAY)
    this.events.onContentChange()
  }

  /** Makes the editor show `text`, replacing only the blocks that differ. */
  private applyRemote(text: string): void {
    const { state, view } = this.editor
    const next = SourceMap.parse(this.codec, text, this.map.rebase(state.doc, this.reference))
    const current = childrenOf(state.doc)
    const target = next.nodes()
    // An empty last paragraph is where the cursor goes after a table or code block; keep it.
    const last = current.at(-1)
    if (last && isEmptyParagraph(last) && !isEmptyParagraph(target.at(-1))) {
      target.push(last)
    }

    const changes = diffNodes(current, target)
    if (changes.length > 0) {
      const offsets = [0]
      for (const child of current) {
        offsets.push((offsets.at(-1) ?? 0) + child.nodeSize)
      }
      const transaction = state.tr
      for (const change of changes) {
        transaction.replaceWith(offsets[change.from] ?? 0, offsets[change.to] ?? 0, change.nodes)
      }
      view.dispatch(transaction.setMeta(REMOTE, true).setMeta('preventUpdate', true))
    }
    this.map = next
    this.events.onContentChange()
  }

  /** Pasted plain text that reads as Markdown is inserted as formatted content. */
  private pasteMarkdown(event: ClipboardEvent): boolean {
    const data = event.clipboardData
    const text = data?.getData('text/plain') ?? ''
    if (!data || data.types.includes('text/html') || !(MARKDOWN_HINT.test(text) || MATH_HINT.test(text))) {
      return false
    }
    const { state, view } = this.editor
    if (state.selection.$from.parent.type.spec.code) {
      return false
    }
    const nodes = this.codec.parseFragment(text)
    const [only] = nodes
    if (!only) {
      return false
    }
    const slice =
      nodes.length === 1 && only.type.name === 'paragraph'
        ? new Slice(only.content, 0, 0)
        : new Slice(Fragment.fromArray(nodes), 0, 0)
    view.dispatch(state.tr.replaceSelection(slice).scrollIntoView())
    return true
  }
}
