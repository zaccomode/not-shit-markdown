# Development

Requires Node 24.

```sh
npm install
npm run build        # bundle the extension and the editor into dist/
npm run typecheck
npm test             # unit tests
npm run test:e2e     # tests inside a real VS Code
npm run test:ui      # drives a real VS Code window: menus, chat, source control
npm run harness      # the editor in a browser with a stand-in extension host
npm run package      # production build and not-shit-markdown-<version>.vsix
```

The last two test commands download VS Code on first run. Set `VSCODE_PATH` to use an installed one, `NSM_TEST` to run only the end-to-end tests whose name contains it, `NSM_ONLY` to run half of the window test (`samples` or `plan`), `NSM_VSIX` to check a packaged extension in the window test, and `NSM_SCREENSHOTS` to a folder to have that test save pictures.

Press `F5` in VS Code to launch an Extension Development Host.

| Path | Contents |
| --- | --- |
| `src/markdown` | Markdown ⇄ editor conversion that preserves untouched source, and the diff |
| `src/shared` | Code used by both sides: message protocol, merging, tasks |
| `src/extension` | Extension host: custom editor, code highlighting, chat edits, diffs, chat |
| `src/webview` | The editor UI |
| `src/test` | Tests that run inside VS Code |

The Markdown core comes from [copilot-live-docs](https://github.com/zaccomode/copilot-live-docs).

## How it fits together

**Keeping in step.** The VS Code text document is the source of truth. The editor sends its full Markdown with the document version it was derived from. If the document has moved on, the extension merges the two by line (the document wins a conflict) and replies with the result.

**Code blocks.** VS Code does not offer its highlighter to extensions, so `highlighter.ts` runs the same engine (`vscode-textmate`) in the extension host, on the grammars and theme files of the installed extensions. The editor sends it code and draws the colours it gets back. `npm run test:ui` checks every character against a real text editor.

**Formulas.** `math.ts` decides what is a formula, and `formulas.ts` draws them with KaTeX. Tiptap's Markdown support only puts bold, links and so on around text, so formulas go through it as specially marked text (`packMath` and `unpackMath`).

**Copilot's edits.** While chat edits wait to be kept or undone, VS Code holds the text from before them in a `chat-editing-text-model` document, which it keeps up to date. `chatEdits.ts` finds it, and the editor highlights the difference. The Keep and Undo buttons are VS Code's own. The scheme is not a documented API, so `npm run test:ui` checks it with real chat edits.

**Diffs.** `diff.ts` compares two editor documents: top-level blocks first, then inside lists and tables, then word by word. Each change can be undone or kept as one replacement of whole blocks.

**Side-by-side diffs.** VS Code's API for custom diff editors is still proposed, and extensions that use proposed APIs cannot be published. Without it, VS Code opens each half as a separate editor, and `pairUp` in `editorProvider.ts` works out which two belong together. It also leaves `activeCustomEditorId` empty, so commands check the `notShitMarkdown.inDiff` context key too. If `customEditorDiffs` is finalised, use that instead.
