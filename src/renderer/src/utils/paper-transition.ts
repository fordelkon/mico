import { flushSync } from 'react-dom'

type PaperTransitionKind = 'conversation' | 'settings'

function runPaperTransition(
  kind: PaperTransitionKind,
  update: () => void,
  options?: { skip?: boolean }
): void {
  const shouldSkipTransition =
    options?.skip ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
    !document.startViewTransition

  if (shouldSkipTransition) {
    update()
    return
  }

  document.documentElement.dataset.navigationTransition = kind
  const transition = document.startViewTransition(() => {
    // Commit synchronously so both views belong to the same transition snapshot.
    flushSync(update)
  })

  void transition?.finished?.finally(() => {
    if (document.documentElement.dataset.navigationTransition === kind) {
      delete document.documentElement.dataset.navigationTransition
    }
  })
}

export { runPaperTransition, type PaperTransitionKind }
