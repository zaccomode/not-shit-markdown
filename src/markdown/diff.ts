import type { Node as PMNode } from '@tiptap/pm/model'
import { Fragment, Slice } from '@tiptap/pm/model'
import { ReplaceStep } from '@tiptap/pm/transform'
import { diffIndices } from 'node-diff3'

/** One difference that can be kept or undone on its own, as ranges in both documents. */
export interface Change {
  from: number
  to: number
  oldFrom: number
  oldTo: number
}

/** Something to show in the new document. `change` is an index into the changes. */
export type Mark = { change: number } & (
  | { kind: 'added'; inline: boolean; from: number; to: number }
  | { kind: 'removed'; inline: boolean; at: number; content: Fragment }
  /** A block whose type or attributes changed, such as a ticked task. */
  | { kind: 'changed'; from: number; to: number }
)

export interface DocDiff {
  changes: Change[]
  marks: Mark[]
  /** Top-level blocks that correspond, as [old index, new index]. */
  aligned: [number, number][]
}

interface Child {
  node: PMNode
  from: number
  to: number
}

const PAIR_THRESHOLD = 0.35
const MAX_PAIR_CELLS = 10_000
const MAX_TOKENS = 5000
const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu
const keys = new WeakMap<PMNode, string>()

function keyOf(node: PMNode): string {
  let key = keys.get(node)
  if (key === undefined) {
    key = JSON.stringify(node.toJSON())
    keys.set(node, key)
  }
  return key
}

function childrenOf(parent: PMNode, start: number): Child[] {
  const children: Child[] = []
  parent.forEach((node, offset) => children.push({ node, from: start + offset, to: start + offset + node.nodeSize }))
  return children
}

function wordsOf(node: PMNode): string[] {
  return node.textBetween(0, node.content.size, ' ', ' ').match(/[\p{L}\p{N}_]+/gu) ?? []
}

function isCell(node: PMNode): boolean {
  return node.type.name === 'tableCell' || node.type.name === 'tableHeader'
}

/** How alike two blocks are, from 0 (show one removed and one added) to 1. */
function similarity(before: PMNode, after: PMNode): number {
  const prose = (node: PMNode) => node.isTextblock && !node.type.spec.code
  if (isCell(before) && isCell(after)) {
    return 1
  }
  if (before.type !== after.type && !(prose(before) && prose(after))) {
    return 0
  }
  if (before.type.name === 'blockMath') {
    // Nothing smaller than the whole formula can be shown as changed.
    return 0
  }
  const left = wordsOf(before)
  const right = wordsOf(after)
  if (left.length + right.length === 0) {
    return before.type === after.type ? 1 : 0
  }
  const counts = new Map<string, number>()
  for (const word of left) {
    counts.set(word, (counts.get(word) ?? 0) + 1)
  }
  let common = 0
  for (const word of right) {
    const count = counts.get(word) ?? 0
    if (count > 0) {
      common += 1
      counts.set(word, count - 1)
    }
  }
  return (2 * common) / (left.length + right.length)
}

/** Pairs up edited blocks, in order, so that the total similarity is as high as possible. */
function pairUp(before: Child[], after: Child[], inCell: boolean): [number, number][] {
  // A cell reads best as one text whose words changed, however different they are.
  if (inCell && before.length === 1 && after.length === 1 && before[0]?.node.type === after[0]?.node.type) {
    return [[0, 0]]
  }
  if (before.length * after.length === 0 || before.length * after.length > MAX_PAIR_CELLS) {
    return []
  }
  const scores = before.map((left) =>
    after.map((right) => {
      const score = similarity(left.node, right.node)
      return score >= PAIR_THRESHOLD ? score : 0
    }),
  )
  const score = (row: number, column: number) => scores[row]?.[column] ?? 0
  const best = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0))
  const at = (row: number, column: number) => best[row]?.[column] ?? 0
  for (let row = before.length - 1; row >= 0; row -= 1) {
    for (let column = after.length - 1; column >= 0; column -= 1) {
      const line = best[row]
      if (line) {
        line[column] = Math.max(
          at(row + 1, column),
          at(row, column + 1),
          score(row, column) > 0 ? score(row, column) + at(row + 1, column + 1) : 0,
        )
      }
    }
  }
  const pairs: [number, number][] = []
  let row = 0
  let column = 0
  while (row < before.length && column < after.length) {
    if (score(row, column) > 0 && at(row, column) === score(row, column) + at(row + 1, column + 1)) {
      pairs.push([row, column])
      row += 1
      column += 1
    } else if (at(row, column) === at(row + 1, column)) {
      row += 1
    } else {
      column += 1
    }
  }
  return pairs
}

