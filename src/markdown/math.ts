import { InputRule, Node, type JSONContent } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'

/*
 * What counts as a formula. As in Pandoc and VS Code's own preview, the text
 * must touch both of its dollar signs, and a formula cannot start or end in the
 * middle of a word, so that "$5 and $10" and "$HOME/$USER" stay text.
 */
const CONTENT = String.raw`(?:\\[\s\S]|[^\\$])`
const INLINE = new RegExp(String.raw`^(\$\$?)(?![\s$])(${CONTENT}+?)(?<!\s)\1(?![\p{L}\p{N}_$])`, 'u')
const BLOCK = new RegExp(String.raw`^ {0,3}\$\$(${CONTENT}+?)\$\$[ \t]*(?:\n+|$)`)
/*
 * Typing the closing dollar sign makes a formula, unless what is between looks
 * like something still being written, as in "$5-$10" or "$HOME/$USER", or like
 * a price followed by words.
 */
const TYPED_INLINE = new RegExp(String.raw`(?<![\p{L}\p{N}_$\\])\$(?![\s$])(?!\d[\d.,]*\s+\p{L}{2})(${CONTENT}*[\p{L}\p{N})\]}|'!*])\$$`, 'u')
const TYPED_BLOCK = new RegExp(String.raw`^\$\$(?:\s|(${CONTENT}+)\$\$)$`)
const BLANK_LINE = /\n[ \t]*\n/
const WORD_END = /[\p{L}\p{N}_$\\]$/u
/** Finds formulas in pasted text. */
export const MATH_HINT = new RegExp(String.raw`(?<![\p{L}\p{N}_$\\])\$(?![\s$])${CONTENT}+?(?<!\s)\$(?![\p{L}\p{N}_$])|^\$\$[\s\S]+?\$\$[ \t]*$`, 'mu')

/** The formula that `source` starts with, if it does. `before` is the text it follows. */
export function readInlineMath(source: string, before = ''): { raw: string; latex: string; display: boolean } | undefined {
  const match = WORD_END.test(before) ? null : INLINE.exec(source)
  const [raw, fence, latex] = match ?? []
  return raw && latex && !BLANK_LINE.test(latex) ? { raw, latex, display: fence === '$$' } : undefined
}

export function readBlockMath(source: string): { raw: string; latex: string } | undefined {
  const [raw, content] = BLOCK.exec(source) ?? []
  const latex = content?.trim()
  return raw && latex ? { raw, latex } : undefined
}

export function inlineMathSource(latex: string, display: boolean): string {
  if (latex === '') {
    return ''
  }
  const fence = display ? '$$' : '$'
  return `${fence}${latex}${fence}`
}

export function isMath(node: PMNode): boolean {
  return node.type.name === 'inlineMath' || node.type.name === 'blockMath'
}

/** LaTeX as typed, made safe to write between dollar signs. */
export function cleanLatex(latex: string, block: boolean): string {
  const clean = latex.replace(/\r\n?/g, '\n').trim().replace(/\\[\s\S]|\$/g, (match) => (match === '$' ? '\\$' : match))
  if (block) {
    return clean
  }
  // A last backslash would escape the closing dollar sign.
  const dangling = /\\+$/.exec(clean)?.[0].length ?? 0
  // Markdown drops blank lines and the indent of later lines in a paragraph.
  return clean.replace(/\n\s*/g, '\n').slice(0, dangling % 2 === 1 ? -1 : undefined).trimEnd()
}

/*
 * Tiptap's Markdown support only puts marks such as bold and links on text, so
 * a formula goes through it as text, between two characters that Unicode
 * reserves for a program's own use.
 */
const OPEN = '\ufdd0'
const CLOSE = '\ufdd1'
const PACKED = /\ufdd0(\$\$?)([^\ufdd1]*)\ufdd1/

function pack(latex: string, display: boolean): string {
  return `${OPEN}${display ? '$$' : '$'}${latex}${CLOSE}`
}

/** Turns formulas into the text they go through the serializer as. */
export function packMath(node: JSONContent): JSONContent {
  if (node.type === 'inlineMath') {
    const text = pack(String(node.attrs?.latex ?? ''), node.attrs?.display === true)
    return { type: 'text', text, ...(node.marks ? { marks: node.marks } : {}) }
  }
  return node.content ? { ...node, content: node.content.map(packMath) } : node
}

