import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import * as vscode from 'vscode'
import { mergeText } from '../shared/merge.ts'
import type {
  Baseline,
  DebugAction,
  DiffSide,
  EditorCommand,
  FromWebview,
  SourceSelection,
  ToWebview,
} from '../shared/protocol.ts'
import { isChatOriginal, textBeforeChatEdits } from './chatEdits.ts'
import { pickLanguage } from './languagePicker.ts'
import { Highlighter, type Contributor } from './highlighter.ts'
import { positionIn, readText, updateText } from './documentEdits.ts'

const DEBUG_TIMEOUT = 15_000
const FLUSH_TIMEOUT = 1000
const BASELINE_DELAY = 30
const SELECTION_TIMEOUT = 2000

/** The document an editor is being compared with in a diff that VS Code opened. */
interface DiffPartner {
  document: vscode.TextDocument
  label: string
  /** Set when that document is showing in the other half of the diff. */
  session?: EditorSession
  side: DiffSide
}

/** Where a document's relative images are. A webview cannot load them from Git, so an old version shows today's. */
function folderOf(uri: vscode.Uri): vscode.Uri {
  const onDisk = uri.scheme === 'git' ? uri.with({ scheme: 'file', query: '', fragment: '' }) : uri
  return vscode.Uri.joinPath(onDisk, '..')
}

/** The languages, grammars and themes of every extension that is turned on, VS Code's own included. */
function installedContributors(): Contributor[] {
  return vscode.extensions.all.flatMap(({ packageJSON, extensionUri }) => {
    const { contributes } = packageJSON as { contributes?: Contributor['contributes'] }
    return contributes?.languages || contributes?.grammars || contributes?.themes
      ? [
          {
            contributes,
            read: async (path: string) =>
              new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(extensionUri, path))),
          },
        ]
      : []
  })
}

/** One open editor tab, or one half of a diff, on a document. */
export class EditorSession {
  /** Document text by version, for the versions this editor may still be working from. */
  private readonly history = new Map<number, string>()
  private readonly disposables: vscode.Disposable[] = []
  private readonly debugWaiters = new Map<number, (result: unknown) => void>()
  private readonly flushWaiters = new Map<number, () => void>()
  private readonly selectionWaiters = new Map<number, (selection: SourceSelection) => void>()
  private requestId = 0
  private queue: Promise<void> = Promise.resolve()
  private partner: DiffPartner | null = null
  private sentBaseline = ''
  private baselineTimer: ReturnType<typeof setTimeout> | undefined
  private barHeight: number | undefined
  readonly id = randomUUID()
  readonly created = Date.now()
  readonly editable: boolean
  private markReady: () => void = () => {}
  readonly ready = new Promise<void>((resolve) => {
    this.markReady = resolve
  })

