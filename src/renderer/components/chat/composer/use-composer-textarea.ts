import * as React from 'react'
import { useReadingPreference } from '../../settings/appearances/reading-preferences'

// Typing shortcuts apply only on non-interactive background targets. The same
// boundary lets blank surface clicks focus the input without stealing controls.
// Interactive roles are enumerated instead of matching every [role]/[tabindex]:
// focusable trace/log containers must keep the type-to-focus behavior.
const INTERACTIVE_TARGET_SELECTOR = [
  'input',
  'textarea',
  'select',
  'button',
  'a',
  'summary',
  'details',
  'label',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="slider"]',
  '[role^="menu"]'
].join(', ')

type TextareaMetrics = {
  textarea: HTMLTextAreaElement | null
  height: number | null
  minHeight: number | null
  textLength: number
  newlineCount: number
  draftKey: string
  typographyKey: string
  clientWidth: number
  observedWidth: number | null
}

function countNewlines(text: string): number {
  let count = 0
  let index = text.indexOf('\n')
  while (index !== -1) {
    count += 1
    index = text.indexOf('\n', index + 1)
  }
  return count
}

type UseComposerTextareaOptions = {
  draftKey: string
  draftText: string
  isSending: boolean
  mode: 'disabled' | 'send' | 'stop'
  focusKey: number
  followUpFocusRef: React.RefObject<string | null>
}

function useComposerTextarea({
  draftKey,
  draftText,
  isSending,
  mode,
  focusKey,
  followUpFocusRef
}: UseComposerTextareaOptions) {
  const fontSize = useReadingPreference('fontSize')
  const interfaceFont = useReadingPreference('interfaceFont')
  const density = useReadingPreference('density')
  const typographyKey = `${fontSize}:${interfaceFont}:${density}`
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)
  // The mounted textarea element, so effects that render before the textarea
  // sibling (the highlight mirror) can depend on the element itself instead of
  // reading a ref that is still null during their first layout effect run.
  const [textarea, setTextarea] = React.useState<HTMLTextAreaElement | null>(null)
  const attachTextarea = React.useCallback((node: HTMLTextAreaElement | null) => {
    textareaRef.current = node
    setTextarea(node)
  }, [])

  const mountedRef = React.useRef(false)
  const previousFocusKeyRef = React.useRef(focusKey)
  const previousModeRef = React.useRef(mode)
  const textareaMetricsRef = React.useRef<TextareaMetrics>({
    textarea: null,
    height: null,
    minHeight: null,
    textLength: 0,
    newlineCount: 0,
    draftKey,
    typographyKey,
    clientWidth: 0,
    observedWidth: null
  })

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const target = event.target instanceof HTMLElement ? event.target : document.activeElement
      const isInteractiveTarget =
        target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest(INTERACTIVE_TARGET_SELECTOR)))

      if (
        mode !== 'send' ||
        isSending ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.key.length !== 1 ||
        isInteractiveTarget
      )
        return

      textareaRef.current?.focus()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isSending, mode])

  // Restore typing readiness after a conversation becomes available for input.
  React.useEffect(() => {
    const isInitialMount = !mountedRef.current
    const focusKeyChanged = previousFocusKeyRef.current !== focusKey
    const becameSendable = previousModeRef.current !== 'send' && mode === 'send'
    const shouldFocusOnMount = isInitialMount && focusKey > 0
    mountedRef.current = true
    previousFocusKeyRef.current = focusKey
    previousModeRef.current = mode

    const focusAvailable = !document.activeElement || document.activeElement === document.body
    if (
      (focusKeyChanged || (becameSendable && focusAvailable) || shouldFocusOnMount) &&
      mode === 'send'
    ) {
      textareaRef.current?.focus()
    }
  }, [focusKey, mode])

  React.useEffect(() => {
    if (!followUpFocusRef.current) return
    if (followUpFocusRef.current !== draftKey) followUpFocusRef.current = null
    else if (!isSending) {
      followUpFocusRef.current = null
      if (document.activeElement === document.body) textareaRef.current?.focus()
    }
  }, [draftKey, followUpFocusRef, isSending])

  React.useLayoutEffect(() => {
    const node = textareaRef.current
    if (!node) return

    const metrics = textareaMetricsRef.current
    const textLength = draftText.length
    const newlineCount = countNewlines(draftText)
    const previousHeight = metrics.height
    const typographyChanged = metrics.typographyKey !== typographyKey
    const isNewNode = metrics.textarea !== node || previousHeight === null

    if (typographyChanged) {
      metrics.minHeight = null
      metrics.typographyKey = typographyKey
    }

    if (!isNewNode && !typographyChanged && textLength === 0 && metrics.textLength === 0) {
      metrics.draftKey = draftKey
      return
    }

    const needsShrinkOrRemeasure =
      isNewNode ||
      typographyChanged ||
      textLength === 0 ||
      draftKey !== metrics.draftKey ||
      textLength <= metrics.textLength ||
      newlineCount < metrics.newlineCount

    if (needsShrinkOrRemeasure) {
      // Skip forced `height = 'auto'; scrollHeight` reflow when deleting/cutting
      // inside a single-line draft already sitting at its measured minHeight.
      const canSkipShrink =
        !isNewNode &&
        !typographyChanged &&
        (draftKey === metrics.draftKey || textLength === 0) &&
        metrics.minHeight !== null &&
        metrics.minHeight > 0 &&
        previousHeight <= metrics.minHeight &&
        newlineCount === 0

      if (canSkipShrink) {
        metrics.textLength = textLength
        metrics.newlineCount = newlineCount
        metrics.draftKey = draftKey
        return
      }

      node.style.height = 'auto'
      const nextHeight = node.scrollHeight
      node.style.height = `${nextHeight}px`
      if (isNewNode) {
        metrics.clientWidth = node.clientWidth
        metrics.observedWidth = null
      }
      metrics.textarea = node
      metrics.height = nextHeight
      if (textLength === 0 && nextHeight > 0) {
        metrics.minHeight = nextHeight
      }
      metrics.textLength = textLength
      metrics.newlineCount = newlineCount
      metrics.draftKey = draftKey
      return
    }

    const nextScrollHeight = node.scrollHeight
    if (nextScrollHeight > previousHeight) {
      node.style.height = `${nextScrollHeight}px`
      metrics.height = nextScrollHeight
    }
    metrics.textLength = textLength
    metrics.newlineCount = newlineCount
  }, [draftText, draftKey, typographyKey])

  React.useLayoutEffect(() => {
    const node = textareaRef.current
    if (!node) return

    const observer = new ResizeObserver((entries) => {
      const metrics = textareaMetricsRef.current
      if (metrics.textarea !== node) return
      const entry = entries[entries.length - 1]
      const observedWidth = entry ? entry.contentRect.width : node.clientWidth

      if (metrics.observedWidth === null) {
        metrics.observedWidth = observedWidth
        const currentClientWidth = node.clientWidth
        if (currentClientWidth === metrics.clientWidth) return
        metrics.clientWidth = currentClientWidth
      } else if (observedWidth === metrics.observedWidth) {
        return
      } else {
        metrics.observedWidth = observedWidth
      }

      node.style.height = 'auto'
      const nextHeight = node.scrollHeight
      node.style.height = `${nextHeight}px`
      metrics.height = nextHeight
      if (node.value.length === 0 && nextHeight > 0) {
        metrics.minHeight = nextHeight
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return { textareaRef, textarea, attachTextarea }
}

export { INTERACTIVE_TARGET_SELECTOR, useComposerTextarea }
