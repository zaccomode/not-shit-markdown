import type { Node as PMNode } from '@tiptap/pm/model'
import { inlineMathSource } from '../markdown/math.ts'
import type { TextRange } from '../shared/anchor.ts'

/** The document's text with one line per block, and the document position of each character. */
export interface DocText {
  text: string
  positions: number[]
}

export function docText(doc: PMNode): DocText {
  const parts: string[] = []
  const positions: number[] = []
  let endsWithBreak = true
  doc.descendants((node, position) => {
    if (node.isText && node.text) {
      parts.push(node.text)
      for (let index = 0; index < node.text.length; index += 1) {
        positions.push(position + index)
      }
      endsWithBreak = false
    } else if (node.type.name === 'inlineMath') {
      const source = inlineMathSource(String(node.attrs.latex), node.attrs.display === true)
      parts.push(source)
      positions.push(...new Array<number>(source.length).fill(position))
      endsWithBreak = false
    } else if ((node.isBlock || node.type.name === 'hardBreak') && !endsWithBreak) {
      parts.push('\n')
      positions.push(position)
      endsWithBreak = true
    }
    return true
  })
  return { text: parts.join(''), positions }
}

function lowerBound(values: number[], target: number): number {
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((values[middle] ?? 0) < target) {
      low = middle + 1
    } else {
      high = middle
    }
  }
  return low
}

export function toTextRange(text: DocText, from: number, to: number): TextRange {
  return { start: lowerBound(text.positions, from), end: lowerBound(text.positions, to) }
}

export function toPositions(text: DocText, range: TextRange): { from: number; to: number } | null {
  const from = text.positions[range.start]
  const last = text.positions[range.end - 1]
  return from === undefined || last === undefined || last < from ? null : { from, to: last + 1 }
}