class Differ {
  readonly changes: Change[] = []
  readonly marks: Mark[] = []
  readonly aligned: [number, number][] = []
  /** The change being described, while inside a block that changes as a whole. */
  private open: number | null = null

  children(oldParent: PMNode, newParent: PMNode, oldStart: number, newStart: number, top = false): void {
    const before = childrenOf(oldParent, oldStart)
    const after = childrenOf(newParent, newStart)
    const hunks = diffIndices(
      before.map((child) => keyOf(child.node)),
      after.map((child) => keyOf(child.node)),
    )
    let oldIndex = 0
    let newIndex = 0
    const skipTo = (oldEnd: number) => {
      while (oldIndex < oldEnd) {
        if (top) {
          this.aligned.push([oldIndex, newIndex])
        }
        oldIndex += 1
        newIndex += 1
      }
    }
    for (const { buffer1, buffer2 } of hunks) {
      skipTo(buffer1[0])
      const removed = before.slice(buffer1[0], buffer1[0] + buffer1[1])
      const added = after.slice(buffer2[0], buffer2[0] + buffer2[1])
      // Where a run of removed blocks sits when nothing took its place.
      const oldAt = before[buffer1[0]]?.from ?? oldStart + oldParent.content.size
      const newAt = after[buffer2[0]]?.from ?? newStart + newParent.content.size
      let oldDone = 0
      let newDone = 0
      const runTo = (oldEnd: number, newEnd: number) => {
        this.run(
          removed.slice(oldDone, oldEnd),
          added.slice(newDone, newEnd),
          removed[oldDone]?.from ?? removed.at(-1)?.to ?? oldAt,
          added[newDone]?.from ?? added.at(-1)?.to ?? newAt,
        )
      }
      for (const [left, right] of pairUp(removed, added, isCell(newParent))) {
        runTo(left, right)
        const [old, current] = [removed[left], added[right]]
        if (old && current) {
          this.pair(old, current)
          if (top) {
            this.aligned.push([buffer1[0] + left, buffer2[0] + right])
          }
        }
        oldDone = left + 1
        newDone = right + 1
      }
      runTo(removed.length, added.length)
      oldIndex = buffer1[0] + buffer1[1]
      newIndex = buffer2[0] + buffer2[1]
    }
    skipTo(before.length)
  }

  /** Blocks that were removed, added, or replaced by unrelated ones. */
  private run(removed: Child[], added: Child[], oldAt: number, newAt: number): void {
    if (removed.length + added.length === 0) {
      return
    }
    const to = added.at(-1)?.to ?? newAt
    this.change({ from: newAt, to, oldFrom: oldAt, oldTo: removed.at(-1)?.to ?? oldAt }, (change) => {
      if (removed.length > 0) {
        const content = Fragment.fromArray(removed.map((child) => child.node))
        this.marks.push({ change, kind: 'removed', inline: false, at: newAt, content })
      }
      for (const child of added) {
        this.marks.push({ change, kind: 'added', inline: false, from: child.from, to: child.to })
      }
    })
  }

  private pair(old: Child, current: Child): void {
    const whole = { from: current.from, to: current.to, oldFrom: old.from, oldTo: old.to }
    if (old.node.isTextblock || current.node.isTextblock) {
      this.change(whole, (change) => {
        if (!old.node.sameMarkup(current.node)) {
          this.marks.push({ change, kind: 'changed', from: current.from, to: current.to })
        }
        this.inline(old, current, change)
      })
      return
    }
    const nested = () => this.children(old.node, current.node, old.from + 1, current.from + 1)
    if (!old.node.sameMarkup(current.node)) {
      this.change(whole, (change) => {
        this.marks.push({ change, kind: 'changed', from: current.from, to: current.to })
        nested()
      })
    } else if (current.node.type.name === 'table' && old.node.firstChild?.childCount !== current.node.firstChild?.childCount) {
      // Undoing a new column one row at a time would leave a ragged table.
      this.change(whole, nested)
    } else {
      nested()
    }
  }