  constructor(
    private readonly provider: MarkdownEditorProvider,
    readonly document: vscode.TextDocument,
    readonly panel: vscode.WebviewPanel,
  ) {
    this.editable = vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) !== false
    this.disposables.push(
      panel.webview.onDidReceiveMessage((message: FromWebview) => this.receive(message)),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length === 0) {
          return
        }
        if (event.document === document) {
          this.postText()
          this.scheduleBaseline()
        } else if (event.document === this.partner?.document) {
          this.refreshBaseline()
        } else if (isChatOriginal(event.document, document)) {
          this.scheduleBaseline()
        }
      }),
      vscode.workspace.onDidOpenTextDocument((opened) => {
        if (isChatOriginal(opened, document)) {
          this.scheduleBaseline()
        }
      }),
      vscode.workspace.onDidCloseTextDocument((closed) => {
        if (isChatOriginal(closed, document)) {
          this.scheduleBaseline()
        }
      }),
    )
  }

  post(message: ToWebview): void {
    void this.panel.webview.postMessage(message)
  }

  /** Resolves once the editor's pending changes are in the document, or after a short wait. */
  flush(): Promise<void> {
    const id = ++this.requestId
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.flushWaiters.delete(id)
        resolve()
      }
      const timer = setTimeout(done, FLUSH_TIMEOUT)
      this.flushWaiters.set(id, done)
      this.post({ type: 'flush', id })
    })
  }

  /** The selection, or the block the cursor is in, as a range of the document. */
  async selection(): Promise<vscode.Range> {
    const id = ++this.requestId
    const selection = await new Promise<SourceSelection>((resolve) => {
      const timer = setTimeout(() => resolve({ start: 0, end: 0 }), SELECTION_TIMEOUT)
      this.selectionWaiters.set(id, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      this.post({ type: 'selection', id })
    })
    this.selectionWaiters.delete(id)
    const text = readText(this.document)
    return new vscode.Range(positionIn(text, selection.start), positionIn(text, selection.end))
  }

  debug(action: DebugAction): Promise<unknown> {
    const id = ++this.requestId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.debugWaiters.delete(id)
        reject(new Error(`The editor did not answer "${action.action}" in time`))
      }, DEBUG_TIMEOUT)
      this.debugWaiters.set(id, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      this.post({ type: 'debug', id, ...action })
    })
  }

  dispose(): void {
    clearTimeout(this.baselineTimer)
    vscode.Disposable.from(...this.disposables).dispose()
  }

  // Comparing

  get hasPartner(): boolean {
    return this.partner !== null
  }

  get side(): DiffSide {
    return this.partner?.side ?? null
  }

  /** Shows the document as one side of a diff with another. */
  setPartner(partner: DiffPartner): void {
    this.partner = partner
    this.refreshBaseline()
  }

  private baseline(): Baseline | null {
    if (this.partner) {
      return { kind: 'diff', label: this.partner.label, text: readText(this.partner.document) }
    }
    const before = textBeforeChatEdits(this.document)
    return before === undefined ? null : { kind: 'chat', label: 'the text before chat edited it', text: before }
  }

  /** An edit reaches the document and the text from before chat edits one after the other: wait for both. */
  private scheduleBaseline(): void {
    clearTimeout(this.baselineTimer)
    this.baselineTimer = setTimeout(() => this.refreshBaseline(), BASELINE_DELAY)
  }

  refreshBaseline(force = false): void {
    const baseline = this.baseline()
    const side = this.partner?.side ?? null
    const key = JSON.stringify([baseline, side])
    if (force || key !== this.sentBaseline) {
      this.sentBaseline = key
      this.post({ type: 'baseline', baseline, side })
    }
  }

  // Messages from the editor

  private postText(ack?: number): void {
    const text = readText(this.document)
    this.history.set(this.document.version, text)
    this.post({ type: 'sync', text, version: this.document.version, ...(ack === undefined ? {} : { ack }) })
  }

  private receive(message: FromWebview): void {
    switch (message.type) {
      case 'ready': {
        const text = readText(this.document)
        this.history.set(this.document.version, text)
        this.post({
          type: 'init',
          sessionId: this.id,
          text,
          version: this.document.version,
          resourceBase: this.panel.webview.asWebviewUri(folderOf(this.document.uri)).toString(),
          mathMacros: vscode.workspace.getConfiguration('markdown.math', this.document.uri).get('macros') ?? {},
          editable: this.editable,
          debug: this.provider.debug,
        })
        this.refreshBaseline(true)
        this.markReady()
        break
      }
      case 'edit':
        this.queue = this.queue
          .then(() => this.applyEdit(message.id, message.text, message.baseVersion))
          .catch((error: unknown) => {
            void vscode.window.showErrorMessage(`Not Shit Markdown could not apply an edit: ${String(error)}`)
          })
        break
      case 'focused':
        this.provider.focused = this
        break
      case 'scrolled':
        this.partner?.session?.post({ type: 'scrollTo', block: message.block })
        break
      case 'barHeight':
        this.barHeight = message.height
        this.partner?.session?.post(message)
        // The other half may have reported its own before this one was listening.
        if (this.partner?.session?.barHeight !== undefined) {
          this.post({ type: 'barHeight', height: this.partner.session.barHeight })
        }
        break
      case 'copy':
        void vscode.env.clipboard.writeText(message.text)
        break
      case 'openLink':
        void this.openLink(message.href)
        break
      case 'highlight':
        void this.highlight(message)
        break
      case 'pickLanguage':
        void pickLanguage(this.provider.highlighter, message.current).then((picked) => {
          if (picked) {
            this.post({ type: 'languagePicked', id: message.id, language: picked.language })
          }
        })
        break
      case 'flushed':
        this.flushWaiters.get(message.id)?.()
        break
      case 'selectionResult':
        this.selectionWaiters.get(message.id)?.(message.selection)
        break
      case 'debugResult':
        this.debugWaiters.get(message.id)?.(message.result)
        this.debugWaiters.delete(message.id)
        break
    }
  }

  private async highlight(message: Extract<FromWebview, { type: 'highlight' }>): Promise<void> {
    const { id, language, code, theme } = message
    const { highlighter } = this.provider
    const customizations = vscode.workspace.getConfiguration('editor').get<Record<string, unknown>>('tokenColorCustomizations')
    const spans = await highlighter
      .highlight({ language, code, theme, ...(customizations ? { customizations } : {}) })
      .catch((error: unknown) => {
        console.error(`Not Shit Markdown could not highlight ${language}:`, error)
        return []
      })
    this.post({ type: 'highlighted', id, name: highlighter.resolve(language)?.name ?? null, spans })
  }

  /** Opens the diff this editor is half of as Markdown source. Returns false when it is on its own. */
  async openTextDiff(): Promise<boolean> {
    if (!this.partner) {
      return false
    }
    const uris = [this.partner.document.uri, this.document.uri]
    const [original, modified] = this.partner.side === 'original' ? uris.reverse() : uris
    if (original && modified) {
      await openDiff(original, modified, false)
    }
    return true
  }

  /**
   * Applies the editor's text to the document. If the document moved on since
   * the version the editor was working from, the two are merged first.
   */
  private async applyEdit(id: number, text: string, baseVersion: number): Promise<void> {
    for (const version of this.history.keys()) {
      if (version < baseVersion) {
        this.history.delete(version)
      }
    }
    try {
      await updateText(this.document, (current) => {
        if (baseVersion === this.document.version) {
          return text
        }
        const base = this.history.get(baseVersion)
        return base === undefined ? text : mergeText(base, text, current)
      })
    } finally {
      // The editor waits for this reply before it sends anything else.
      this.postText(id)
    }
  }

  private async openLink(href: string): Promise<void> {
    if (/^(?:https?|mailto):/i.test(href)) {
      await vscode.env.openExternal(vscode.Uri.parse(href))
      return
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      return
    }
    const file = href.split('#')[0]
    if (file) {
      const target = vscode.Uri.joinPath(this.document.uri, '..', decodeURIComponent(file))
      await vscode.commands.executeCommand('vscode.open', target)
    }
  }
}

