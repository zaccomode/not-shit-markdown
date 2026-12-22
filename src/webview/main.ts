import './main.css'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { diffDocs, replaceBlocks, type Change, type DocDiff } from '../markdown/diff.ts'
import type { SourceMap } from '../markdown/sourceMap.ts'
import type { Node as PMNode } from '@tiptap/pm/model'
import type {
  Baseline,
  DebugAction,
  DebugState,
  DiffSide,
  EditorCommand,
  FromWebview,
  ToWebview,
} from '../shared/protocol.ts'
import { changesKey, type ChangesMeta } from './changes.ts'
import { CodeBlocks } from './codeBlocks.ts'
import { DocEditor } from './docEditor.ts'
import { docText, toPositions } from './docText.ts'
import { button, h } from './dom.ts'
import { Formulas, setMacros } from './formulas.ts'
import { Toolbar } from './toolbar.ts'

declare function acquireVsCodeApi(): { postMessage(message: FromWebview): void }

const COMPARE_DELAY = 120
const vscode = acquireVsCodeApi()

function post(message: FromWebview): void {
  vscode.postMessage(message)
}

class App {
  private readonly scroller: HTMLElement
  private readonly editorHost: HTMLElement
  private readonly actions: HTMLElement
  private readonly doc: DocEditor
  private readonly codeBlocks = new CodeBlocks(post)
  private readonly toolbar: Toolbar
  private readonly sessionId: string
  private readonly editable: boolean

  private baseline: Baseline | null = null
  private side: DiffSide = null
  private other: { map: SourceMap; doc: PMNode; text: string } | null = null
  private diff: DocDiff | null = null
  private active: number | null = null
  private compareTimer: ReturnType<typeof setTimeout> | undefined
  /** The link the context menu was opened on. */
  private menuLink: string | null = null
  /** Set while following the other half of a diff, so that the two do not chase each other. */
  private following = 0
  private ready = false
  private readonly toolbarHost: HTMLElement
  private otherBarHeight = 0

  constructor(root: HTMLElement, init: Extract<ToWebview, { type: 'init' }>) {
    this.sessionId = init.sessionId
    this.editable = init.editable
    const toolbarHost = h('div', { class: 'nsm-toolbar', role: 'toolbar', 'aria-label': 'Formatting', hidden: !init.editable })
    this.editorHost = h('div', { class: 'nsm-editor' })
    this.actions = h(
      'div',
      { class: 'nsm-change-actions', hidden: true },
      button({ icon: 'discard', label: 'Undo', title: 'Undo this change', class: 'nsm-button nsm-undo' }, () =>
        this.run('undoChange'),
      ),
    )
    const page = h('div', { class: 'nsm-page' }, h('main', { class: 'nsm-doc' }, this.editorHost))
    this.scroller = h('div', { class: 'nsm-scroll' }, page, this.actions)
    root.append(toolbarHost, this.scroller)
    this.toolbarHost = toolbarHost

    setMacros(init.mathMacros)
    const formulas = new Formulas(() => this.scroller)
    this.doc = new DocEditor(this.editorHost, { ...init, codeBlocks: this.codeBlocks, formulas }, {
      onEdit: (id, text, baseVersion) => post({ type: 'edit', id, text, baseVersion }),
      onContentChange: () => this.scheduleCompare(),
      onTransaction: () => {
        if (this.ready) {
          this.refresh()
        }
      },
      onLink: (href) => post({ type: 'openLink', href }),
    })
    this.toolbar = new Toolbar(toolbarHost, this.doc.editor, {
      run: (command) => this.run(command),
      onNextTask: () => this.goToNextTask(),
    })

    document.addEventListener('visibilitychange', () => this.doc.flush())
    this.editorHost.addEventListener('click', (event) => this.activate(this.changeAt(event.target)))
    // Before VS Code reads the context for its menu.
    window.addEventListener('contextmenu', (event) => this.prepareMenu(event), { capture: true })
    this.scroller.addEventListener('scroll', () => this.reportScroll(), { passive: true })
    new ResizeObserver(() => this.placeActions()).observe(this.editorHost)
    new ResizeObserver(() => this.levelBars(true)).observe(toolbarHost)

    window.addEventListener('focus', () => post({ type: 'focused' }))
    if (document.hasFocus()) {
      post({ type: 'focused' })
    }

    this.ready = true
    this.refresh()
  }

