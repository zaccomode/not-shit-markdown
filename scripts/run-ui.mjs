// Drives a real VS Code window to check what the in-process tests cannot reach:
// the right-click menu, keyboard shortcuts, images, saving, source control and chat. Run with `npm run test:ui`.
// Set NSM_ONLY to `samples` (code blocks and formulas) or `plan` (the rest) to run half of it.
// Set NSM_VSIX to a packaged .vsix to check the installed extension instead of the working tree.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath } from '@vscode/test-electron'
import { chromium } from 'playwright-core'

const root = resolve(import.meta.dirname, '..')
const port = 9339
const plan = `# Release plan

Ship the new API by March.

![Logo](assets/logo.png)

See the [spec](https://example.com/spec).

- [ ] Review with the team
- [ ] Ship it

## Notes

${Array.from({ length: 40 }, (_, index) => `Note ${index + 1} is a line of filler that makes the document scroll.`).join('\n\n')}
`

const code = `// Works out when to ship.
export async function release(date: Date, name = 'plan'): Promise<number> {
  const parts = [\`\${name}-v1\`, /^v\\d+$/i, null]
  return parts.length * 2.5 + (await wait(date))
}`
const samples = `# Samples

~~~python title="hello"
print("hi")
~~~

\`\`\`ts
${code}
\`\`\`

Euler wrote $e^{i\\pi} + 1 = 0$, which costs $5 or $10.

$$
\\int_0^1 x^2 \\, dx = \\frac{1}{3}
$$

The end.
`

const executable = process.env.VSCODE_PATH ?? (await downloadAndUnzipVSCode())
const scratch = await mkdtemp(join(tmpdir(), 'nsm-ui-'))
const workspace = join(scratch, 'workspace')
const userData = join(scratch, 'user-data')
const file = join(workspace, 'plan.md')
await mkdir(join(userData, 'User'), { recursive: true })
await mkdir(workspace, { recursive: true })
await writeFile(file, plan)
await writeFile(join(workspace, 'samples.md'), samples)
await writeFile(join(workspace, 'code.ts'), code)
await mkdir(join(workspace, 'assets'))
await writeFile(
  join(workspace, 'assets', 'logo.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
)
await writeFile(
  join(userData, 'User', 'settings.json'),
  JSON.stringify({
    // Draw menus in the page so they can be inspected.
    'window.menuStyle': 'custom',
    'workbench.startupEditor': 'none',
    // Colours that VS Code adds on top of its highlighter's.
    'editor.semanticHighlighting.enabled': false,
    'editor.bracketPairColorization.enabled': false,
    'security.workspace.trust.enabled': false,
    // The chat that extensions can add agents to, for scripts/chat-fixture.
    'chat.defaultToCopilotHarness': false,
    'chat.editor.preferCopilotHarness': false,
  }),
)

const git = (...args) =>
  spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: workspace })
git('init', '-q')
git('add', '.')
git('commit', '-qm', 'Add a plan')

const extensions = join(scratch, 'extensions')
const vsix = process.env.NSM_VSIX
if (vsix) {
  const [cli] = resolveCliArgsFromVSCodeExecutablePath(executable)
  const install = spawnSync(
    cli,
    [`--extensions-dir=${extensions}`, `--user-data-dir=${userData}`, '--install-extension', resolve(vsix)],
    { encoding: 'utf8' },
  )
  assert.equal(install.status, 0, `installing ${vsix} failed:\n${install.stdout}${install.stderr}`)
}

const app = spawn(
  executable,
  [
    workspace,
    ...(vsix ? [] : [`--extensionDevelopmentPath=${root}`, '--disable-extensions']),
    `--extensionDevelopmentPath=${join(root, 'scripts', 'chat-fixture')}`,
    '--enable-proposed-api=nsm-test.chat-fixture',
    // So that nothing here can start signing in to GitHub.
    '--disable-extension=vscode.github-authentication',
    '--disable-extension=GitHub.copilot-chat',
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    `--remote-debugging-port=${port}`,
    '--skip-welcome',
    '--skip-release-notes',
  ],
  { stdio: 'ignore' },
)

