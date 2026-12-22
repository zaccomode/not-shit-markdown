import * as vscode from 'vscode'
import { readText } from './documentEdits.ts'

/**
 * While edits from chat are waiting to be kept or undone, VS Code holds the
 * text from before them in a document with this scheme and the file's path. It
 * takes the person's own edits into that text, and makes it match the file
 * once the edits are kept or undone.
 */
const SCHEME = 'chat-editing-text-model'

/** Whether `candidate` holds the text of `document` from before chat edited it. */
export function isChatOriginal(candidate: vscode.TextDocument, document: vscode.TextDocument): boolean {
  return candidate.uri.scheme === SCHEME && candidate.uri.path === document.uri.path
}

/** The text of a document from before the chat edits waiting for a decision, if there are any. */
export function textBeforeChatEdits(document: vscode.TextDocument): string | undefined {
  const current = readText(document)
  return vscode.workspace.textDocuments
    .filter((candidate) => isChatOriginal(candidate, document))
    .map(readText)
    .findLast((text) => text !== current)
}
