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

  // View transitions are allowed to abort when the native window changes size
  // while the snapshot is animating. Treat that lifecycle outcome as handled
  // so Chromium does not report an unhandled InvalidStateError in the renderer.
  const clearTransitionMarker = (): void => {
    if (document.documentElement.dataset.navigationTransition === kind) {
      delete document.documentElement.dataset.navigationTransition
    }
  }
  void transition?.finished?.then(clearTransitionMarker, clearTransitionMarker)
}

export { runPaperTransition, type PaperTransitionKind }
