# Not Shit Markdown

A replacement for VS Code's built-in Markdown editor that doesn't suck.

- **Full-featured WYSIWYG.** Headings, lists, tables, code, links, images and task lists, with a toolbar and the usual Markdown shortcuts.
- **Code as VS Code shows it.** Code blocks use your colour theme and the languages you have installed.
- **LaTeX.** Formulas are drawn in the document and edited in place.
- **See what changed.** When Copilot edits the file, its changes are highlighted in place until you keep or undo them.
- **Read diffs as documents.** A Markdown file clicked in Source Control opens as a rich side-by-side diff.

Requires VS Code 1.120 or later.

## Editing

Markdown files open in this editor. **Open as Markdown Source** in the Command Palette switches to the text editor, and the **Open in Not Shit Markdown** button in its title bar switches back. To make the text editor the default again:

```json
"workbench.editorAssociations": { "*.md": "default" }
```

## Code blocks

Code is coloured with VS Code's own grammars and your colour theme, including your `editor.tokenColorCustomizations`. A language added by an extension works too. Colours that a language's extension adds as it analyses your code, and coloured bracket pairs, are not shown.

The language is named in the bottom left corner of the block. Click it to choose another, or type a name of your own, such as `mermaid`.

## Formulas

`$…$` is a formula in a line of text, and `$$…$$` one of its own. Click a formula to edit its LaTeX, and see it redrawn as you type. To add one, type it, use the toolbar, or select some text and choose **Turn Into > Formula**. Typing `$$` and `Enter` on an empty line starts a large one.

Dollar signs in prices and shell variables stay as they are: a formula has to touch both of its dollar signs, and cannot start or end in the middle of a word. Macros in the `markdown.math.macros` setting work here as they do in VS Code's preview.

## Diffs

Markdown diffs opened in VS Code, such as from Source Control, are shown side by side in your theme's diff colours, and you can carry on editing the current version. **Open as Markdown Source** in the Command Palette opens the same diff as source. To always get the text diff:

```json
"workbench.diffEditorAssociations": { "*.md": "default" }
```

`Alt+F5` and `Shift+Alt+F5` go to the next and previous change.

## Right-click

| On                 | Actions                                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| A selection        | Add Selection to Chat, Explain with Copilot, Edit with Copilot…, Format, Copy as Markdown                             |
| A change in a diff | Undo This Change                                                                                                      |
| A link             | Open Link, Copy Link Address, Remove Link                                                                             |
| A table            | Insert and delete rows and columns                                                                                    |
| Anywhere           | Add File to Chat (with nothing selected), Turn Into, Paste as Plain Text, Reveal in Markdown Source, Cut, Copy, Paste |

**Add Selection to Chat** attaches the matching lines of the Markdown file to the current chat. **Edit with Copilot…** also stasdasdasdarts a message for you to finish. **Explain with Copilot** sends its question straight away. These need VS Code's chat to be turned on.

## Installing

Install it from the VS Code Marketplace, or download the `.vsix` from a [GitHub release](https://github.com/zaccomode/not-shit-markdown/releases) and use **Extensions → … → Install from VSIX…**.

[How to build and test it](https://github.com/zaccomode/not-shit-markdown/blob/main/docs/development.md) · [Report a problem](https://github.com/zaccomode/not-shit-markdown/issues)
