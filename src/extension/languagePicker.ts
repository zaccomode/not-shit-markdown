import * as vscode from 'vscode'
import type { Highlighter } from './highlighter.ts'

interface LanguageItem extends vscode.QuickPickItem {
  /** What to write in the document. */
  language: string | null
}

/** Languages whose VS Code id is not a name that other Markdown tools know. */
const FENCE_NAMES: Record<string, string> = {
  javascriptreact: 'jsx',
  jade: 'pug',
  shellscript: 'sh',
  typescriptreact: 'tsx',
}

/** Asks for a code block's language. Resolves to undefined when nothing was chosen. */
export function pickLanguage(highlighter: Highlighter, current: string): Promise<{ language: string | null } | undefined> {
  const currentId = highlighter.resolve(current)?.id
  const languages: LanguageItem[] = highlighter.languages().map(({ id, name }) => {
    const language = FENCE_NAMES[id] ?? id
    return { label: name, description: `${language}${id === currentId ? ' • current' : ''}`, language }
  })
  const plain: LanguageItem = { label: 'Plain Text', description: current ? 'no language' : 'no language • current', language: null }
  const items = [plain, ...languages]

  const picker = vscode.window.createQuickPick<LanguageItem>()
  picker.title = 'Code Block Language'
  picker.placeholder = 'Choose a language, or type any other name'
  picker.matchOnDescription = true
  picker.items = items
  picker.activeItems = items.filter((_item, index) => (currentId ? highlighter.languages()[index - 1]?.id === currentId : index === 0))
  picker.onDidChangeValue((value) => {
    // Such as `mermaid`: other tools may know a language that VS Code does not.
    const typed = value.trim()
    const custom = /^[^\s`,{}]+$/.test(typed) && !highlighter.resolve(typed) && typed.toLowerCase() !== 'text'
    // VS Code puts items that match nearer their start first, so this one stays below real languages.
    picker.items = custom ? [...items, { label: `Other language: use the name “${typed}”`, language: typed }] : items
  })
  return new Promise((resolve) => {
    picker.onDidAccept(() => {
      const [selected] = picker.selectedItems
      resolve(selected && { language: selected.language })
      picker.hide()
    })
    picker.onDidHide(() => {
      resolve(undefined)
      picker.dispose()
    })
    picker.show()
  })
}