  receive(message: ToWebview): void {
    switch (message.type) {
      case 'sync':
        this.doc.receiveSync(message.text, message.version, message.ack)
        break
      case 'baseline':
        this.setBaseline(message.baseline, message.side)
        break
      case 'command':
        this.run(message.command)
        break
      case 'insertText':
        this.doc.editor.view.focus()
        this.view.dispatch(this.view.state.tr.insertText(message.text).scrollIntoView())
        break
      case 'highlighted':
        this.codeBlocks.receiveHighlighted(message.id, message)
        break
      case 'highlightAgain':
        this.codeBlocks.again()
        break
      case 'languagePicked':
        this.codeBlocks.receivePicked(message.id, message.language)
        break
      case 'scrollTo':
        this.follow(message.block)
        break
      case 'barHeight':
        this.otherBarHeight = message.height
        this.levelBars(false)
        break
      case 'flush':
        void this.doc.settle().then(() => post({ type: 'flushed', id: message.id }))
        break
      case 'selection':
        void this.doc
          .settle()
          .then(() => post({ type: 'selectionResult', id: message.id, selection: this.doc.sourceSelection() }))
        break
      case 'debug':
        post({ type: 'debugResult', id: message.id, result: this.debug(message) })
        break
      case 'init':
        break
    }
  }

  private get view() {
    return this.doc.editor.view
  }

  // Commands

  private run(command: EditorCommand): void {
    switch (command) {
      case 'nextChange':
        return this.step(1)
      case 'previousChange':
        return this.step(-1)
      case 'copyAsMarkdown':
        return post({ type: 'copy', text: this.doc.selectionMarkdown() })
      case 'openLink':
      case 'copyLink': {
        const href = this.menuLink ?? (this.doc.editor.getAttributes('link').href as string | undefined)
        if (href) {
          post(command === 'openLink' ? { type: 'openLink', href } : { type: 'copy', text: href })
        }
        return
      }
    }
    if (!this.editable) {
      return
    }
    const chain = this.doc.editor.chain().focus()
    switch (command) {
      case 'undoChange':
        return this.undoActive()
      case 'formula':
        return this.doc.insertFormula()
      case 'editLink':
        return this.toolbar.toggleLinkPopover()
      case 'removeLink':
        chain.extendMarkRange('link').unsetLink().run()
        return
      case 'bold':
        chain.toggleBold().run()
        return
      case 'italic':
        chain.toggleItalic().run()
        return
      case 'strike':
        chain.toggleStrike().run()
        return
      case 'code':
        chain.toggleCode().run()
        return
      case 'clearFormatting':
        chain.unsetAllMarks().run()
        return
      case 'paragraph':
        chain.clearNodes().run()
        return
      case 'heading1':
      case 'heading2':
      case 'heading3':
        chain.setHeading({ level: Number(command.slice(-1)) as 1 | 2 | 3 }).run()
        return
      case 'bulletList':
        chain.toggleBulletList().run()
        return
      case 'orderedList':
        chain.toggleOrderedList().run()
        return
      case 'taskList':
        chain.toggleTaskList().run()
        return
      case 'blockquote':
        chain.toggleBlockquote().run()
        return
      case 'codeBlock':
        chain.toggleCodeBlock().run()
        return
      default:
        // The table commands have the names Tiptap gives them.
        chain[command]().run()
    }
  }

  // Changes

  private get isChatEdit(): boolean {
    return this.baseline?.kind === 'chat'
  }

  private get canUndo(): boolean {
    return this.editable && this.side !== 'original' && !this.isChatEdit
  }

  private setBaseline(baseline: Baseline | null, side: DiffSide): void {
    if (baseline?.kind !== this.baseline?.kind) {
      this.active = null
    }
    this.baseline = baseline
    this.side = side
    document.body.classList.toggle('nsm-side', side !== null)
    document.body.classList.toggle('nsm-original', side === 'original')
    if (!baseline) {
      this.other = null
    } else if (this.other?.text !== baseline.text) {
      this.other = { ...this.doc.parseOther(baseline.text), text: baseline.text }
    }
    this.doc.setReference(this.other?.map ?? null)
    this.compare()
    this.levelBars(true)
  }

  private scheduleCompare(): void {
    if (this.other) {
      clearTimeout(this.compareTimer)
      this.compareTimer = setTimeout(() => this.compare(), COMPARE_DELAY)
    }
  }

  private compare(): void {
    clearTimeout(this.compareTimer)
    const before = this.diff?.changes.length
    this.diff = this.other ? diffDocs(this.other.doc, this.comparable()) : null
    if (this.active !== null && this.diff?.changes.length !== before) {
      this.active = null
    }
    this.showChanges()
  }

  /** The document without the empty last paragraph the editor adds for the cursor. */
  private comparable(): PMNode {
    const { doc } = this.view.state
    const isEmpty = (node: PMNode | null | undefined) => node?.type.name === 'paragraph' && node.content.size === 0
    return doc.childCount > 1 && isEmpty(doc.lastChild) && !isEmpty(this.other?.doc.lastChild)
      ? doc.cut(0, doc.content.size - 2)
      : doc
  }

