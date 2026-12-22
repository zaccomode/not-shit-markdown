import type { Node as PMNode } from '@tiptap/pm/model'
import { describe, expect, it } from 'vitest'
import { MarkdownCodec } from './codec.ts'
import { diffDocs, replaceBlocks, type Change } from './diff.ts'
import { SourceMap } from './sourceMap.ts'

const codec = new MarkdownCodec()

function open(text: string): { map: SourceMap; doc: PMNode } {
  const map = SourceMap.parse(codec, text)
  return { map, doc: codec.schema.topNodeType.create(null, map.nodes()) }
}

function describeDiff(before: string, after: string) {
  const [old, current] = [open(before).doc, open(after).doc]
  const { changes, marks } = diffDocs(old, current)
  return {
    changes: changes.length,
    marks: marks.map((mark) =>
      mark.kind === 'removed'
        ? `-${mark.inline ? '' : '¶'}${mark.content.textBetween(0, mark.content.size, '|')}`
        : `${mark.kind === 'added' ? '+' : '~'}${mark.kind === 'added' && mark.inline ? '' : '¶'}${current.textBetween(mark.from, mark.to, '|')}`,
    ),
  }
}

/** Undoes or keeps one change, and gives the text that results. */
function resolve(before: string, after: string, pick: (changes: Change[]) => Change | undefined, how: 'undo' | 'keep'): string {
  const old = open(before)
  const current = open(after)
  const change = pick(diffDocs(old.doc, current.doc).changes)
  if (!change) {
    throw new Error('No such change')
  }
  const { from, to, oldFrom, oldTo } = change
  if (how === 'undo') {
    const doc = replaceBlocks(from, to, old.doc, oldFrom, oldTo).apply(current.doc).doc
    doc?.check()
    return current.map.rebase(doc ?? current.doc, old.map).toString()
  }
  const doc = replaceBlocks(oldFrom, oldTo, current.doc, from, to).apply(old.doc).doc
  doc?.check()
  return old.map.rebase(doc ?? old.doc, current.map).toString()
}

const PLAN = [
  '# Release plan',
  '',
  'Ship the **new API** by March.',
  '',
  '* [x] Draft the design',
  '* [ ] Review with the team',
  '* [ ] Ship it',
  '',
  '| Area | State |',
  '|------|-------|',
  '| API  | done  |',
  '| Docs | open  |',
  '',
  'Last words.',
  '',
].join('\n')

describe('diff', () => {
  it('finds nothing in equal documents', () => {
    expect(describeDiff(PLAN, PLAN)).toEqual({ changes: 0, marks: [] })
  })

  it('marks the words that changed in a paragraph', () => {
    expect(describeDiff(PLAN, PLAN.replace('by March', 'by late April'))).toEqual({
      changes: 1,
      marks: ['-March', '+late April'],
    })
  })

  it('shows a formatting change as text replaced by itself', () => {
    expect(describeDiff('Ship it now.\n', 'Ship it **now**.\n').marks).toEqual(['-now', '+now'])
  })

  it('looks inside lists and tables', () => {
    expect(describeDiff(PLAN, PLAN.replace('[ ] Review', '[x] Review').replace('* [ ] Ship it', '* [ ] Ship it\n* [ ] Tell people'))).toEqual({
      changes: 2,
      marks: ['~¶Review with the team', '+¶Tell people'],
    })
    expect(describeDiff(PLAN, PLAN.replace('open  |', 'done  |'))).toEqual({ changes: 1, marks: ['-open', '+done'] })
  })

  it('shows unrelated blocks as removed and added', () => {
    expect(describeDiff(PLAN, PLAN.replace('Last words.', 'Something else entirely'))).toEqual({
      changes: 1,
      marks: ['-¶Last words.', '+¶Something else entirely'],
    })
  })

  it('treats an added table column as one change', () => {
    const wider = PLAN.replace('| Area | State |', '| Area | State | Owner |')
      .replace('|------|-------|', '|------|-------|---|')
      .replace('| API  | done  |', '| API  | done  | Sam |')
      .replace('| Docs | open  |', '| Docs | open  | Lee |')
    expect(describeDiff(PLAN, wider).changes).toBe(1)
    expect(resolve(PLAN, wider, ([change]) => change, 'undo')).toBe(PLAN)
  })

  const edits: [string, string][] = [
    ['a reworded paragraph', PLAN.replace('by March', 'by April')],
    ['a removed paragraph', PLAN.replace('Ship the **new API** by March.\n\n', '')],
    ['an added heading', PLAN.replace('Last words.', '## Notes\n\nLast words.')],
    ['a ticked task', PLAN.replace('[ ] Review', '[x] Review')],
    ['a removed task', PLAN.replace('* [ ] Ship it\n', '')],
    ['a removed table row', PLAN.replace('| Docs | open  |\n', '')],
    ['a heading turned into text', PLAN.replace('# Release plan', 'Release plan')],
    ['a list replaced by prose', PLAN.replace(/\* \[x\][\s\S]*Ship it\n/, 'No tasks remain here.\n')],
  ]
  it.each(edits)('undoes and keeps %s exactly', (_name, after) => {
    expect(resolve(PLAN, after, ([change]) => change, 'undo')).toBe(PLAN)
    expect(resolve(PLAN, after, ([change]) => change, 'keep')).toBe(after)
  })

  it('resolves changes one at a time', () => {
    const after = PLAN.replace('March', 'April').replace('Last words.', 'Last words, really.')
    expect(resolve(PLAN, after, (changes) => changes[1], 'undo')).toBe(PLAN.replace('March', 'April'))
    expect(resolve(PLAN, after, (changes) => changes[0], 'keep')).toBe(PLAN.replace('March', 'April'))
  })

  it('says which blocks correspond', () => {
    const { aligned } = diffDocs(open('# A\n\nold text here\n\nend\n').doc, open('# A\n\nnew\n\nold text there\n\nend\n').doc)
    expect(aligned).toEqual([[0, 0], [1, 2], [2, 3]])
  })
})
