import * as vscode from 'vscode'
import { EDITOR_COMMANDS, type DebugAction } from '../shared/protocol.ts'
import { openChat, type ChatOpener, type ChatRequest } from './chat.ts'
import { MarkdownEditorProvider, openDiff } from './editorProvider.ts'

/** What tests use to drive the editor. Only returned when running under the test host. */
export interface TestApi {
  debug(uri: vscode.Uri, action: DebugAction): Promise<unknown>
  setChatOpener(opener: ChatOpener): void
}

function targetUri(argument: unknown): vscode.Uri | undefined {
  if (argument instanceof vscode.Uri) {
    return argument
  }
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input
  return input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom ? input.uri : undefined
}

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const provider = new MarkdownEditorProvider(context)
  let chat = openChat

  const register = (name: string, run: (argument: unknown) => unknown) =>
    vscode.commands.registerCommand(`notShitMarkdown.${name}`, run)

  const toChat = async (argument: unknown, request: Omit<ChatRequest, 'uri'> & { selection?: boolean }) => {
    const session = provider.target(argument)
    if (!session) {
      return
    }
    // Chat reads the document, so it must hold what the editor shows.
    await session.flush()
    const { selection, ...rest } = request
    const { uri } = session.document
    try {
      await chat({ uri, ...rest, ...(selection ? { range: await session.selection() } : {}) })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      void vscode.window.showErrorMessage(`Not Shit Markdown could not open Copilot Chat: ${reason}`)
    }
  }

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(MarkdownEditorProvider.viewType, provider, {
      supportsMultipleEditorsPerDocument: true,
      webviewOptions: { retainContextWhenHidden: true, enableFindWidget: true },
    }),
    vscode.workspace.onWillSaveTextDocument((event) => provider.flushBeforeSave(event)),
    ...EDITOR_COMMANDS.map((command) => register(command, (argument) => provider.sendCommand(command, argument))),
    register('open', async (argument) => {
      const uri = targetUri(argument)
      if (uri) {
        await vscode.commands.executeCommand('vscode.openWith', uri, MarkdownEditorProvider.viewType)
      }
    }),
    register('openAsText', async (argument) => {
      if (await provider.target(argument)?.openTextDiff()) {
        return
      }
      const uri = targetUri(argument) ?? provider.target()?.document.uri
      if (uri) {
        await vscode.commands.executeCommand('vscode.openWith', uri, 'default')
      }
    }),
    register('openDiff', async () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input
      if (input instanceof vscode.TabInputTextDiff) {
        await openDiff(input.original, input.modified, MarkdownEditorProvider.viewType)
      }
    }),
    register('addSelectionToChat', (argument) => toChat(argument, { selection: true })),
    register('addFileToChat', (argument) => toChat(argument, {})),
    register('explainSelection', (argument) =>
      toChat(argument, { selection: true, prompt: 'Explain the attached passage.', send: true }),
    ),
    register('editSelection', (argument) => toChat(argument, { selection: true, prompt: 'Edit the attached passage: ' })),
    register('pasteAsText', async (argument) => {
      const text = await vscode.env.clipboard.readText()
      provider.target(argument)?.post({ type: 'insertText', text })
    }),
    register('revealInSource', async (argument) => {
      const session = provider.target(argument)
      if (session) {
        await session.flush()
        const selection = await session.selection()
        await vscode.window.showTextDocument(session.document, { selection, viewColumn: vscode.ViewColumn.Beside })
      }
    }),
  )

  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    return undefined
  }
  return {
    debug: async (uri, action) => (await provider.session(uri)).debug(action),
    setChatOpener: (opener) => {
      chat = opener
    },
  }
}

export function deactivate(): void {}