async function retry(what, action, timeout = 30_000) {
  const deadline = Date.now() + timeout
  let failure
  for (;;) {
    try {
      const value = await action()
      if (value) {
        return value
      }
    } catch (error) {
      // Not ready yet.
      failure = error
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`, { cause: failure })
    }
    await new Promise((done) => setTimeout(done, 250))
  }
}

let browser
let window
try {
  browser = await retry('VS Code to start', () => chromium.connectOverCDP(`http://127.0.0.1:${port}`))
  const page = await retry('the workbench window', () =>
    browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().includes('workbench')),
  )
  window = page
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const shot = async (name) => {
    if (process.env.NSM_SCREENSHOTS) {
      await mkdir(process.env.NSM_SCREENSHOTS, { recursive: true })
      await page.waitForTimeout(400)
      await page.screenshot({ path: join(process.env.NSM_SCREENSHOTS, `${name}.png`) })
    }
  }
  // Not given on the command line: a new profile opens that file before it has read which editors are installed.
  const openFile = async (name) => {
    await page.locator('.explorer-folders-view .monaco-list-row', { hasText: name }).click({ timeout: 20_000 })
  }
  const editorWith = (heading) =>
    retry('the editor', async () => {
      for (const candidate of page.frames()) {
        if ((await candidate.locator('.nsm-prose h1', { hasText: heading }).count()) > 0) {
          return candidate
        }
      }
      return null
    })
  if (process.env.NSM_ONLY !== 'plan') {
    await checkSamples({ page, mod, shot, openFile, editorWith })
  }
  if (process.env.NSM_ONLY !== 'samples') {
    await checkPlan({ page, mod, shot, openFile, editorWith })
  }
} finally {
  if (process.env.NSM_SCREENSHOTS) {
    await window?.screenshot({ path: join(process.env.NSM_SCREENSHOTS, 'last.png') }).catch(() => {})
  }
  await browser?.close().catch(() => {})
  // VS Code keeps writing to its data folder until it has exited.
  if (app.exitCode === null) {
    const exited = new Promise((done) => app.once('exit', done))
    app.kill()
    const forced = setTimeout(() => app.kill('SIGKILL'), 10_000)
    await exited
    clearTimeout(forced)
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
}

/** Code blocks and formulas. */
async function checkSamples({ page, mod, shot, openFile, editorWith }) {
  // How VS Code itself colours the code.
  await openFile('code.ts')
  const lines = page.locator('.monaco-editor .view-line')
  const byCharacter = (spans) =>
    spans.flatMap(({ text, color }) => [...text.replaceAll('\u00a0', ' ')].filter((character) => character !== ' ').map((character) => `${character} ${color}`))
  const expected = await retry('VS Code to colour the code', async () => {
    const found = await lines.evaluateAll((elements) =>
      elements
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        .flatMap((line) => [...line.querySelectorAll('span > span')].map((span) => ({ text: span.textContent, color: getComputedStyle(span).color }))),
    )
    return new Set(found.map(({ color }) => color)).size > 4 ? byCharacter(found) : null
  })

  await openFile('samples.md')
  const frame = await editorWith('Samples')
  const [python, typescript] = [frame.locator('.nsm-code').first(), frame.locator('.nsm-code').nth(1)]
  const colors = () =>
    typescript.locator('code').evaluate((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      const found = []
      while (walker.nextNode()) {
        found.push({ text: walker.currentNode.textContent.replaceAll('\n', ''), color: getComputedStyle(walker.currentNode.parentElement).color })
      }
      return found
    })
  await retry('the code to be coloured', async () => new Set((await colors()).map(({ color }) => color)).size > 4)
  assert.deepEqual(byCharacter(await colors()), expected, 'every character has the colour it has in a text editor')
  console.log('  ✓ code is coloured exactly as in a text editor')

  const names = () => frame.locator('.nsm-language').allTextContents()
  assert.deepEqual(await names(), ['Python', 'TypeScript'])
  const at = async (locator) => locator.evaluate((element) => element.getBoundingClientRect().toJSON())
  const [block, label] = [await at(typescript), await at(typescript.locator('.nsm-language'))]
  assert.ok(label.left - block.left < 20 && block.bottom - label.bottom < 12, 'the language is in the bottom left corner')
  await shot('samples')
  const picker = page.locator('.quick-input-widget').filter({ visible: true })
  const pick = async (which, text) => {
    await which.locator('.nsm-language').click()
    await picker.waitFor({ timeout: 5000 })
    await page.keyboard.type(text)
    await page.waitForTimeout(400)
    await shot(`picker-${text}`)
    await page.keyboard.press('Enter')
  }
  const source = join(workspace, 'samples.md')
  const saved = async (what) => {
    await page.keyboard.press(`${mod}+s`)
    return retry(what, async () => {
      const content = await readFile(source, 'utf8')
      return content === previous ? null : (previous = content)
    })
  }
  let previous = samples
  await pick(typescript, 'javascript')
  await retry('the language to change', async () => (await names())[1] === 'JavaScript')
  assert.equal(await saved('the new language'), samples.replace('```ts\n', '```javascript\n'))
  await pick(typescript, 'mermaid')
  await retry('a name of our own', async () => /mermaid/i.test((await names())[1]))
  await pick(typescript, 'plain text')
  await retry('no language', async () => (await names())[1] === 'Plain Text')
  assert.equal(await typescript.locator('code [style]').count(), 0, 'plain text has no colours')
  await pick(python, 'rust')
  await retry('the language to change', async () => (await names())[0] === 'Rust')
  assert.match(await saved('the other languages'), /rust title="hello"\nprint\("hi"\)\n[\s\S]*\n```\n\/\/ Works out/)
  console.log('  ✓ clicking the language of a code block changes it')

  // Formulas.
  const math = frame.locator('.nsm-math')
  assert.equal(await math.count(), 2, 'prices are not formulas')
  assert.equal(await frame.locator('.nsm-math .katex').count(), 2)
  const fonts = await frame.evaluate(async () => {
    await document.fonts.ready
    return [...document.fonts].filter((font) => font.family.startsWith('KaTeX') && font.status === 'loaded').length
  })
  assert.ok(fonts > 0, 'the fonts for formulas load')
  const input = frame.locator('.nsm-formula-input')
  await math.first().click()
  await input.waitFor({ timeout: 5000 })
  assert.equal(await input.inputValue(), 'e^{i\\pi} + 1 = 0')
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.type('\\frac{a}{')
  await retry('the problem to be described', () => frame.locator('.nsm-formula-problem').isVisible(), 5000)
  await shot('formula-problem')
  await page.keyboard.type('b}')
  await retry('the formula to be drawn', async () => (await math.first().locator('.mfrac').count()) === 1, 5000)
  await shot('formula')
  await page.keyboard.press(`${mod}+z`)
  assert.ok(await input.isVisible(), 'undo is for what was typed')
  await page.keyboard.press(`${mod}+a`)
  await page.keyboard.type('\\frac{a}{b}')
  await page.keyboard.press('Enter')
  await input.waitFor({ state: 'hidden', timeout: 5000 })
  let expectedSource = previous.replace('$e^{i\\pi} + 1 = 0$', () => '$\\frac{a}{b}$')
  assert.equal(await saved('the formula'), expectedSource)

  await math.nth(1).click()
  await page.keyboard.press('End')
  await page.keyboard.type('nonsense')
  await page.keyboard.press('Escape')
  await input.waitFor({ state: 'hidden', timeout: 5000 })
  assert.equal(await math.nth(1).locator('.mfrac').count(), 1, 'Escape puts the formula back')

  // Written in the text, and one of its own.
  await frame.locator('.nsm-prose > p', { hasText: 'The end.' }).click()
  await page.keyboard.press('End')
  await page.keyboard.type(' It cost $5-$10 and $x_1$ more.')
  await retry('the typed formula', async () => (await math.count()) === 3, 5000)
  await page.keyboard.press('Enter')
  await page.keyboard.type('$$')
  await page.keyboard.press('Enter')
  await input.waitFor({ timeout: 5000 })
  await page.keyboard.type('y = x^2')
  // Saving part way through keeps what is there so far.
  expectedSource = expectedSource.replace('The end.\n', () => 'The end. It cost $5-$10 and $x_1$ more.\n\n$$\ny = x^2\n$$\n')
  assert.equal(await saved('the new formulas'), expectedSource)
  assert.ok(await input.isVisible(), 'saving leaves the formula open')
  await page.keyboard.press(`${mod}+Enter`)
  await input.waitFor({ state: 'hidden', timeout: 5000 })
  assert.equal(await math.count(), 4)
  await shot('formulas')
  console.log('  ✓ formulas are drawn, edited in place, and written as they are typed')
}

async function checkPlan({ page, mod, shot, openFile, editorWith }) {
  await openFile('plan.md')
  const frame = await editorWith('Release plan')
  const menu = page.locator('.context-view .monaco-menu .action-label').filter({ visible: true })
  const menuItems = async () => {
    await menu.first().waitFor({ timeout: 5000 })
    return menu.allTextContents()
  }
  const paragraph = frame.locator('.nsm-prose > p', { hasText: 'Ship the new API' })
  const choose = async (label) => {
    // The menu ignores a click that follows its opening too closely, as a person's never would.
    await page.waitForTimeout(500)
    await menu.filter({ hasText: label }).first().click()
  }
  console.log('  ✓ a Markdown file opens in the editor by default')

  const image = frame.locator('.nsm-prose img[data-src]')
  await retry('the image to load', () => image.evaluate((element) => element.complete && element.naturalWidth === 1))
  assert.equal(await image.getAttribute('data-src'), 'assets/logo.png')
  console.log('  ✓ an image with a relative path is shown')

  // Find in the document.
  await paragraph.click()
  await page.keyboard.press(`${mod}+f`)
  const findBox = page.locator('.simple-find-part.visible')
  await findBox.waitFor({ timeout: 5000 }).catch(() => {})
  assert.equal(await findBox.count(), 1, `${mod}+F opens the find box`)
  await page.keyboard.type('Note 33 is')
  await page.keyboard.press('Enter')
  const found = frame.locator('.nsm-prose > p', { hasText: 'Note 33 is' })
  await retry('the match to be scrolled into view', () =>
    found.evaluate((element) => {
      const box = element.getBoundingClientRect()
      return box.top >= 0 && box.bottom <= window.innerHeight
    }),
  )
  // Closing the find box hands the match back to the editor as its selection.
  await page.keyboard.press('Escape')
  await findBox.waitFor({ state: 'detached', timeout: 5000 })
  assert.deepEqual(
    await frame.evaluate(() => ({ selection: String(window.getSelection()), inEditor: document.activeElement?.classList.contains('nsm-prose') })),
    { selection: 'Note 33 is', inEditor: true },
  )
  console.log(`  ✓ ${mod}+F finds text, scrolls to it, and leaves it selected when closed`)
  await page.keyboard.press(`${mod}+Home`)

  // VS Code's own shortcut for this key hides the side bar.
  const sideBar = page.locator('.part.sidebar')
  const bold = paragraph.locator('strong')
  for (const expected of [1, 0]) {
    await paragraph.click({ clickCount: 3 })
    await page.keyboard.press(`${mod}+b`)
    await retry('the text to change', async () => (await bold.count()) === expected, 5000)
    await page.waitForTimeout(500)
    assert.ok(await sideBar.isVisible(), `${mod}+B in the document leaves the side bar open`)
  }
  await page.locator('.explorer-folders-view .monaco-list-row', { hasText: 'plan.md' }).click()
  for (const visible of [false, true]) {
    await page.keyboard.press(`${mod}+b`)
    await retry('the side bar to change', async () => (await sideBar.isVisible()) === visible, 5000)
  }
  console.log(`  ✓ ${mod}+B makes text bold in the document, and still toggles the side bar outside it`)

  // What the right-click menu offers depends on where it is opened.
  await paragraph.click()
  await paragraph.click({ button: 'right' })
  const plain = await menuItems()
  for (const item of ['Cut', 'Copy', 'Paste', 'Turn Into', 'Paste as Plain Text', 'Reveal in Markdown Source']) {
    assert.ok(plain.includes(item), `"${item}" is in the menu: ${plain.join(', ')}`)
  }
  for (const item of ['Add Selection to Chat', 'Open Link', 'Table', 'Undo This Change']) {
    assert.ok(!plain.includes(item), `"${item}" is not in the menu: ${plain.join(', ')}`)
  }
  await page.keyboard.press('Escape')
  await frame.locator('.nsm-prose a').click({ button: 'right' })
  const onLink = await menuItems()
  assert.ok(['Open Link', 'Copy Link Address', 'Remove Link'].every((item) => onLink.includes(item)), onLink.join(', '))
  await page.keyboard.press('Escape')
  console.log('  ✓ the right-click menu fits what was clicked')

  await paragraph.click({ clickCount: 3 })
  await paragraph.click({ button: 'right' })
  const selected = await menuItems()
  for (const item of ['Add Selection to Chat', 'Explain with Copilot', 'Edit with Copilot…', 'Format', 'Copy as Markdown']) {
    assert.ok(selected.includes(item), `"${item}" is in the menu: ${selected.join(', ')}`)
  }
  await shot('menu')
  await choose('Add Selection to Chat')
  const attachment = page.locator('.interactive-input-part .chat-attached-context-attachment', { hasText: 'plan.md' })
  await attachment.first().waitFor({ timeout: 20_000 })
  const attached = (await attachment.first().getAttribute('aria-label')) ?? ''
  assert.match(attached, /plan\.md.*\b3\b/, `the attachment has the line: ${attached}`)
  // `interactive-request` is the class VS Code puts on a message once it has been sent.
  assert.equal(await page.locator('.interactive-request').count(), 0, 'nothing has been sent')
  await shot('chat')
  console.log(`  ✓ Add Selection to Chat attaches the passage to the chat, unsent (${attached})`)

  // Typing, keyboard undo, and save.
  const heading = frame.locator('.nsm-prose h1')
  await heading.click()
  await page.keyboard.press('End')
  await page.keyboard.type(' 2027')
  await retry('the typed text', async () => (await heading.textContent()) === 'Release plan 2027')
  await page.waitForTimeout(500)
  for (let presses = 0; presses < 5 && (await heading.textContent()) !== 'Release plan'; presses += 1) {
    await page.keyboard.press(`${mod}+z`)
    await page.waitForTimeout(400)
  }
  assert.equal(await heading.textContent(), 'Release plan')
  console.log('  ✓ keyboard undo reverts typing through the document')
  await frame.getByRole('checkbox').first().click()
  await page.keyboard.press(`${mod}+s`)
  const saved = await retry('the file to be saved', async () => {
    const content = await readFile(file, 'utf8')
    return content === plan ? null : content
  })
  assert.equal(saved, plan.replace('- [ ] Review', '- [x] Review'))
  console.log('  ✓ ticking a task and saving changes one character on disk')

  // Edits from chat, made by scripts/chat-fixture. Keeping and undoing them is up to VS Code.
  const edited = saved.replace('by March', 'by late April').replace('- [ ] Ship it', '- [ ] Ship it\n- [ ] Announce it')
  const added = frame.locator('.nsm-prose .nsm-added')
  // Without the label a checkbox has for screen readers, which is on a line of its own.
  const addedTexts = async () => (await added.allInnerTexts()).map((text) => text.trim().split('\n').at(-1))
  const removed = frame.locator('.nsm-prose .nsm-removed')
  const onDisk = (expected, what) => retry(what, async () => (await readFile(file, 'utf8')) === expected)
  const ask = async () => {
    // An agent can only be named at the start of a message, so without the attachment from before.
    await page.locator('.part.auxiliarybar').getByRole('button', { name: /^New Chat/ }).first().click()
    await page.waitForTimeout(500)
    await page.locator('.interactive-input-part .monaco-editor').first().click()
    await page.keyboard.type('@fixture Edit the plan')
    await page.keyboard.press('Enter')
    await retry('the edits to be highlighted', async () => (await added.count()) === 2, 12_000)
  }
  const overlay = page.locator('.chat-editing-editor-overlay').filter({ visible: true })
  // The notice that extensions are off covers the buttons.
  await page.keyboard.press('Escape')
  await page.locator('.notifications-toasts .codicon-notifications-clear').first().click({ timeout: 3000 }).catch(() => {})
  await ask()
  assert.deepEqual(await addedTexts(), ['late April', 'Announce it'])
  assert.deepEqual(await removed.allTextContents(), ['March'])
  await overlay.waitFor({ timeout: 10_000 })
  await shot('chat-edit')
  await overlay.getByRole('button', { name: /^Undo/ }).first().click()
  await retry('the highlighting to go after Undo', async () => (await added.count()) + (await removed.count()) === 0)
  await onDisk(saved, 'the edits to be undone')

  await ask()
  // Typing while the edits wait is not highlighted.
  await heading.click()
  await page.keyboard.press('End')
  await page.keyboard.type(' 2027')
  await page.waitForTimeout(1000)
  assert.deepEqual(await addedTexts(), ['late April', 'Announce it'])
  await overlay.getByRole('button', { name: /^Keep/ }).first().click()
  await retry('the highlighting to go after Keep', async () => (await added.count()) + (await removed.count()) === 0)
  // Keep saves the file by itself.
  await onDisk(edited.replace('# Release plan', '# Release plan 2027'), 'the edits to be kept')
  console.log("  ✓ chat edits are highlighted until VS Code's own Undo or Keep is used")

  await page.waitForTimeout(1000)

  // Any other program changing the file is not chat's edit.
  await writeFile(file, edited.replace('by late April', 'by March').replace('## Notes\n\n', '').replace('Note 2 is a line', 'Note 2 is one line'))
  await retry('the file to be read again', async () => (await paragraph.textContent()) === 'Ship the new API by March.')
  await page.waitForTimeout(500)
  assert.equal((await added.count()) + (await removed.count()), 0)
  console.log('  ✓ changes made on disk just appear')

  // Clicking a file in Source Control.
  await page.keyboard.press('Control+Shift+g')
  await page.locator('.scm-view .monaco-list-row', { hasText: 'plan.md' }).first().click({ timeout: 20_000 })
  const halves = await retry('both halves of the diff', async () => {
    const found = []
    for (const candidate of page.frames()) {
      if ((await candidate.locator('.nsm-side .nsm-prose').count()) > 0 && (await candidate.locator('.nsm-side .nsm-prose').isVisible())) {
        found.push(candidate)
      }
    }
    return found.length === 2 ? found : null
  })
  await page.waitForTimeout(500)
  const places = await Promise.all(
    halves.map(async (half) => ({
      half,
      left: (await (await half.frameElement()).boundingBox())?.x ?? 0,
      old: (await half.locator('.nsm-prose h2', { hasText: 'Notes' }).count()) === 1,
    })),
  )
  places.sort((a, b) => a.left - b.left)
  assert.deepEqual(places.map(({ old }) => old), [true, false], 'the committed version is on the left')
  await shot('diff')
  const [left, right] = places.map(({ half }) => half)
  await retry('the image in the committed version', () =>
    left.locator('.nsm-prose img[data-src]').evaluate((element) => element.complete && element.naturalWidth === 1),
  )
  const headingTop = (half) => half.locator('.nsm-prose h1').evaluate((element) => element.getBoundingClientRect().top)
  await retry('the halves to be level', async () => Math.abs((await headingTop(left)) - (await headingTop(right))) < 2, 5000)
  const note = (half) => half.locator('.nsm-prose > p', { hasText: 'Note 30 is' }).evaluate((element) => element.getBoundingClientRect().top)
  await right.locator('.nsm-scroll').evaluate((element) => {
    const target = [...element.querySelectorAll('p')].find((candidate) => candidate.textContent.startsWith('Note 25 '))
    target.scrollIntoView({ block: 'start' })
  })
  await retry('the other half to follow', async () => Math.abs((await note(left)) - (await note(right))) < 4, 5000)
  await shot('scrolled')
  console.log('  ✓ a file clicked in Source Control opens as a rich side-by-side diff that scrolls together')

  const active = () => right.locator('.nsm-change-active').first().getAttribute('data-change', { timeout: 500 })
  const textBefore = await right.locator('.nsm-prose').textContent()
  await right.locator('.nsm-prose > p', { hasText: 'Note 30 is' }).click()
  await page.keyboard.press('Alt+F5')
  const first = await retry('the next change', active, 5000)
  await page.keyboard.press('Alt+F5')
  await retry('the change after', async () => (await active()) !== first, 5000)
  await page.keyboard.press('Shift+Alt+F5')
  await retry('the change before', async () => (await active()) === first, 5000)
  await retry('the halves to be level again', async () => Math.abs((await headingTop(left)) - (await headingTop(right))) < 2, 5000)
  await shot('change')

  const background = (locator) => locator.first().evaluate((element) => getComputedStyle(element).backgroundColor)
  const ours = {
    'line-delete': await background(left.locator('p.nsm-removed-line')),
    'char-delete': await background(left.locator('span.nsm-removed')),
    'line-insert': await background(right.locator('p.nsm-added-line')),
    'char-insert': await background(right.locator('span.nsm-added')),
  }
  assert.equal(await right.locator('.nsm-prose').textContent(), textBefore, 'the keys type nothing')
  await page.keyboard.press('F1')
  await page.locator('.quick-input-widget input').first().waitFor({ timeout: 5000 })
  await page.keyboard.type('Open as Markdown Source')
  await page.waitForTimeout(500)
  await page.keyboard.press('Enter')
  await page.locator('.monaco-diff-editor').first().waitFor({ timeout: 10_000 })
  await page.locator('.monaco-diff-editor .char-insert').first().waitFor({ state: 'attached', timeout: 10_000 })
  const native = {}
  for (const name of Object.keys(ours)) {
    native[name] = await background(page.locator(`.monaco-diff-editor .view-overlays .${name}`))
  }
  await shot('text-diff')
  assert.equal(await page.locator('.tab.dirty').count(), 0, 'nothing was edited')
  assert.deepEqual(ours, native, 'a rich diff has the colours of a text diff')
  console.log('  ✓ keys step through the changes in a diff, and a command shows its source in the same colours')
}