/** Opens a diff in the editor with the id `override`, or in VS Code's text editor when that is false. */
export async function openDiff(original: vscode.Uri, modified: vscode.Uri, override: string | false): Promise<void> {
  // `override` is what the built-in notebook diff uses, but is not in the typings.
  const options = { override } as vscode.TextDocumentShowOptions
  const name = modified.path.split('/').at(-1) ?? ''
  await vscode.commands.executeCommand('vscode.diff', original, modified, name, options)
}

/** Whether `a` is the older of two versions of a file that Git provides, or null when that is not clear. */
function isOlder(a: vscode.Uri, b: vscode.Uri): boolean | null {
  const ref = (uri: vscode.Uri): string | null => {
    try {
      const query = JSON.parse(uri.query) as { ref?: unknown }
      return typeof query.ref === 'string' ? query.ref : null
    } catch {
      return null
    }
  }
  if ((a.scheme === 'file') !== (b.scheme === 'file')) {
    return b.scheme === 'file'
  }
  const [left, right] = [ref(a), ref(b)]
  if (left === null || right === null || left === right) {
    return null
  }
  const isStaged = (value: string) => value === '' || value === '~'
  if (isStaged(left) !== isStaged(right)) {
    return isStaged(right)
  }
  const isParent = (value: string) => /[\^~]\d*$/.test(value)
  return isParent(left) === isParent(right) ? null : isParent(left)
}

export class MarkdownEditorProvider implements vscode.CustomTextEditorProvider {
  static readonly viewType = 'notShitMarkdown.editor'

  private readonly sessions = new Set<EditorSession>()
  readonly highlighter: Highlighter

