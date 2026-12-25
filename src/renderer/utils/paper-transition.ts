import { flushSync } from 'react-dom'

type PaperTransitionKind = 'conversation' | 'settings'

let activeTransition: ViewTransition | null = null

function isReducedMotion(): boolean {
  return (
    (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false) ||
    document.documentElement.dataset.motion === 'reduced' ||
    Boolean(document.querySelector('.home-workspace')?.closest('[data-motion="reduced"]'))
  )
}

function skipActiveTransition(): void {
  const inFlight = activeTransition
  activeTransition = null
  if (!inFlight) return

  try {
    inFlight.skipTransition?.()
  } catch {
    // Chromium can throw InvalidStateError if the transition already finished or aborted.
  }
}

function runPaperTransition(
  kind: PaperTransitionKind,
  update: () => void,
  options?: { skip?: boolean }
): void {
  // Interrupt any in-flight transition so rapid user actions take over immediately.
  skipActiveTransition()

  // High-frequency conversation switches update synchronously without a View Transition;
  // only coarser page transitions ('settings') animate with a short, interruptible crossfade.
  const shouldSkipTransition =
    kind === 'conversation' || options?.skip || isReducedMotion() || !document.startViewTransition

  if (shouldSkipTransition) {
    delete document.documentElement.dataset.navigationTransition
    update()
    return
  }

  document.documentElement.dataset.navigationTransition = kind
  const transition = document.startViewTransition(() => {
    // Commit synchronously so both views belong to the same transition snapshot.
    flushSync(update)
  })

  if (!transition) {
    delete document.documentElement.dataset.navigationTransition
    return
  }

  activeTransition = transition

  // View transitions are allowed to abort when the native window changes size or a newer
  // navigation supersedes them. Treat those lifecycle outcomes as handled so Chromium
  // does not report an unhandled InvalidStateError in the renderer.
  const clearTransitionMarker = (): void => {
    if (activeTransition === transition) {
      activeTransition = null
      if (document.documentElement.dataset.navigationTransition === kind) {
        delete document.documentElement.dataset.navigationTransition
      }
    }
  }
  // Chromium can reject the readiness promises when a native window resize or
  // skipTransition() invalidates the captured viewport before the animation starts.
  void transition.ready?.catch(() => undefined)
  void transition.updateCallbackDone?.catch(() => undefined)
  void transition.finished?.then(clearTransitionMarker, clearTransitionMarker)
}

export { type PaperTransitionKind, runPaperTransition }
