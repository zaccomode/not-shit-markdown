import type { Editor } from '@tiptap/core'
import type { EditorCommand } from '../shared/protocol.ts'
import type { TaskProgress } from '../shared/tasks.ts'
import { button, h } from './dom.ts'

interface ToggleButton {
  element: HTMLButtonElement
  isActive: () => boolean
  isEnabled?: () => boolean
}

export interface ToolbarCallbacks {
  run(command: EditorCommand): void
  onNextTask(): void
}

const BLOCK_TYPES = ['Text', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4'] as const

const TABLE_ACTIONS: { label: string; command: EditorCommand | null }[] = [
  { label: 'Insert table', command: null },
  { label: 'Add row above', command: 'addRowBefore' },
  { label: 'Add row below', command: 'addRowAfter' },
  { label: 'Add column left', command: 'addColumnBefore' },
  { label: 'Add column right', command: 'addColumnAfter' },
  { label: 'Delete row', command: 'deleteRow' },
  { label: 'Delete column', command: 'deleteColumn' },
  { label: 'Delete table', command: 'deleteTable' },
]

/** Formatting controls and task progress. */
export class Toolbar {
  private readonly toggles: ToggleButton[] = []
  private readonly blockType: HTMLSelectElement
  private readonly tableMenu: HTMLSelectElement
  private readonly progress: HTMLButtonElement
  private readonly progressFill: HTMLElement
  private readonly progressLabel: HTMLElement
  private readonly linkPopover: HTMLElement
  private readonly linkInput: HTMLInputElement

  constructor(
    private readonly element: HTMLElement,
    private readonly editor: Editor,
    callbacks: ToolbarCallbacks,
  ) {
    const chain = () => editor.chain().focus()

    this.blockType = h('select', { class: 'nsm-select', title: 'Text style', 'aria-label': 'Text style' })
    for (const label of BLOCK_TYPES) {
      this.blockType.append(h('option', {}, label))
    }
    this.blockType.addEventListener('change', () => {
      const level = this.blockType.selectedIndex
      if (level === 0) {
        chain().setParagraph().run()
      } else {
        chain().setHeading({ level: level as 1 | 2 | 3 | 4 }).run()
      }
    })

    this.tableMenu = h('select', { class: 'nsm-select nsm-select-menu', title: 'Table', 'aria-label': 'Table' })
    this.tableMenu.append(h('option', { value: '' }, 'Table'))
    TABLE_ACTIONS.forEach((action, index) => this.tableMenu.append(h('option', { value: String(index) }, action.label)))
    this.tableMenu.addEventListener('change', () => {
      const action = TABLE_ACTIONS[Number(this.tableMenu.value)]
      if (action?.command) {
        callbacks.run(action.command)
      } else if (action) {
        chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
      }
      this.tableMenu.value = ''
    })

    const toggle = (
      name: string,
      title: string,
      run: () => void,
      isActive: () => boolean,
      isEnabled?: () => boolean,
    ): HTMLButtonElement => {
      const element = button({ icon: name, title, class: 'nsm-icon-button' }, run)
      this.toggles.push({ element, isActive, ...(isEnabled ? { isEnabled } : {}) })
      return element
    }
    const inCode = () => editor.isActive('codeBlock') || editor.isActive('rawBlock')

    this.linkInput = h('input', { class: 'nsm-input', type: 'url', placeholder: 'https://…', 'aria-label': 'Link address' })
    this.linkPopover = h(
      'div',
      { class: 'nsm-popover', hidden: true },
      this.linkInput,
      button({ label: 'Apply', title: 'Apply link', class: 'nsm-button nsm-button-primary' }, () => this.applyLink()),
      button({ label: 'Remove', title: 'Remove link', class: 'nsm-button' }, () => {
        this.linkInput.value = ''
        this.applyLink()
      }),
    )
    this.linkInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        this.applyLink()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        this.linkPopover.hidden = true
        editor.commands.focus()
      }
    })

    this.progressFill = h('span', { class: 'nsm-progress-fill' })
    this.progressLabel = h('span', { class: 'nsm-progress-label' })
    this.progress = h(
      'button',
      { type: 'button', class: 'nsm-progress', hidden: true },
      h('span', { class: 'nsm-progress-bar' }, this.progressFill),
      this.progressLabel,
    )
    this.progress.addEventListener('click', () => callbacks.onNextTask())

    const group = (...children: HTMLElement[]) => h('div', { class: 'nsm-toolbar-group' }, ...children)
    element.append(
      group(this.blockType),
      group(
        toggle('bold', 'Bold', () => chain().toggleBold().run(), () => editor.isActive('bold'), () => !inCode()),
        toggle('italic', 'Italic', () => chain().toggleItalic().run(), () => editor.isActive('italic'), () => !inCode()),
        toggle('strikethrough', 'Strikethrough', () => chain().toggleStrike().run(), () => editor.isActive('strike'), () => !inCode()),
        toggle('code', 'Inline code', () => chain().toggleCode().run(), () => editor.isActive('code'), () => !inCode()),
        toggle('link', 'Link', () => this.toggleLinkPopover(), () => editor.isActive('link'), () => !inCode()),
      ),
      group(
        toggle('list-unordered', 'Bulleted list', () => chain().toggleBulletList().run(), () => editor.isActive('bulletList')),
        toggle('list-ordered', 'Numbered list', () => chain().toggleOrderedList().run(), () => editor.isActive('orderedList')),
        toggle('tasklist', 'Task list', () => chain().toggleTaskList().run(), () => editor.isActive('taskList')),
      ),
      group(
        toggle('quote', 'Quote', () => chain().toggleBlockquote().run(), () => editor.isActive('blockquote')),
        toggle('symbol-snippet', 'Code block', () => chain().toggleCodeBlock().run(), () => editor.isActive('codeBlock')),
        toggle('symbol-operator', 'Formula (LaTeX)', () => callbacks.run('formula'), () => editor.isActive('inlineMath') || editor.isActive('blockMath'), () => !inCode()),
        toggle('horizontal-rule', 'Divider', () => chain().setHorizontalRule().run(), () => false),
        this.tableMenu,
      ),
      h('div', { class: 'nsm-toolbar-spacer' }),
      this.progress,
      this.linkPopover,
    )
  }

  /** Reflects the editor's current selection in the controls. */
  update(): void {
    for (const { element, isActive, isEnabled } of this.toggles) {
      element.classList.toggle('nsm-active', isActive())
      element.disabled = isEnabled ? !isEnabled() : false
    }
    const heading = this.editor.getAttributes('heading').level as number | undefined
    this.blockType.selectedIndex = this.editor.isActive('heading') && heading && heading <= 4 ? heading : 0
    this.blockType.disabled = this.editor.isActive('rawBlock')

    const inTable = this.editor.isActive('table')
    Array.from(this.tableMenu.options).forEach((option, index) => {
      const action = TABLE_ACTIONS[index - 1]
      option.disabled = action ? (action.command !== null) !== inTable : false
    })
  }

  setProgress({ total, done }: TaskProgress): void {
    this.progress.hidden = total === 0
    const label = `${done} of ${total} tasks done`
    this.progress.title = total === done ? label : `${label}. Go to the next open task.`
    this.progress.setAttribute('aria-label', label)
    this.progress.classList.toggle('nsm-progress-complete', total > 0 && total === done)
    this.progressFill.style.width = total === 0 ? '0' : `${(done / total) * 100}%`
    this.progressLabel.textContent = `${done}/${total}`
  }

  toggleLinkPopover(): void {
    if (!this.linkPopover.hidden) {
      this.linkPopover.hidden = true
      return
    }
    this.linkInput.value = (this.editor.getAttributes('link').href as string | undefined) ?? ''
    this.linkPopover.hidden = false
    this.linkInput.focus()
    this.linkInput.select()
  }

  private applyLink(): void {
    const href = this.linkInput.value.trim()
    this.linkPopover.hidden = true
    const chain = this.editor.chain().focus().extendMarkRange('link')
    if (!href) {
      chain.unsetLink().run()
    } else if (this.editor.state.selection.empty && !this.editor.isActive('link')) {
      chain.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run()
    } else {
      chain.setLink({ href }).run()
    }
  }
}