  private showChanges(): void {
    const meta: ChangesMeta = { diff: this.diff, side: this.side, active: this.active }
    this.view.dispatch(this.view.state.tr.setMeta(changesKey, meta).setMeta('preventUpdate', true))
    this.placeActions()
  }

  private changeAt(target: EventTarget | null): number | null {
    const value = target instanceof Element ? target.closest<HTMLElement>('[data-change]')?.dataset.change : undefined
    return value === undefined ? null : Number(value)
  }

  private activate(change: number | null, reveal = false): void {
    if (change !== this.active) {
      this.active = change
      this.showChanges()
    }
    if (reveal && change !== null) {
      const element = this.elementOf(change) ?? this.blockNear(change)
      element?.scrollIntoView({ block: 'center' })
      this.placeActions()
    }
  }

  private elementOf(change: number): HTMLElement | null {
    return this.editorHost.querySelector<HTMLElement>(`[data-change="${change}"]`)
  }

  /** The block nearest to a change that only the other half of a diff shows. */
  private blockNear(change: number): HTMLElement | null {
    const { doc } = this.view.state
    const $at = doc.resolve(Math.min(this.diff?.changes[change]?.from ?? 0, doc.content.size))
    const element = this.view.nodeDOM($at.posAtIndex(Math.min($at.index(0), doc.childCount - 1), 0))
    return element instanceof HTMLElement ? element : null
  }

  private step(direction: 1 | -1): void {
    const count = this.diff?.changes.length ?? 0
    if (count > 0) {
      const from = this.active ?? (direction === 1 ? -1 : count)
      this.activate((from + direction + count) % count, true)
    }
  }

  private placeActions(): void {
    const element = this.active === null ? null : this.elementOf(this.active)
    this.actions.hidden = !element || !this.canUndo
    if (!element || this.actions.hidden) {
      return
    }
    const frame = this.scroller.getBoundingClientRect()
    const top = element.getBoundingClientRect().top - frame.top + this.scroller.scrollTop
    const right = frame.right - this.editorHost.getBoundingClientRect().right
    this.actions.style.top = `${Math.max(2, top - 30)}px`
    this.actions.style.right = `${Math.max(8, right)}px`
  }

  /** The active change, against the document as it is now. */
  private current(): Change | null {
    this.compare()
    return this.active === null ? null : (this.diff?.changes[this.active] ?? null)
  }

  private undoActive(): void {
    const change = this.canUndo ? this.current() : null
    if (change && this.other) {
      const { from, to, oldFrom, oldTo } = change
      this.active = null
      this.view.dispatch(this.view.state.tr.step(replaceBlocks(from, to, this.other.doc, oldFrom, oldTo)))
      this.doc.flush()
      this.compare()
    }
  }

  // Side by side

  /** Makes up for the toolbar, which only the editable half has. */
  private levelBars(report: boolean): void {
    const height = this.side === null ? 0 : this.toolbarHost.offsetHeight
    this.scroller.style.marginTop = this.side === null ? '' : `${Math.max(0, this.otherBarHeight - height)}px`
    if (report && this.side !== null) {
      post({ type: 'barHeight', height })
    }
  }

  private reportScroll(): void {
    if (this.side === null || !this.diff || performance.now() < this.following) {
      return
    }
    const top = this.scroller.getBoundingClientRect().top
    const blocks = Array.from(this.view.dom.children).filter((element) => !element.classList.contains('ProseMirror-widget'))
    const index = blocks.findIndex((element) => element.getBoundingClientRect().bottom > top)
    const block = blocks[index]
    if (!block) {
      return
    }
    const box = block.getBoundingClientRect()
    if (index === 0 && box.top > top) {
      // In the space above the first block: how far above, in pixels.
      post({ type: 'scrolled', block: top - box.top })
      return
    }
    const within = Math.min(1, Math.max(0, (top - box.top) / Math.max(1, box.height)))
    let nearest: [number, number] = [0, 0]
    for (const pair of this.diff.aligned) {
      if (pair[1] > index) {
        break
      }
      nearest = pair
    }
    post({ type: 'scrolled', block: nearest[0] + Math.min(index - nearest[1], 1) + (index === nearest[1] ? within : 0) })
  }

  private follow(position: number): void {
    const index = Math.max(0, Math.floor(position))
    const block = this.view.dom.children[index]
    if (block) {
      const box = block.getBoundingClientRect()
      this.following = performance.now() + 150
      this.scroller.scrollTop += box.top - this.scroller.getBoundingClientRect().top + (position < 0 ? position : box.height * (position - index))
    }
  }

  // Everything else

