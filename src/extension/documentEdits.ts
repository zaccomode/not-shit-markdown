import * as vscode from 'vscode'
import { computePatch } from '../shared/textPatch.ts'

/** The document's text with `\n` line endings, which is what the editor and tools work in. */
export function readText(document: vscode.TextDocument): string {
  return document.getText().replace(/\r\n/g, '\n')
}

/**
 * Makes the document's text equal to `text` with the smallest single edit, so
 * undo steps stay small and unrelated selections and decorations survive.
 */
async function writeText(document: vscode.TextDocument, text: string): Promise<boolean> {
  const target = document.eol === vscode.EndOfLine.CRLF ? text.replace(/\n/g, '\r\n') : text
  const patch = computePatch(document.getText(), target)
  if (!patch) {
    return true
  }
  const edit = new vscode.WorkspaceEdit()
  edit.replace(
    document.uri,
    new vscode.Range(document.positionAt(patch.start), document.positionAt(patch.end)),
    patch.text,
  )
  return vscode.workspace.applyEdit(edit)
}

/**
 * Changes the document's text to whatever `compute` returns for its current
 * text. VS Code rejects an edit when the document changed while the edit was
 * on its way, so this retries against the new text. `compute` returns null to
 * give up.
 */
export async function updateText(
  document: vscode.TextDocument,
  compute: (current: string) => string | null,
): Promise<boolean> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const next = compute(readText(document))
    if (next === null) {
      return false
    }
    if (await writeText(document, next)) {
      return true
    }
  }
  return false
}

/** The position of an offset into text with `\n` line endings. */
export function positionIn(text: string, offset: number): vscode.Position {
  const before = text.slice(0, offset)
  return new vscode.Position(before.split('\n').length - 1, before.length - (before.lastIndexOf('\n') + 1))
}
