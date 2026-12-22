import type { Baseline, DiffSide } from '../shared/protocol.ts'
import { button, h } from './dom.ts'

export interface ReviewCallbacks {
  onClose(): void
  onStep(direction: 1 | -1): void
  onTextDiff(): void
}

/** Says what the document is compared with and how much changed, and steps through the changes. */
export class ReviewBar {
  private readonly summary = h('span', { class: 'nsm-review-summary', role: 'status' })
  private readonly steps: HTMLButtonElement[]
  private readonly textDiff: HTMLButtonElement
  private readonly close: HTMLButtonElement

  constructor(
    private readonly element: HTMLElement,
    callbacks: ReviewCallbacks,
  ) {
    const small = 'nsm-icon-button'
    this.steps = [
      button({ icon: 'arrow-up', title: 'Previous change', class: small }, () => callbacks.onStep(-1)),
      button({ icon: 'arrow-down', title: 'Next change', class: small }, () => callbacks.onStep(1)),
    ]
    this.textDiff = button({ label: 'Text diff', title: 'Compare as Markdown source', class: 'nsm-button nsm-text-diff' }, () =>
      callbacks.onTextDiff(),
    )
    this.close = button({ icon: 'close', title: 'Stop comparing', class: small }, () => callbacks.onClose())
    element.append(
      this.summary,
      ...this.steps,
      h('span', { class: 'nsm-toolbar-spacer' }),
      this.textDiff,
      this.close,
    )
  }

  render(baseline: Baseline | null, side: DiffSide, count: number, active: number | null): void {
    this.element.hidden = baseline === null
    if (!baseline) {
      return
    }
    const place = active === null ? '' : `${active + 1} of `
    const changes = count === 0 ? 'No visible changes' : `${place}${count} ${count === 1 ? 'change' : 'changes'}`
    // Beside the other version, there is no need to say what this is compared with.
    const context = side !== null ? '' : ` compared with ${baseline.label}`
    this.summary.textContent = `${changes}${context}`
    for (const step of this.steps) {
      step.disabled = count === 0
    }
    this.textDiff.hidden = side === 'original'
    this.close.hidden = side !== null
  }
}
