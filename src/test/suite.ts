import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import * as vscode from 'vscode'
import type { TestApi } from '../extension/extension.ts'
import type { ChatRequest } from '../extension/chat.ts'
import type { BaselineKind, DebugAction, DebugState } from '../shared/protocol.ts'

const VIEW_TYPE = 'notShitMarkdown.editor'

const PLAN = `---
title: Release plan
---

# Release plan

Ship the **new API** by March. See the [spec](https://example.com/spec).

## Tasks

* [x] Draft the design
* [ ] Review with the team
    * [ ] Follow up on comments
* [ ] Ship it

## Notes

> Keep the old endpoint alive for one release.

<details>
<summary>Background</summary>
</details>
`

let api: TestApi
let folder: vscode.Uri

async function until<T>(read: () => T | PromiseLike<T>, accept: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000
  let value = await read()
  while (!accept(value)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}. Last value: ${JSON.stringify(value)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
    value = await read()
  }
  return value
}

async function editor(uri: vscode.Uri, action: DebugAction): Promise<DebugState> {
  return (await api.debug(uri, action)) as DebugState
}

async function createDocument(name: string, content: string): Promise<{ uri: vscode.Uri; document: vscode.TextDocument }> {
  const uri = vscode.Uri.joinPath(folder, name)
  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content))
  await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE)
  const document = await vscode.workspace.openTextDocument(uri)
  return { uri, document }
}

async function replaceInDocument(document: vscode.TextDocument, search: string, replacement: string): Promise<void> {
  const offset = document.getText().indexOf(search)
  assert.notEqual(offset, -1, `"${search}" is in the document`)
  const edit = new vscode.WorkspaceEdit()
  edit.replace(
    document.uri,
    new vscode.Range(document.positionAt(offset), document.positionAt(offset + search.length)),
    replacement,
  )
  assert.ok(await vscode.workspace.applyEdit(edit))
}

/** Waits until the editor shows exactly what the document holds. */
async function settled(uri: vscode.Uri, document: vscode.TextDocument): Promise<DebugState> {
  return until(
    () => editor(uri, { action: 'state' }),
    (state) => state.markdown === document.getText().replace(/\r\n/g, '\n'),
    'the editor to match the document',
  )
}

/** Waits until the editor shows this many changes from what it is compared with. */
async function compared(uri: vscode.Uri, kind: BaselineKind, changes: number): Promise<DebugState> {
  return until(
    () => editor(uri, { action: 'state' }),
    ({ comparison }) => comparison?.kind === kind && comparison.changes === changes,
    `${changes} changes compared with ${kind}`,
  )
}

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd: folder.fsPath,
  })
}

