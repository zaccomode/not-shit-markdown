const vscode = require('vscode')

const EDITS = [
  ['by March', 'by late April'],
  ['- [ ] Ship it', '- [ ] Ship it\n- [ ] Announce it'],
]

exports.activate = (context) => {
  context.subscriptions.push(
    // VS Code only answers when this vendor has a model. Copilot itself is turned off in the test.
    vscode.lm.registerLanguageModelChatProvider('copilot', {
      provideLanguageModelChatInformation: () => [
        {
          id: 'fixture', name: 'Fixture', family: 'fixture', version: '1', maxInputTokens: 10000, maxOutputTokens: 1000,
          isDefault: true, isUserSelectable: true, capabilities: { toolCalling: true },
        },
      ],
      provideLanguageModelChatResponse: async () => {},
      provideTokenCount: async () => 1,
    }),
    vscode.chat.createChatParticipant('nsm-test.agent', async (_request, _context, stream) => {
      const [uri] = await vscode.workspace.findFiles('plan.md')
      const document = await vscode.workspace.openTextDocument(uri)
      const text = document.getText()
      const edits = EDITS.map(([before, after]) => {
        const start = text.indexOf(before)
        return new vscode.TextEdit(new vscode.Range(document.positionAt(start), document.positionAt(start + before.length)), after)
      })
      stream.markdown('Editing the plan.')
      stream.textEdit(uri, edits)
      stream.textEdit(uri, true)
      return {}
    }),
  )
}
