/** What the document is being compared with. */
export type BaselineKind = 'chat' | 'diff'

export interface Baseline {
  kind: BaselineKind
  /** Completes "compared with …". */
  label: string
  text: string
}

/** Which half of a side-by-side diff an editor is, or null when it is on its own. */
export type DiffSide = 'original' | 'modified' | null

/** Commands that run in the editor. Each is registered as `notShitMarkdown.<name>`. */
export const EDITOR_COMMANDS = [
  'bold',
  'italic',
  'strike',
  'code',
  'editLink',
  'clearFormatting',
  'paragraph',
  'heading1',
  'heading2',
  'heading3',
  'bulletList',
  'orderedList',
  'taskList',
  'blockquote',
  'codeBlock',
  'formula',
  'addRowBefore',
  'addRowAfter',
  'addColumnBefore',
  'addColumnAfter',
  'deleteRow',
  'deleteColumn',
  'deleteTable',
  'openLink',
  'copyLink',
  'removeLink',
  'copyAsMarkdown',
  'nextChange',
  'previousChange',
  'undoChange',
] as const

export type EditorCommand = (typeof EDITOR_COMMANDS)[number]

/** A selection as offsets into the Markdown source. */
export interface SourceSelection {
  start: number
  end: number
}

/** Part of a code block drawn in its own style, as offsets into the code. */
export interface CodeSpan {
  from: number
  to: number
  /** A hex colour, or empty for the editor's own. */
  color: string
  /** 1 is italic, 2 bold, 4 underlined and 8 struck through, added together. */
  fontStyle: number
}

export type DebugAction =
  | { action: 'state' }
  | { action: 'insertText'; text: string; before?: string }
  | { action: 'toggleTask'; index: number }
  | { action: 'select'; text: string }
  | { action: 'click'; selector: string }

export type ToWebview =
  | {
      type: 'init'
      /** Identifies this editor in commands invoked from its context menu. */
      sessionId: string
      text: string
      version: number
      /** Webview URI of the document's folder, for relative images. */
      resourceBase: string
      /** The user's `markdown.math.macros`. */
      mathMacros: Record<string, string>
      editable: boolean
      debug: boolean
    }
  /** The document's text. `ack` is set on the reply to the edit with that id. */
  | { type: 'sync'; text: string; version: number; ack?: number }
  | { type: 'baseline'; baseline: Baseline | null; side: DiffSide }
  | { type: 'command'; command: EditorCommand }
  | { type: 'insertText'; text: string }
  /** How to draw some code. `name` is what VS Code calls the language, when it knows it. */
  | { type: 'highlighted'; id: number; name: string | null; spans: CodeSpan[] }
  /** Code has to be drawn again: the user's colours or the installed languages changed. */
  | { type: 'highlightAgain' }
  /** The language chosen for a code block, or null for none. */
  | { type: 'languagePicked'; id: number; language: string | null }
  /** The other half of a side-by-side diff scrolled: show this block, counted in this editor's document. */
  | { type: 'scrollTo'; block: number }
  /** How tall the bars above the other half's document are, so that the two documents can start level. */
  | { type: 'barHeight'; height: number }
  /** Asks the editor to send any pending changes now, before the document is saved. */
  | { type: 'flush'; id: number }
  /** Asks where the selection is in the source, after sending any pending changes. */
  | { type: 'selection'; id: number }
  | ({ type: 'debug'; id: number } & DebugAction)

export type FromWebview =
  | { type: 'ready' }
  /** The editor's text, derived from the document at `baseVersion`. */
  | { type: 'edit'; id: number; text: string; baseVersion: number }
  | { type: 'openLink'; href: string }
  | { type: 'copy'; text: string }
  | { type: 'highlight'; id: number; language: string; code: string; theme: { id: string; dark: boolean } }
  | { type: 'pickLanguage'; id: number; current: string }
  | { type: 'focused' }
  /** The block at the top of the view, and how far into it, or below 0 for pixels above the first one. */
  | { type: 'scrolled'; block: number }
  | { type: 'barHeight'; height: number }
  /** Every change up to the `flush` with this id is in the document. */
  | { type: 'flushed'; id: number }
  | { type: 'selectionResult'; id: number; selection: SourceSelection }
  | { type: 'debugResult'; id: number; result: unknown }

export interface DebugState {
  markdown: string
  tasks: { total: number; done: number }
  editable: boolean
  side: DiffSide
  /** Each code block's language as shown, and how many colours it is drawn in. */
  code: { language: string; colors: number }[]
  /** What the document is compared with, and how it differs: added and removed text in document order. */
  comparison: { kind: BaselineKind; changes: number; added: string[]; removed: string[] } | null
}