  constructor(private readonly context: vscode.ExtensionContext) {
    this.highlighter = new Highlighter(installedContributors, () =>
      readFile(vscode.Uri.joinPath(context.extensionUri, 'dist', 'onig.wasm').fsPath),
    )
    context.subscriptions.push(
      vscode.window.tabGroups.onDidChangeTabs(() => this.updateInDiff()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.updateInDiff()),
      vscode.extensions.onDidChange(() => {
        this.highlighter.reset()
        this.highlightAgain()
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('editor.tokenColorCustomizations')) {
          this.highlightAgain()
        }
      }),
    )
  }

  /** The editor that had the keyboard last. */
  focused: EditorSession | undefined

  private highlightAgain(): void {
    for (const session of this.sessions) {
      session.post({ type: 'highlightAgain' })
    }
  }

  get debug(): boolean {
    return this.context.extensionMode === vscode.ExtensionMode.Test
  }

  resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
    const roots = [
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview'),
      folderOf(document.uri),
      ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
    ]
    panel.webview.options = { enableScripts: true, localResourceRoots: roots }

    const session = new EditorSession(this, document, panel)
    this.sessions.add(session)
    panel.onDidChangeViewState(() => this.updateInDiff())
    panel.onDidDispose(() => {
      session.dispose()
      this.sessions.delete(session)
      this.updateInDiff()
    })
    panel.webview.html = this.html(panel.webview)
    void this.pairUp(session)
  }

  /**
   * Works out whether an editor is half of a diff, and joins it to the other
   * half. VS Code's API for custom diff editors is not open to published
   * extensions; without it, each half is opened as if it were on its own. The
   * signs of a diff are that no tab is on just this document, and that another
   * such editor opened at the same time.
   */
  private async pairUp(session: EditorSession): Promise<void> {
    for (let attempt = 0; attempt < 40 && this.sessions.has(session) && !session.hasPartner; attempt += 1) {
      const candidates = [...this.sessions].filter(
        (other) =>
          other !== session &&
          !other.hasPartner &&
          Math.abs(other.created - session.created) < 3000 &&
          !this.hasOwnTab(other),
      )
      const other = candidates.at(-1)
      const tab = vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((open) => open.isActive && !open.input)
      if (other && tab && !this.hasOwnTab(session)) {
        const older = isOlder(session.document.uri, other.document.uri)
        const first = [...this.sessions].indexOf(session) < [...this.sessions].indexOf(other)
        const [original, modified] = (older ?? first) ? [session, other] : [other, session]
        const label = 'the other version'
        original.setPartner({ document: modified.document, session: modified, side: 'original', label })
        modified.setPartner({ document: original.document, session: original, side: 'modified', label })
        this.updateInDiff()
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /**
   * Keeps the context key the commands' `when` clauses use for diffs: VS Code
   * leaves `activeCustomEditorId` empty while one of ours is in front.
   */
  private updateInDiff(): void {
    // The tab of a diff between custom editors has no input that extensions can see.
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab
    const inDiff = tab !== undefined && !tab.input && [...this.sessions].some((session) => session.hasPartner && session.panel.visible)
    void vscode.commands.executeCommand('setContext', 'notShitMarkdown.inDiff', inDiff)
  }

  private hasOwnTab(session: EditorSession): boolean {
    const uri = session.document.uri.toString()
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
    const own = tabs.filter((tab) => tab.input instanceof vscode.TabInputCustom && tab.input.uri.toString() === uri)
    const open = [...this.sessions].filter((other) => other.document === session.document && !other.hasPartner)
    // The same document can be open in a tab and in a diff; the newest editors are then the diff's.
    return open.indexOf(session) < own.length
  }

  /**
   * Holds a save until every editor showing the document has sent its latest
   * changes, so that saving straight after typing saves what was typed.
   */
  flushBeforeSave(event: vscode.TextDocumentWillSaveEvent): void {
    const sessions = [...this.sessions].filter((session) => session.document === event.document)
    if (sessions.length > 0) {
      event.waitUntil(Promise.all(sessions.map((session) => session.flush())))
    }
  }

  sendCommand(command: EditorCommand, argument?: unknown): void {
    this.target(argument)?.post({ type: 'command', command })
  }

  /** The editor whose context menu invoked a command, when `argument` says so, and otherwise the active one. */
  target(argument?: unknown): EditorSession | undefined {
    const sessions = [...this.sessions]
    const id = (argument as { nsmSession?: unknown } | undefined)?.nsmSession
    const visible = sessions.filter((session) => session.panel.visible)
    // VS Code never calls half of a diff active, so go by which had the keyboard last.
    return (
      sessions.find((session) => session.id === id) ??
      sessions.find((session) => session.panel.active) ??
      visible.find((session) => session === this.focused) ??
      visible.find((session) => session.side === 'modified') ??
      visible[0]
    )
  }

  /** The editor showing `uri`, once its webview has loaded. */
  async session(uri: vscode.Uri): Promise<EditorSession> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const session = [...this.sessions].findLast((candidate) => candidate.document.uri.toString() === uri.toString())
      if (session) {
        await session.ready
        return session
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`No editor is open for ${uri.toString()}`)
  }

  private html(webview: vscode.Webview): string {
    const asset = (name: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview', name)).toString()
    const nonce = randomBytes(16).toString('base64')
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} https: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ')
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${asset('codicon.css')}">
  <link rel="stylesheet" href="${asset('katex/katex.min.css')}">
  <link rel="stylesheet" href="${asset('main.css')}">
  <title>Not Shit Markdown</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${asset('main.js')}"></script>
</body>
</html>`
  }
}