const tests: [string, () => Promise<void>][] = [
  [
    'opens a document and shows it without changing it',
    async () => {
      const { uri, document } = await createDocument('open.md', PLAN)
      const state = await editor(uri, { action: 'state' })
      assert.equal(state.markdown, PLAN)
      assert.deepEqual(state.tasks, { total: 4, done: 1 })
      assert.equal(document.isDirty, false)
      assert.equal(document.getText(), PLAN)
    },
  ],
  [
    'writes edits to the document as small changes, and undo reverts them',
    async () => {
      const { uri, document } = await createDocument('edit.md', PLAN)
      await editor(uri, { action: 'insertText', before: 'Keep the old', text: 'Please ' })
      await until(() => document.getText(), (text) => text !== PLAN, 'the edit to reach the document')
      assert.equal(document.getText(), PLAN.replace('> Keep', '> Please Keep'))
      assert.equal(document.isDirty, true)

      await editor(uri, { action: 'toggleTask', index: 2 })
      const ticked = await until(() => document.getText(), (text) => text.includes('[x] Follow up'), 'the task to be ticked')
      assert.equal(ticked, PLAN.replace('> Keep', '> Please Keep').replace('    * [ ] Follow up', '    * [x] Follow up'))

      await vscode.commands.executeCommand('undo')
      await vscode.commands.executeCommand('undo')
      await until(() => document.getText(), (text) => text === PLAN, 'undo to restore the document')
      const state = await settled(uri, document)
      assert.deepEqual(state.tasks, { total: 4, done: 1 })
    },
  ],
  [
    'shows edits made to the document from outside the editor',
    async () => {
      const { uri, document } = await createDocument('external.md', PLAN)
      await editor(uri, { action: 'state' })
      await replaceInDocument(document, '* [ ] Ship it', '* [x] Ship it\n* [ ] Announce it')
      const state = await settled(uri, document)
      assert.deepEqual(state.tasks, { total: 5, done: 2 })
    },
  ],
  [
    'merges an edit in the editor with a simultaneous edit to the document',
    async () => {
      const { uri, document } = await createDocument('merge.md', PLAN)
      await editor(uri, { action: 'state' })
      await Promise.all([
        editor(uri, { action: 'insertText', before: 'Keep the old', text: 'Always ' }),
        replaceInDocument(document, '# Release plan', '# Release plan 2').then(() =>
          replaceInDocument(document, 'Ship it', 'Ship it now'),
        ),
      ])
      await until(
        () => document.getText(),
        (text) => text.includes('Always Keep') && text.includes('plan 2') && text.includes('Ship it now'),
        'both edits to be in the document',
      )
      await settled(uri, document)
      assert.equal(
        document.getText(),
        PLAN.replace('# Release plan', '# Release plan 2').replace('Ship it', 'Ship it now').replace('> Keep', '> Always Keep'),
      )
    },
  ],
  [
    'keeps Windows line endings',
    async () => {
      const source = PLAN.replace(/\n/g, '\r\n')
      const { uri, document } = await createDocument('crlf.md', source)
      assert.equal((await editor(uri, { action: 'state' })).markdown, PLAN)
      await editor(uri, { action: 'toggleTask', index: 1 })
      await until(() => document.getText(), (text) => text !== source, 'the task to be ticked')
      assert.equal(document.getText(), source.replace('* [ ] Review', '* [x] Review'))
    },
  ],
  [
    'shows both halves of a Git diff, with the committed one read-only',
    async () => {
      const { uri } = await createDocument('tracked.md', PLAN)
      git('add', 'tracked.md')
      git('commit', '-m', 'Add a plan')
      await vscode.commands.executeCommand('git.openRepository', folder.fsPath)
      await writeFile(uri.fsPath, PLAN.replace('by March', 'by August').replace('* [ ] Ship it\n', ''))
      const original = uri.with({ scheme: 'git', query: JSON.stringify({ path: uri.fsPath, ref: 'HEAD' }) })
      await vscode.commands.executeCommand('vscode.diff', original, uri, 'tracked.md (Working Tree)')
      const right = await compared(uri, 'diff', 2)
      const left = await compared(original, 'diff', 2)
      assert.deepEqual([left.side, left.editable], ['original', false])
      assert.deepEqual([right.side, right.editable], ['modified', true])
      assert.deepEqual(left.comparison?.added, ['March', 'Ship it'], 'what only the old version has')
      assert.deepEqual(right.comparison?.added, ['August'])

      // The way back to the text diff, and from there to a rich one.
      await vscode.commands.executeCommand('notShitMarkdown.openAsText')
      const input = await until(
        () => vscode.window.tabGroups.activeTabGroup.activeTab?.input,
        (value) => value instanceof vscode.TabInputTextDiff,
        'the text diff to open',
      )
      assert.ok(input instanceof vscode.TabInputTextDiff)
      assert.equal(input.original.toString(), original.toString())
      await vscode.commands.executeCommand('notShitMarkdown.openDiff')
      const again = await until(
        () => editor(uri, { action: 'state' }),
        ({ side }) => side === 'modified',
        'the rich diff to open again',
      )
      assert.equal(again.comparison?.changes, 2)
    },
  ],
  [
    'sends the selected passage to chat as a range of the source',
    async () => {
      const { uri, document } = await createDocument('chat.md', PLAN)
      const requests: ChatRequest[] = []
      api.setChatOpener(async (request) => {
        requests.push(request)
      })
      const attached = async (command: string, text?: string) => {
        if (text !== undefined) {
          await editor(uri, { action: 'select', text })
        }
        await vscode.commands.executeCommand(`notShitMarkdown.${command}`)
        const request = requests.pop()
        assert.equal(request?.uri.toString(), uri.toString())
        return { ...request, text: request?.range && document.getText(request.range) }
      }
      assert.equal((await attached('addSelectionToChat', 'new API')).text, 'new API**')
      assert.equal((await attached('addSelectionToChat', 'Draft the design\nReview with')).text, '* [x] Draft the design\n* [ ] Review with')
      assert.equal((await attached('addSelectionToChat', 'Tasks')).text, '## Tasks')
      const explain = await attached('explainSelection', 'one release')
      assert.deepEqual([explain.text, explain.send], ['one release', true])
      assert.equal((await attached('editSelection')).send, undefined)
      assert.equal((await attached('addFileToChat')).range, undefined)
    },
  ],
  [
    'colours code and shows formulas without changing the document',
    async () => {
      const source = '# Code\n\n```ts\nconst a: number = 1 // one\n```\n\n```nonsense\nx\n```\n\nSo $x^2$ costs $5.\n\n$$\ny\n$$\n'
      const { uri, document } = await createDocument('code.md', source)
      const state = await until(
        () => editor(uri, { action: 'state' }),
        ({ code }) => (code[0]?.colors ?? 0) > 2,
        'the code to be coloured',
      )
      assert.deepEqual(state.code.map(({ language }) => language), ['TypeScript', 'nonsense'])
      assert.equal(state.code[1]?.colors, 0)
      assert.equal(state.markdown, source)
      assert.equal(document.isDirty, false)

      const settings = vscode.workspace.getConfiguration('editor')
      await settings.update('tokenColorCustomizations', { textMateRules: [{ scope: ['source'], settings: { fontStyle: 'underline' } }] }, vscode.ConfigurationTarget.Global)
      await until(() => editor(uri, { action: 'state' }), ({ code }) => code[0]?.colors !== state.code[0]?.colors, 'new colours')
      await settings.update('tokenColorCustomizations', undefined, vscode.ConfigurationTarget.Global)

      await editor(uri, { action: 'select', text: 'costs' })
      await vscode.commands.executeCommand('notShitMarkdown.formula')
      await until(() => document.getText(), (text) => text === source.replace('costs', () => '$costs$'), 'the selection to be a formula')
    },
  ],
  [
    'formats, copies and pastes through its commands',
    async () => {
      const { uri, document } = await createDocument('commands.md', PLAN)
      await editor(uri, { action: 'select', text: 'by March' })
      await vscode.commands.executeCommand('notShitMarkdown.italic')
      await until(() => document.getText(), (text) => text.includes('*by March*'), 'italics')
      await vscode.commands.executeCommand('notShitMarkdown.heading2')
      await until(() => document.getText(), (text) => text.includes('## Ship the'), 'a heading')

      const clipboard = await vscode.env.clipboard.readText()
      await editor(uri, { action: 'select', text: 'new API' })
      await vscode.commands.executeCommand('notShitMarkdown.copyAsMarkdown')
      await until(() => vscode.env.clipboard.readText(), (text) => text === '## **new API**', 'the Markdown to be copied')
      await vscode.env.clipboard.writeText('*literal*')
      await vscode.commands.executeCommand('notShitMarkdown.pasteAsText')
      await until(() => editor(uri, { action: 'state' }), (state) => state.markdown.includes('literal'), 'the paste')
      await vscode.env.clipboard.writeText(clipboard)

      await editor(uri, { action: 'select', text: 'Notes' })
      await vscode.commands.executeCommand('notShitMarkdown.revealInSource')
      const source = await until(() => vscode.window.activeTextEditor, (active) => active !== undefined, 'the source to open')
      assert.equal(source?.document.getText(source.selection), '## Notes')
    },
  ],
]

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<TestApi>('zaccomode.not-shit-markdown')
  assert.ok(extension, 'the extension is installed')
  api = (await extension.activate()) as TestApi
  const workspace = vscode.workspace.workspaceFolders?.[0]
  assert.ok(workspace, 'a workspace folder is open')
  folder = workspace.uri
  git('init', '-q')

  const only = process.env.NSM_TEST
  const failures: string[] = []
  for (const [name, test] of tests) {
    if (only && !name.includes(only)) {
      continue
    }
    try {
      await test()
      console.log(`  ✓ ${name}`)
    } catch (error) {
      failures.push(name)
      console.error(`  ✗ ${name}\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      // Commands such as undo go to whatever has the focus, so a failure is easier to explain with this.
      console.error(`  window: ${JSON.stringify(vscode.window.state)}, tab: ${vscode.window.tabGroups.activeTabGroup.activeTab?.label}`)
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors')
  }
  if (failures.length > 0) {
    throw new Error(`${failures.length} of ${tests.length} tests failed: ${failures.join('; ')}`)
  }
  console.log(`  ${tests.length} tests passed`)
}
