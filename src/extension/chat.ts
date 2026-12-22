import * as vscode from 'vscode'

export interface ChatRequest {
  uri: vscode.Uri
  /** The passage to attach. The whole file when left out. */
  range?: vscode.Range
  prompt?: string
  /** Send the prompt, rather than leave it typed in to be finished. */
  send?: boolean
}

export type ChatOpener = (request: ChatRequest) => Promise<void>

/** VS Code converts a Range given to a built-in command only when it is not inside another object, as it is here. */
function internalRange({ start, end }: vscode.Range) {
  return {
    startLineNumber: start.line + 1,
    startColumn: start.character + 1,
    endLineNumber: end.line + 1,
    endColumn: end.character + 1,
  }
}

/** Adds a file or passage to the current chat, as "Add Selection to Chat" does in a text editor. */
export const openChat: ChatOpener = async ({ uri, range, prompt, send }) => {
  await vscode.commands.executeCommand('workbench.action.chat.open', {
    attachFiles: [range ? { uri, range: internalRange(range) } : uri],
    ...(prompt === undefined ? {} : { query: prompt, isPartialQuery: !send }),
  })
}
