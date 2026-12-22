import { DOMSerializer, type Fragment } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { DocDiff, Mark } from '../markdown/diff.ts'
import type { DiffSide } from '../shared/protocol.ts'
import { drawMathIn } from './formulas.ts'

interface ChangesState {
  diff: DocDiff | null
  side: DiffSide
  active: number | null
  decorations: DecorationSet
}

export type ChangesMeta = Pick<ChangesState, 'diff' | 'side' | 'active'>

export const changesKey = new PluginKey<ChangesState>('nsmChanges')

function removedDom(content: Fragment, inline: boolean, change: number, active: boolean): Node {
  const rendered = DOMSerializer.fromSchema(content.firstChild!.type.schema).serializeFragment(content)
  const label = (element: HTMLElement) => {
    element.classList.add('nsm-removed')
    element.classList.toggle('nsm-change-active', active)
    element.dataset.change = String(change)
    element.contentEditable = 'false'
    for (const input of element.querySelectorAll('input')) {
      input.disabled = true
    }
    drawMathIn(element)
    return element
  }
  if (inline) {
    const wrapper = document.createElement('del')
    wrapper.append(rendered)
    return label(wrapper)
  }
  const only = rendered.children.length === 1 ? rendered.firstElementChild : null
  if (only instanceof HTMLElement) {
    return label(only)
  }
  const wrapper = document.createElement('div')
  wrapper.append(rendered)
  return label(wrapper)
}

function decorationsFor(mark: Mark, side: DiffSide, active: number | null): Decoration[] {
  const current = mark.change === active
  const attributes = (name: string) => ({
    class: `${name}${current ? ' nsm-change-active' : ''}`,
    'data-change': String(mark.change),
  })
  if (mark.kind === 'removed') {
    // Beside the other half of a diff, that half shows what is missing here.
    if (side !== null) {
      return []
    }
    // One widget per block, so that a list item or table row stays inside its list or table.
    const parts: Fragment[] = []
    if (mark.inline) {
      parts.push(mark.content)
    } else {
      mark.content.forEach((_node, offset, index) => {
        parts.push(mark.content.cut(offset, offset + mark.content.child(index).nodeSize))
      })
    }
    return parts.map((part, index) =>
      Decoration.widget(mark.at, () => removedDom(part, mark.inline, mark.change, current), {
        side: -1000 + index,
        ignoreSelection: true,
        key: `${mark.change}:${mark.at}:${index}:${current}:${part.toString()}`,
      }),
    )
  }
  if (mark.kind === 'changed') {
    return [Decoration.node(mark.from, mark.to, attributes('nsm-changed'))]
  }
  // The original half of a diff is compared the other way round: what only it has was removed.
  const name = side === 'original' ? 'nsm-removed' : 'nsm-added'
  return [
    mark.inline
      ? Decoration.inline(mark.from, mark.to, attributes(name))
      : Decoration.node(mark.from, mark.to, attributes(name)),
  ]
}

/** Draws the differences between the document and what it is compared with. */
export function changesPlugin(): Plugin<ChangesState> {
  return new Plugin<ChangesState>({
    key: changesKey,
    state: {
      init: () => ({ diff: null, side: null, active: null, decorations: DecorationSet.empty }),
      apply(transaction, value, _old, state) {
        const meta = transaction.getMeta(changesKey) as ChangesMeta | undefined
        if (meta) {
          const decorations = (meta.diff?.marks ?? []).flatMap((mark) => decorationsFor(mark, meta.side, meta.active))
          return { ...meta, decorations: DecorationSet.create(state.doc, decorations) }
        }
        // Until the differences are worked out again, keep showing them where they moved to.
        return transaction.docChanged
          ? { ...value, decorations: value.decorations.map(transaction.mapping, transaction.doc) }
          : value
      },
    },
    props: {
      decorations: (state) => changesKey.getState(state)?.decorations,
    },
  })
}