  private inline(old: Child, current: Child, change: number): void {
    const before = tokensOf(old.node)
    const after = tokensOf(current.node)
    const hunks =
      before.length > MAX_TOKENS || after.length > MAX_TOKENS
        ? [{ old: [0, before.length] as const, current: [0, after.length] as const }]
        : joinHunks(
            before,
            diffIndices(
              before.map((token) => token.key),
              after.map((token) => token.key),
            ).map((hunk) => ({
              old: [hunk.buffer1[0], hunk.buffer1[0] + hunk.buffer1[1]] as const,
              current: [hunk.buffer2[0], hunk.buffer2[0] + hunk.buffer2[1]] as const,
            })),
          )
    const offset = (tokens: Token[], index: number) => tokens[index]?.from ?? tokens.at(-1)?.to ?? 0
    for (const hunk of hunks) {
      const from = current.from + 1 + offset(after, hunk.current[0])
      if (hunk.old[1] > hunk.old[0]) {
        const content = old.node.content.cut(offset(before, hunk.old[0]), offset(before, hunk.old[1]))
        this.marks.push({ change, kind: 'removed', inline: true, at: from, content })
      }
      if (hunk.current[1] > hunk.current[0]) {
        this.marks.push({ change, kind: 'added', inline: true, from, to: current.from + 1 + offset(after, hunk.current[1]) })
      }
    }
  }

  private change(range: Change, describe: (change: number) => void): void {
    if (this.open !== null) {
      describe(this.open)
      return
    }
    this.open = this.changes.push(range) - 1
    describe(this.open)
    this.open = null
  }
}

interface Token {
  key: string
  from: number
  to: number
}

function tokensOf(block: PMNode): Token[] {
  const tokens: Token[] = []
  block.forEach((node, offset) => {
    if (!node.isText || !node.text) {
      tokens.push({ key: keyOf(node), from: offset, to: offset + node.nodeSize })
      return
    }
    const marks = node.marks.length > 0 ? JSON.stringify(node.marks.map((mark) => mark.toJSON() as unknown)) : ''
    for (const match of node.text.matchAll(TOKEN)) {
      const from = offset + match.index
      tokens.push({ key: `${match[0]}\u0000${marks}`, from, to: from + match[0].length })
    }
  })
  return tokens
}

type Span = readonly [number, number]

/** Joins differences separated only by spaces, so a rewritten phrase reads as one. */
function joinHunks(before: Token[], hunks: { old: Span; current: Span }[]): { old: Span; current: Span }[] {
  const joined: { old: Span; current: Span }[] = []
  for (const hunk of hunks) {
    const last = joined.at(-1)
    const gap = last ? before.slice(last.old[1], hunk.old[0]) : []
    if (last && gap.every((token) => /^\s+\u0000/.test(token.key))) {
      joined[joined.length - 1] = { old: [last.old[0], hunk.old[1]], current: [last.current[0], hunk.current[1]] }
    } else {
      joined.push(hunk)
    }
  }
  return joined
}

/** How `current` differs from `old`, block by block and then word by word. */
export function diffDocs(old: PMNode, current: PMNode): DocDiff {
  const differ = new Differ()
  differ.children(old, current, 0, 0, true)
  return { changes: differ.changes, marks: differ.marks, aligned: differ.aligned }
}

/** The step that makes a range of one document read as a range of another. Both must be runs of whole blocks. */
export function replaceBlocks(from: number, to: number, source: PMNode, sourceFrom: number, sourceTo: number): ReplaceStep {
  const slice = source.slice(sourceFrom, sourceTo)
  return new ReplaceStep(from, to, new Slice(slice.content, 0, 0))
}
