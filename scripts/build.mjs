import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { context } from 'esbuild'

const watch = process.argv.includes('--watch')
const production = process.argv.includes('--production')

const shared = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
}

await rm('dist', { recursive: true, force: true })
await mkdir('dist/webview', { recursive: true })
await cp('node_modules/@vscode/codicons/dist/codicon.css', 'dist/webview/codicon.css')
await cp('node_modules/@vscode/codicons/dist/codicon.ttf', 'dist/webview/codicon.ttf')
await cp('node_modules/vscode-oniguruma/release/onig.wasm', 'dist/onig.wasm')
await mkdir('dist/webview/katex/fonts', { recursive: true })
await cp('node_modules/katex/dist/katex.min.css', 'dist/webview/katex/katex.min.css')
// The stylesheet also names older formats, for browsers that do not have this one.
for (const font of await readdir('node_modules/katex/dist/fonts')) {
  if (font.endsWith('.woff2')) {
    await cp(`node_modules/katex/dist/fonts/${font}`, `dist/webview/katex/fonts/${font}`)
  }
}

const builds = await Promise.all([
  context({
    ...shared,
    entryPoints: ['src/extension/extension.ts'],
    outfile: 'dist/extension.cjs',
    // The other build of jsonc-parser loads its files in a way that cannot be bundled.
    mainFields: ['module', 'main'],
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
  }),
  context({
    ...shared,
    entryPoints: ['src/webview/main.ts'],
    outdir: 'dist/webview',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  }),
  context({
    ...shared,
    entryPoints: ['src/test/suite.ts'],
    outfile: 'dist/test/suite.cjs',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
  }),
])

if (watch) {
  await Promise.all(builds.map((build) => build.watch()))
} else {
  await Promise.all(builds.map((build) => build.rebuild()))
  await Promise.all(builds.map((build) => build.dispose()))
}