/** Turns the text that formulas come out of the parser as back into formulas. */
export function unpackMath(node: JSONContent): JSONContent[] {
  if (node.type !== 'text' || !node.text?.includes(OPEN)) {
    return [node.content ? { ...node, content: node.content.flatMap(unpackMath) } : node]
  }
  const marks = node.marks ? { marks: node.marks } : {}
  // Splitting on a pattern with two groups gives text, fence, latex, text, fence, latex, …
  const parts = node.text.split(new RegExp(PACKED, 'g'))
  return parts.flatMap((part, index): JSONContent[] => {
    if (index % 3 === 0) {
      return part ? [{ type: 'text', text: part, ...marks }] : []
    }
    return index % 3 === 1
      ? [{ type: 'inlineMath', attrs: { latex: parts[index + 1] ?? '', display: part === '$$' }, ...marks }]
      : []
  })
}

/** Writes packed text out as Markdown, with `write` doing so for whatever is not a formula. */
export function writePacked(text: string, write: (text: string) => string): string {
  const parts = text.split(new RegExp(PACKED, 'g'))
  return parts
    .map((part, index) => {
      if (index % 3 === 0) {
        return part && write(part)
      }
      return index % 3 === 1 ? inlineMathSource(parts[index + 1] ?? '', part === '$$') : ''
    })
    .join('')
}

const latexAttribute = {
  default: '',
  parseHTML: (element: HTMLElement) => element.getAttribute('data-latex') ?? '',
  renderHTML: ({ latex }: { latex?: string }) => ({ 'data-latex': latex ?? '' }),
}

interface MathToken {
  latex?: string
  display?: boolean
}

/** A formula in a line of text, written `$…$`, or `$$…$$` to draw it at full size. */
export const InlineMath = Node.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  marks: '_',

  addAttributes() {
    return {
      latex: latexAttribute,
      display: {
        default: false,
        parseHTML: (element: HTMLElement) => element.hasAttribute('data-display'),
        renderHTML: ({ display }: { display?: boolean }) => (display ? { 'data-display': '' } : {}),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-latex]' }]
  },

  renderHTML({ node, HTMLAttributes }) {
    return ['span', HTMLAttributes, inlineMathSource(node.attrs.latex as string, node.attrs.display === true)]
  },

  renderText({ node }) {
    return inlineMathSource(node.attrs.latex as string, node.attrs.display === true)
  },

  addInputRules() {
    return [
      new InputRule({
        find: TYPED_INLINE,
        handler: ({ state, range, match }) => {
          state.tr.replaceWith(range.from, range.to, this.type.create({ latex: match[1] }))
        },
      }),
    ]
  },

  markdownTokenizer: {
    name: 'inlineMath',
    level: 'inline',
    start: (source: string) => source.indexOf('$'),
    tokenize: (source: string, tokens: { raw?: string }[]) => {
      const found = readInlineMath(source, tokens.at(-1)?.raw)
      return found && { type: 'inlineMath', ...found }
    },
  },

  parseMarkdown: (token) => {
    const { latex = '', display = false } = token as MathToken
    return { type: 'text', text: pack(latex, display) }
  },
})

/** A formula of its own, between lines of `$$`. */
export const BlockMath = Node.create({
  name: 'blockMath',
  group: 'block',
  atom: true,

  addAttributes() {
    return { latex: latexAttribute }
  },

  parseHTML() {
    return [{ tag: 'div[data-latex]' }]
  },

  renderHTML({ node, HTMLAttributes }) {
    return ['div', HTMLAttributes, `$$\n${node.attrs.latex as string}\n$$`]
  },

  renderText({ node }) {
    return `$$\n${node.attrs.latex as string}\n$$`
  },

  addInputRules() {
    return [
      new InputRule({
        find: TYPED_BLOCK,
        handler: ({ state, range, match }) => {
          const start = state.doc.resolve(range.from)
          if (start.parent.type.name !== 'paragraph' || start.parent.content.size > range.to - range.from) {
            return null
          }
          state.tr.replaceWith(start.before(), start.after(), this.type.create({ latex: match[1]?.trim() ?? '' }))
        },
      }),
    ]
  },

  markdownTokenizer: {
    name: 'blockMath',
    level: 'block',
    // Where a paragraph should stop because a formula starts on the next line.
    start: (source: string) => {
      const match = /(?:^|\n)(?= {0,3}\$\$)/.exec(source)
      return match ? match.index + match[0].length : -1
    },
    tokenize: (source: string) => {
      const found = readBlockMath(source)
      return found && { type: 'blockMath', ...found }
    },
  },

  parseMarkdown: (token) => ({ type: 'blockMath', attrs: { latex: (token as MathToken).latex ?? '' } }),

  // One that is still to be written has no source yet.
  renderMarkdown: (node) => (node.attrs?.latex ? `$$\n${String(node.attrs.latex)}\n$$` : ''),
})