  private prepareMenu(event: MouseEvent): void {
    const target = event.target instanceof Element ? event.target : null
    if (!target || !this.editorHost.contains(target)) {
      return
    }
    const { state } = this.view
    const at = this.view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
    const inside = at !== undefined && !state.selection.empty && at >= state.selection.from && at <= state.selection.to
    if (at !== undefined && !inside) {
      const image = target.closest('img') ? state.doc.nodeAt(at) : null
      const selection =
        image?.type.name === 'image' ? NodeSelection.create(state.doc, at) : TextSelection.near(state.doc.resolve(at))
      this.view.dispatch(state.tr.setSelection(selection))
    }
    this.menuLink = target.closest('a')?.getAttribute('href') ?? null
    this.activate(this.changeAt(target))
    this.setMenuContext()
  }

  private setMenuContext(): void {
    const { editor } = this.doc
    this.editorHost.dataset.vscodeContext = JSON.stringify({
      webviewSection: 'editor',
      nsmSession: this.sessionId,
      nsmEditable: this.editable,
      nsmHasSelection: !this.view.state.selection.empty,
      nsmInCode: editor.isActive('codeBlock') || editor.isActive('rawBlock'),
      nsmInTable: editor.isActive('table'),
      nsmOnLink: this.menuLink !== null,
      nsmOnChange: this.active !== null && this.canUndo,
      preventDefaultContextMenuItems: false,
    })
  }

  /** Updates everything that depends on the selection or the document's content. */
  private refresh(): void {
    this.toolbar.update()
    this.toolbar.setProgress(this.doc.taskProgress())
    this.setMenuContext()
  }

  private goToNextTask(): void {
    const { state } = this.view
    const open: number[] = []
    state.doc.descendants((node, position) => {
      if (node.type.name === 'taskItem' && node.attrs.checked !== true) {
        open.push(position)
      }
    })
    const target = open.find((position) => position > state.selection.from) ?? open[0]
    if (target !== undefined) {
      this.doc.editor.chain().focus().setTextSelection(target + 2).scrollIntoView().run()
    }
  }

  private debug(message: DebugAction): unknown {
    const { state } = this.view
    switch (message.action) {
      case 'insertText': {
        const text = docText(state.doc)
        const index = message.before === undefined ? -1 : text.text.indexOf(message.before)
        const position = index === -1 ? state.doc.content.size - 1 : (text.positions[index] ?? 0)
        this.view.dispatch(state.tr.insertText(message.text, position))
        break
      }
      case 'toggleTask': {
        const tasks: { position: number; checked: boolean }[] = []
        state.doc.descendants((node, position) => {
          if (node.type.name === 'taskItem') {
            tasks.push({ position, checked: node.attrs.checked === true })
          }
        })
        const task = tasks[message.index]
        if (task) {
          this.view.dispatch(state.tr.setNodeAttribute(task.position, 'checked', !task.checked))
        }
        break
      }
      case 'select': {
        const text = docText(state.doc)
        const start = text.text.indexOf(message.text)
        const range = start === -1 ? null : toPositions(text, { start, end: start + message.text.length })
        if (!range) {
          return { error: `"${message.text}" is not in the document` }
        }
        this.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, range.from, range.to)))
        break
      }
      case 'click': {
        const element = document.querySelector<HTMLElement>(message.selector)
        if (!element) {
          return { error: `Nothing in the editor matches ${message.selector}` }
        }
        element.click()
        break
      }
      case 'state':
        break
    }
    this.doc.flush()
    this.compare()
    const { doc } = this.view.state
    const marks = this.diff?.marks ?? []
    const result: DebugState = {
      markdown: this.doc.markdown(),
      tasks: this.doc.taskProgress(),
      editable: this.doc.editor.isEditable,
      side: this.side,
      code: Array.from(this.editorHost.querySelectorAll('.nsm-code'), (block) => ({
        language: block.querySelector('.nsm-language')?.textContent ?? '',
        colors: new Set(Array.from(block.querySelectorAll('code [style]'), (span) => span.getAttribute('style'))).size,
      })),
      comparison: this.baseline && {
        kind: this.baseline.kind,
        changes: this.diff?.changes.length ?? 0,
        added: marks.flatMap((mark) => (mark.kind === 'added' ? [doc.textBetween(mark.from, mark.to, ' ')] : [])),
        removed: marks.flatMap((mark) =>
          mark.kind === 'removed' ? [mark.content.textBetween(0, mark.content.size, ' ')] : [],
        ),
      },
    }
    return result
  }
}

let app: App | undefined
const root = document.getElementById('app')

window.addEventListener('message', (event: MessageEvent<ToWebview>) => {
  const message = event.data
  if (message.type === 'init') {
    if (!app && root) {
      app = new App(root, message)
    }
    return
  }
  app?.receive(message)
})

post({ type: 'ready' })
