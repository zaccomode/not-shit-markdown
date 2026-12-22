import type { Node as PMNode } from '@tiptap/pm/model'
import { describe, expect, it } from 'vitest'
import { MarkdownCodec } from './codec.ts'
import { diffDocs } from './diff.ts'
import { cleanLatex, MATH_HINT } from './math.ts'

const codec = new MarkdownCodec()

function parse(source: string): PMNode[] {
  return codec.parseFragment(source)
}

function formulas(source: string): string[] {
  const found: string[] = []
  for (const block of parse(source)) {
    const visit = (node: PMNode) => {
      if (node.type.name === 'inlineMath' || node.type.name === 'blockMath') {
        found.push(String(node.attrs.latex))
      }
    }
    visit(block)
    block.descendants(visit)
  }
  return found
}

describe('formulas', () => {
  it.each([
    ['in a line', 'a $x^2$ b, ($y$).', ['x^2', 'y']],
    ['alone in a paragraph', '$x$', ['x']],
    ['at full size in a line', 'so $$x$$ and', ['x']],
    ['with characters that mean something in Markdown', '$a_b$, $c_d$, $a<b$, $c*d*e$', ['a_b', 'c_d', 'a<b', 'c*d*e']],
    ['with an escaped dollar sign', String.raw`$\$5$`, [String.raw`\$5`]],
    ['in bold text and a link', '**bold $x$ y** and [see $y$](https://example.com)', ['x', 'y']],
    ['in a heading', '# On $x$', ['x']],
    ['on lines of its own', '$$\na\n\\\\ b\n$$', ['a\n\\\\ b']],
    ['straight after a paragraph', 'text\n$$\na\n$$\nafter', ['a']],
    ['in a quote and a list', '> $$\n> a\n> $$\n\n- item $x$\n\n  $$\n  b\n  c\n  $$', ['a', 'x', 'b\nc']],
    ['with a pipe in a table', '| a |\n| --- |\n| **$\\|x\\|$** |', ['|x|']],
  ])('are read %s, and written back the same', (_name, source, expected) => {
    expect(formulas(source)).toEqual(expected)
    const written = parse(source).map((node) => codec.serializeNode(node)).join('\n\n')
    expect(formulas(written)).toEqual(expected)
  })

  it.each([
    '$5 and $10',
    'costs $5, or $6.',
    '$5-$10',
    '$HOME/$USER and $PATH:$HOME',
    'US$5 or US$6',
    String.raw`a \$x\$ b`,
    '`$x$`',
    '```sh\necho $x $y$\n```',
    '$$\nnever closed',
    'a$x$b',
  ])('are not seen in %j', (source) => {
    expect(formulas(source)).toEqual([])
    expect(parse(source).map((node) => codec.serializeNode(node)).join('\n\n')).toBe(source)
  })

  it('leave other text free of escapes it does not need', () => {
    const [paragraph] = parse(String.raw`$a\_b$ and snake_case for $5`)
    expect(codec.serializeNode(paragraph!)).toBe(String.raw`$a\_b$ and snake_case for $5`)
  })

  it('keep text that only looks like one as text', () => {
    const paragraph = codec.schema.node('paragraph', null, [codec.schema.text('type $x$ here')])
    const written = codec.serializeNode(paragraph)
    expect(written).toBe(String.raw`type \$x\$ here`)
    expect(formulas(written)).toEqual([])
  })

  it('are safe to write whatever is typed', () => {
    for (const typed of ['a$b', 'x\\', ' y ', 'a\n\n b', String.raw`\$5`, 'x\\\\']) {
      for (const block of [false, true]) {
        const latex = cleanLatex(typed, block)
        const math = codec.schema.node(block ? 'blockMath' : 'inlineMath', { latex })
        const node = block ? math : codec.schema.node('paragraph', null, [math])
        expect(formulas(codec.serializeNode(node))).toEqual([latex])
      }
    }
  })

  it('show as removed and added when they change', () => {
    const doc = (source: string) => codec.schema.topNodeType.create(null, parse(source))
    const kinds = (before: string, after: string) => diffDocs(doc(before), doc(after)).marks.map(({ kind }) => kind)
    expect(kinds('$$\na\n$$', '$$\nb\n$$')).toEqual(['removed', 'added'])
    expect(kinds('so $a$ then', 'so $b$ then')).toEqual(['removed', 'added'])
  })

  it('are noticed in pasted text', () => {
    expect(['so $x^2$', '$$\na\n$$'].every((text) => MATH_HINT.test(text))).toBe(true)
    expect(['$5 and $10', 'plain'].some((text) => MATH_HINT.test(text))).toBe(false)
  })
})
