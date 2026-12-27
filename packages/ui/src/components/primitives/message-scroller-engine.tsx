import { mergeRefs, useMergedRef } from '@mico/ui/lib/ink'
import * as React from 'react'

export type MessageScrollerDefaultScrollPosition = 'start' | 'end' | 'last-anchor'
export type MessageScrollerButtonDirection = 'start' | 'end'
export type MessageScrollerScrollAlign = 'start' | 'center' | 'end' | 'nearest'

export type MessageScrollerScrollOptions = {
  align?: MessageScrollerScrollAlign
  behavior?: ScrollBehavior
  scrollMargin?: number
}

export type MessageScrollerScrollable = {
  start: boolean
  end: boolean
}

export type MessageScrollerVisibilityState = {
  currentAnchorId: string | null
  visibleMessageIds: string[]
}

export type MessageScrollerButtonRenderState = {
  active: boolean
  direction: MessageScrollerButtonDirection
}

export type MessageScrollerProviderProps = {
  children?: React.ReactNode
  autoScroll?: boolean
  defaultScrollPosition?: MessageScrollerDefaultScrollPosition
  scrollEdgeThreshold?: number
  scrollPreviousItemPeek?: number
  scrollMargin?: number
}

export type MessageScrollerProps = React.ComponentProps<'div'>

export type MessageScrollerViewportProps = React.ComponentProps<'div'> & {
  preserveScrollOnPrepend?: boolean
}

export type MessageScrollerContentProps = React.ComponentProps<'div'> & {
  spacerClassName?: string
}

export type MessageScrollerItemProps = React.ComponentProps<'div'> & {
  messageId?: string
  scrollAnchor?: boolean
}

export type MessageScrollerButtonRender =
  | React.ReactElement<React.ComponentPropsWithRef<'button'>>
  | ((
      props: React.ComponentPropsWithRef<'button'>,
      state: MessageScrollerButtonRenderState
    ) => React.ReactElement | null)

export type MessageScrollerButtonProps = React.ComponentProps<'button'> & {
  behavior?: ScrollBehavior
  direction?: MessageScrollerButtonDirection
  render?: MessageScrollerButtonRender
}

type ScrollerMode = 'following-bottom' | 'free-scrolling' | 'settling-jump' | 'anchored-to-message'

type PaddingMetrics = {
  start: number
  end: number
}

type ContentMetrics = {
  padding: PaddingMetrics
  gap: number
}

type ContentChildrenSummary = {
  count: number
  first: HTMLElement | null
}

type AnchorScanResult = {
  first: HTMLElement | null
  multiple: boolean
}

type PrependRestore = {
  element: HTMLElement
  viewportTop: number
}

type PendingScrollToMessage = {
  messageId: string
  options?: MessageScrollerScrollOptions
}

type SnapshotStore<T> = {
  getSnapshot: () => T
  hasListeners: () => boolean
  setSnapshot: (next: T) => void
  subscribe: (
    listener: () => void,
    onFirstSubscribe?: () => void,
    onLastUnsubscribe?: () => void
  ) => () => void
}

const DEFAULT_SCROLL_EDGE_THRESHOLD = 8
const DEFAULT_SCROLL_PREVIOUS_ITEM_PEEK = 64
const DEFAULT_SCROLL_MARGIN = 0
const EPSILON = 0.5
const AUTOSCROLLING_TIMEOUT_MS = 180
const SCROLL_INTENT_KEYS = new Set([
  'ArrowDown',
  'ArrowUp',
  'End',
  'Home',
  'PageDown',
  'PageUp',
  ' '
])

const INITIAL_SCROLLABLE: MessageScrollerScrollable = { start: false, end: false }
const EMPTY_VISIBLE_IDS: string[] = []
const INITIAL_VISIBILITY: MessageScrollerVisibilityState = {
  currentAnchorId: null,
  visibleMessageIds: EMPTY_VISIBLE_IDS
}
const ZERO_PADDING: PaddingMetrics = { start: 0, end: 0 }

function createSnapshotStore<T>(initial: T, isEqual: (a: T, b: T) => boolean): SnapshotStore<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    hasListeners: () => listeners.size > 0,
    setSnapshot: (next) => {
      if (isEqual(snapshot, next)) return
      snapshot = next
      listeners.forEach((listener) => listener())
    },
    subscribe: (listener, onFirstSubscribe, onLastUnsubscribe) => {
      const wasEmpty = listeners.size === 0
      listeners.add(listener)
      if (wasEmpty) onFirstSubscribe?.()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) onLastUnsubscribe?.()
      }
    }
  }
}

function sameScrollable(a: MessageScrollerScrollable, b: MessageScrollerScrollable): boolean {
  return a.start === b.start && a.end === b.end
}

function sameVisibility(
  a: MessageScrollerVisibilityState,
  b: MessageScrollerVisibilityState
): boolean {
  if (
    a.currentAnchorId !== b.currentAnchorId ||
    a.visibleMessageIds.length !== b.visibleMessageIds.length
  ) {
    return false
  }
  return a.visibleMessageIds.every((id, index) => id === b.visibleMessageIds[index])
}

function parsePx(value: string): number {
  if (!value) return 0
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function readContentMetrics(content: HTMLElement | null): ContentMetrics {
  if (!content || !('window' in globalThis)) {
    return { padding: ZERO_PADDING, gap: 0 }
  }
  const style = window.getComputedStyle(content)
  const start = parsePx(style.paddingBlockStart || style.paddingTop)
  const end = parsePx(style.paddingBlockEnd || style.paddingBottom)
  const gapRaw = style.rowGap === 'normal' ? style.gap : style.rowGap
  return {
    padding: { start, end },
    gap: parsePx(gapRaw)
  }
}

function getLastNonSpacerChild(
  content: HTMLElement,
  spacer: HTMLDivElement | null
): HTMLElement | null {
  let node: Element | null = spacer ? spacer.previousElementSibling : content.lastElementChild
  while (node) {
    if (node instanceof HTMLElement && node !== spacer) return node
    node = node.previousElementSibling
  }
  return null
}

function computeScrollable(
  content: HTMLElement | null,
  viewport: HTMLElement | null,
  spacerHeight: number,
  threshold: number
): MessageScrollerScrollable {
  if (!viewport || !content) return INITIAL_SCROLLABLE
  const contentHeight = Math.max(0, viewport.scrollHeight - spacerHeight)
  return {
    start: viewport.scrollTop > threshold,
    end: contentHeight - viewport.scrollTop - viewport.clientHeight > threshold
  }
}

function computeActualContentHeight(
  content: HTMLElement,
  spacer: HTMLDivElement | null,
  viewport: HTMLElement,
  padding: PaddingMetrics,
  spacerHeight: number
): number {
  const scrollBased = Math.max(0, viewport.scrollHeight - spacerHeight)
  if (scrollBased > viewport.clientHeight) {
    return scrollBased
  }
  const last = getLastNonSpacerChild(content, spacer)
  const minHeight = padding.start + padding.end
  if (!last) return minHeight
  const vpTop = viewport.getBoundingClientRect().top
  return Math.max(
    minHeight,
    last.getBoundingClientRect().bottom - vpTop + viewport.scrollTop + padding.end
  )
}

function getElementScrollTop(element: HTMLElement, viewport: HTMLElement): number {
  const elRect = element.getBoundingClientRect()
  const vpRect = viewport.getBoundingClientRect()
  return elRect.top - vpRect.top + viewport.scrollTop
}

function getViewportOffsetTop(element: HTMLElement, viewport: HTMLElement): number {
  return element.getBoundingClientRect().top - viewport.getBoundingClientRect().top
}

function computeTargetScrollTop({
  align,
  element,
  padding,
  scrollMargin,
  viewport
}: {
  align: MessageScrollerScrollAlign
  element: HTMLElement
  padding: PaddingMetrics
  scrollMargin: number
  viewport: HTMLElement
}): number {
  const top = getElementScrollTop(element, viewport)
  const height = element.getBoundingClientRect().height
  if (align === 'center') {
    const inner = Math.max(0, viewport.clientHeight - padding.start - padding.end)
    return top - padding.start - (inner - height) / 2 - scrollMargin
  }
  if (align === 'end') {
    return top - viewport.clientHeight + height + padding.end + scrollMargin
  }
  if (align === 'nearest') {
    const bottom = top + height
    const viewTop = viewport.scrollTop + padding.start
    const viewBottom = viewport.scrollTop + viewport.clientHeight - padding.end
    if (top >= viewTop && bottom <= viewBottom) return viewport.scrollTop
    return top < viewTop
      ? top - padding.start - scrollMargin
      : bottom - viewport.clientHeight + padding.end + scrollMargin
  }
  return top - padding.start - scrollMargin
}

function getMaxScrollTop(viewport: HTMLElement): number {
  return Math.max(0, viewport.scrollHeight - viewport.clientHeight)
}

/** O(log N) binary search over flex-col children to locate the first visible message item. */
function findFirstVisibleMessage(
  content: HTMLElement,
  spacer: HTMLDivElement | null,
  viewport: HTMLElement
): PrependRestore | null {
  const children = content.children
  let len = children.length
  if (len > 0 && children[len - 1] === spacer) {
    len -= 1
  }
  if (len === 0) return null

  const vpRect = viewport.getBoundingClientRect()
  const vpTop = vpRect.top
  const vpBottom = vpRect.bottom

  let lo = 0
  let hi = len - 1
  let firstCandidate = len

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const el = children[mid]
    if (!(el instanceof HTMLElement) || el === spacer) {
      lo = mid + 1
      continue
    }
    const rect = el.getBoundingClientRect()
    if (rect.bottom > vpTop) {
      firstCandidate = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }

  for (let i = firstCandidate; i < len; i++) {
    const el = children[i]
    if (!(el instanceof HTMLElement) || el === spacer) continue
    const rect = el.getBoundingClientRect()
    if (rect.top >= vpBottom) break
    if (el.dataset.messageId && rect.bottom > vpTop) {
      return { element: el, viewportTop: rect.top - vpTop }
    }
  }
  return null
}

function computeVisibility({
  content,
  scrollMargin,
  scrollPreviousItemPeek,
  spacer,
  viewport,
  visibleMessageIds
}: {
  content: HTMLElement | null
  scrollMargin: number
  scrollPreviousItemPeek: number
  spacer: HTMLDivElement | null
  viewport: HTMLElement | null
  visibleMessageIds: ReadonlySet<string>
}): MessageScrollerVisibilityState {
  if (!content || !viewport) return INITIAL_VISIBILITY
  const vpRect = viewport.getBoundingClientRect()
  const topLine = vpRect.top + scrollMargin + scrollPreviousItemPeek
  const hasIO =
    'IntersectionObserver' in globalThis && globalThis.IntersectionObserver !== undefined
  const visible: string[] = []
  let currentAnchorId: string | null = null
  const children = content.children

  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (!(child instanceof HTMLElement) || child === spacer) continue
    const id = child.dataset.messageId
    if (!id) continue
    const isAnchor = child.dataset.scrollAnchor === 'true'
    const rect = isAnchor || !hasIO ? child.getBoundingClientRect() : null
    const isVisible =
      !hasIO && rect ? rect.bottom > topLine && rect.top < vpRect.bottom : visibleMessageIds.has(id)
    if (isVisible) visible.push(id)
    if (isAnchor && rect && rect.top <= topLine + EPSILON) {
      currentAnchorId = id
    }
  }

  return visible.length === 0 && currentAnchorId === null
    ? INITIAL_VISIBILITY
    : { currentAnchorId, visibleMessageIds: visible }
}

function inspectContentChildren(
  content: HTMLElement,
  spacer: HTMLDivElement | null
): ContentChildrenSummary {
  const children = content.children
  let count = 0
  let first: HTMLElement | null = null
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (!(child instanceof HTMLElement) || child === spacer) continue
    if (first === null) first = child
    count += 1
  }
  return { count, first }
}

function findAnchorFromIndex(
  content: HTMLElement,
  spacer: HTMLDivElement | null,
  startIndex: number
): AnchorScanResult {
  const children = content.children
  let itemIndex = 0
  let first: HTMLElement | null = null
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (!(child instanceof HTMLElement) || child === spacer) continue
    if (itemIndex >= startIndex && child.dataset.scrollAnchor === 'true') {
      if (first === null) first = child
      else return { first, multiple: true }
    }
    itemIndex += 1
  }
  return { first, multiple: false }
}

function findUnhandledAnchor(
  content: HTMLElement,
  spacer: HTMLDivElement | null,
  handled: WeakSet<HTMLElement>
): HTMLElement | null {
  const children = content.children
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (!(child instanceof HTMLElement) || child === spacer) continue
    if (child.dataset.scrollAnchor === 'true' && !handled.has(child)) return child
  }
  return null
}

function findLastAnchor(content: HTMLElement, spacer: HTMLDivElement | null): HTMLElement | null {
  const children = content.children
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]
    if (!(child instanceof HTMLElement) || child === spacer) continue
    if (child.dataset.scrollAnchor === 'true') return child
  }
  return null
}

function syncElementScrollAttrs(
  el: HTMLElement | null,
  scrollableAttr: string,
  autoscrolling: boolean
): void {
  if (!el) return
  const current = el.getAttribute('data-scrollable') ?? ''
  if (current !== scrollableAttr) {
    if (scrollableAttr) el.setAttribute('data-scrollable', scrollableAttr)
    else el.removeAttribute('data-scrollable')
  }
  if (el.hasAttribute('data-autoscrolling') !== autoscrolling) {
    el.toggleAttribute('data-autoscrolling', autoscrolling)
  }
}

type ScrollerEngineContextValue = {
  handleContentChange: () => void
  observeVisibility: () => void
  pendingDefaultScrollStore: SnapshotStore<boolean>
  preserveScrollOnPrependRef: React.RefObject<boolean>
  scheduleResize: () => void
  scrollToEnd: (options?: MessageScrollerScrollOptions) => boolean
  scrollToMessage: (messageId: string, options?: MessageScrollerScrollOptions) => boolean
  scrollToStart: (options?: MessageScrollerScrollOptions) => boolean
  setContentElement: (el: HTMLDivElement | null) => void
  setRootElement: (el: HTMLDivElement | null) => void
  setSpacerElement: (el: HTMLDivElement | null) => void
  setViewportElement: (el: HTMLDivElement | null) => void
  stateStore: SnapshotStore<MessageScrollerScrollable>
  syncAfterScroll: () => void
  unobserveVisibility: () => void
  userScrollIntent: () => void
  viewportRef: React.RefObject<HTMLDivElement | null>
  visibilityStore: SnapshotStore<MessageScrollerVisibilityState>
}

type RegisterMessageFn = (
  messageId: string,
  node: HTMLDivElement | null,
  prevNode: HTMLDivElement | null
) => void

const ScrollerEngineContext = React.createContext<ScrollerEngineContextValue | null>(null)
const RegisterMessageContext = React.createContext<RegisterMessageFn | null>(null)

function useScrollerEngine(): ScrollerEngineContextValue {
  const ctx = React.useContext(ScrollerEngineContext)
  if (!ctx) {
    throw new Error('useMessageScroller must be used within a MessageScroller.')
  }
  return ctx
}

function useRegisterMessage(): RegisterMessageFn {
  const fn = React.useContext(RegisterMessageContext)
  if (!fn) {
    throw new Error('MessageScrollerItem must be used within a MessageScroller.')
  }
  return fn
}

export function useMessageScroller() {
  const { scrollToEnd, scrollToMessage, scrollToStart } = useScrollerEngine()
  return React.useMemo(
    () => ({ scrollToEnd, scrollToMessage, scrollToStart }),
    [scrollToEnd, scrollToMessage, scrollToStart]
  )
}

export function useMessageScrollerScrollable(): MessageScrollerScrollable {
  const { stateStore } = useScrollerEngine()
  return React.useSyncExternalStore(
    stateStore.subscribe,
    stateStore.getSnapshot,
    stateStore.getSnapshot
  )
}

export function useMessageScrollerVisibility(): MessageScrollerVisibilityState {
  const { observeVisibility, unobserveVisibility, visibilityStore } = useScrollerEngine()
  const subscribe = React.useCallback(
    (listener: () => void) =>
      visibilityStore.subscribe(listener, observeVisibility, unobserveVisibility),
    [observeVisibility, unobserveVisibility, visibilityStore]
  )
  return React.useSyncExternalStore(
    subscribe,
    visibilityStore.getSnapshot,
    visibilityStore.getSnapshot
  )
}

function usePendingDefaultScroll(): boolean {
  const { pendingDefaultScrollStore } = useScrollerEngine()
  return React.useSyncExternalStore(
    pendingDefaultScrollStore.subscribe,
    pendingDefaultScrollStore.getSnapshot,
    pendingDefaultScrollStore.getSnapshot
  )
}

export function MessageScrollerProviderPrimitive({
  autoScroll = false,
  children,
  defaultScrollPosition = 'end',
  scrollEdgeThreshold = DEFAULT_SCROLL_EDGE_THRESHOLD,
  scrollPreviousItemPeek = DEFAULT_SCROLL_PREVIOUS_ITEM_PEEK,
  scrollMargin = DEFAULT_SCROLL_MARGIN
}: MessageScrollerProviderProps): React.JSX.Element {
  const [stores] = React.useState(() => ({
    pendingDefaultScrollStore: createSnapshotStore(
      defaultScrollPosition === 'end' || defaultScrollPosition === 'last-anchor',
      (a, b) => a === b
    ),
    stateStore: createSnapshotStore(INITIAL_SCROLLABLE, sameScrollable),
    visibilityStore: createSnapshotStore(INITIAL_VISIBILITY, sameVisibility)
  }))

  const { pendingDefaultScrollStore, stateStore, visibilityStore } = stores

  const autoScrollRef = React.useRef(autoScroll)
  const autoscrollingRef = React.useRef(false)
  const autoscrollingTimeoutRef = React.useRef<number | null>(null)
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const defaultScrollPositionRef = React.useRef(defaultScrollPosition)
  const defaultScrollPositionAppliedRef = React.useRef(false)
  const firstItemRef = React.useRef<HTMLElement | null>(null)
  const itemCountRef = React.useRef(0)
  const lastScrollTopRef = React.useRef(0)
  const messageElementsRef = React.useRef(new Map<string, HTMLDivElement>())
  const modeRef = React.useRef<ScrollerMode>(autoScroll ? 'following-bottom' : 'free-scrolling')
  const pendingScrollFrameRef = React.useRef<number | null>(null)
  const pendingScrollToMessageRef = React.useRef<PendingScrollToMessage | null>(null)
  const prependRestoreRef = React.useRef<PrependRestore | null>(null)
  const preserveScrollOnPrependRef = React.useRef(true)
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const scrollEdgeThresholdRef = React.useRef(scrollEdgeThreshold)
  const scrollMarginRef = React.useRef(scrollMargin)
  const scrollPreviousItemPeekRef = React.useRef(scrollPreviousItemPeek)
  const paddingRef = React.useRef<PaddingMetrics>(ZERO_PADDING)
  const spacerGapRef = React.useRef(0)
  const spacerHeightRef = React.useRef(0)
  const spacerRef = React.useRef<HTMLDivElement | null>(null)
  const stateFrameRef = React.useRef<number | null>(null)
  const stateFrameNeedsScrollExtrasRef = React.useRef(false)
  const resizeFrameRef = React.useRef<number | null>(null)
  const streamingTurnRef = React.useRef<HTMLElement | null>(null)
  const viewportRef = React.useRef<HTMLDivElement | null>(null)
  const visibilityFrameRef = React.useRef<number | null>(null)
  const visibilityObserverRef = React.useRef<IntersectionObserver | null>(null)
  const visibleMessageIdsRef = React.useRef(new Set<string>())
  const handledScrollAnchorsRef = React.useRef(new WeakSet<HTMLElement>())
  const lastAttrScrollableRef = React.useRef<string | null>(null)
  const lastAttrAutoscrollingRef = React.useRef<boolean | null>(null)

  React.useLayoutEffect(() => {
    autoScrollRef.current = autoScroll
    scrollEdgeThresholdRef.current = scrollEdgeThreshold
    scrollMarginRef.current = scrollMargin
    scrollPreviousItemPeekRef.current = scrollPreviousItemPeek
    if (defaultScrollPositionRef.current !== defaultScrollPosition) {
      defaultScrollPositionRef.current = defaultScrollPosition
      defaultScrollPositionAppliedRef.current = false
    }
  }, [autoScroll, defaultScrollPosition, scrollEdgeThreshold, scrollMargin, scrollPreviousItemPeek])

  const syncContentMetrics = React.useCallback(() => {
    const metrics = readContentMetrics(contentRef.current)
    paddingRef.current = metrics.padding
    spacerGapRef.current = metrics.gap
  }, [])

  const applyDataAttributes = React.useCallback(
    (scrollable: MessageScrollerScrollable, force = false) => {
      const scrollableAttr =
        scrollable.start && scrollable.end
          ? 'start end'
          : scrollable.start
            ? 'start'
            : scrollable.end
              ? 'end'
              : ''
      const autoscrolling = autoscrollingRef.current
      if (
        !force &&
        lastAttrScrollableRef.current === scrollableAttr &&
        lastAttrAutoscrollingRef.current === autoscrolling
      ) {
        return
      }
      lastAttrScrollableRef.current = scrollableAttr
      lastAttrAutoscrollingRef.current = autoscrolling
      syncElementScrollAttrs(rootRef.current, scrollableAttr, autoscrolling)
      syncElementScrollAttrs(viewportRef.current, scrollableAttr, autoscrolling)
    },
    []
  )

  const updateMode = React.useCallback((scrollable: MessageScrollerScrollable) => {
    const currentTop = viewportRef.current?.scrollTop ?? 0
    const scrolledUp = currentTop < lastScrollTopRef.current - EPSILON
    lastScrollTopRef.current = currentTop
    if (
      autoScrollRef.current &&
      !scrollable.end &&
      modeRef.current !== 'settling-jump' &&
      modeRef.current !== 'anchored-to-message'
    ) {
      modeRef.current = 'following-bottom'
    } else if (
      modeRef.current === 'following-bottom' &&
      scrollable.end &&
      scrolledUp &&
      !autoscrollingRef.current
    ) {
      modeRef.current = 'free-scrolling'
    }
  }, [])

  const commitScrollState = React.useCallback(() => {
    const raw = computeScrollable(
      contentRef.current,
      viewportRef.current,
      spacerHeightRef.current,
      scrollEdgeThresholdRef.current
    )
    updateMode(raw)
    const effective =
      modeRef.current === 'following-bottom' ? { start: raw.start, end: false } : raw
    applyDataAttributes(effective)
    stateStore.setSnapshot(effective)
  }, [applyDataAttributes, stateStore, updateMode])

  const scheduleVisibilitySync = React.useCallback(() => {
    if (!visibilityStore.hasListeners() || visibilityFrameRef.current !== null) return
    visibilityFrameRef.current = window.requestAnimationFrame(() => {
      visibilityFrameRef.current = null
      if (!visibilityStore.hasListeners()) return
      visibilityStore.setSnapshot(
        computeVisibility({
          content: contentRef.current,
          scrollMargin: scrollMarginRef.current,
          scrollPreviousItemPeek: scrollPreviousItemPeekRef.current,
          spacer: spacerRef.current,
          viewport: viewportRef.current,
          visibleMessageIds: visibleMessageIdsRef.current
        })
      )
    })
  }, [visibilityStore])

  const capturePrependRestore = React.useCallback(() => {
    if (!preserveScrollOnPrependRef.current || modeRef.current === 'following-bottom') {
      prependRestoreRef.current = null
      return
    }
    const content = contentRef.current
    const viewport = viewportRef.current
    if (!content || !viewport) {
      prependRestoreRef.current = null
      return
    }
    prependRestoreRef.current = findFirstVisibleMessage(content, spacerRef.current, viewport)
  }, [])

  const scheduleStateCommit = React.useCallback(() => {
    if (stateFrameRef.current !== null) return
    stateFrameRef.current = window.requestAnimationFrame(() => {
      stateFrameRef.current = null
      const runExtras = stateFrameNeedsScrollExtrasRef.current
      stateFrameNeedsScrollExtrasRef.current = false
      commitScrollState()
      if (runExtras) {
        scheduleVisibilitySync()
        capturePrependRestore()
      }
    })
  }, [capturePrependRestore, commitScrollState, scheduleVisibilitySync])

  const syncAfterScroll = React.useCallback(() => {
    stateFrameNeedsScrollExtrasRef.current = true
    scheduleStateCommit()
  }, [scheduleStateCommit])

  const setAutoscrolling = React.useCallback(
    (active: boolean) => {
      if (autoscrollingTimeoutRef.current !== null) {
        window.clearTimeout(autoscrollingTimeoutRef.current)
        autoscrollingTimeoutRef.current = null
      }
      if (autoscrollingRef.current !== active) {
        autoscrollingRef.current = active
        commitScrollState()
      }
      if (active) {
        autoscrollingTimeoutRef.current = window.setTimeout(() => {
          autoscrollingTimeoutRef.current = null
          autoscrollingRef.current = false
          commitScrollState()
        }, AUTOSCROLLING_TIMEOUT_MS)
      }
    },
    [commitScrollState]
  )

  const setSpacerHeight = React.useCallback((rawHeight: number) => {
    const spacer = spacerRef.current
    if (!spacer) return
    const next = Math.max(0, Math.ceil(rawHeight))
    if (spacerHeightRef.current === next) return
    spacerHeightRef.current = next
    spacer.hidden = next === 0
    spacer.style.height = `${next}px`
    spacer.style.marginTop = next > 0 ? `${-spacerGapRef.current}px` : ''
  }, [])

  const scrollToPosition = React.useCallback(
    (top: number, options: { behavior?: ScrollBehavior; autoscrolling?: boolean } = {}) => {
      const viewport = viewportRef.current
      if (!viewport) return
      const target = Math.max(0, top)
      if (Math.abs(viewport.scrollTop - target) <= EPSILON) {
        viewport.scrollTop = target
        commitScrollState()
        return
      }
      if (options.autoscrolling) setAutoscrolling(true)
      viewport.scrollTo({ top: target, behavior: options.behavior ?? 'auto' })
      scheduleStateCommit()
    },
    [commitScrollState, scheduleStateCommit, setAutoscrolling]
  )

  const scrollToStart = React.useCallback(
    ({ behavior = 'auto' }: MessageScrollerScrollOptions = {}) => {
      if (!viewportRef.current) return false
      setSpacerHeight(0)
      streamingTurnRef.current = null
      modeRef.current = 'free-scrolling'
      scrollToPosition(0, { behavior })
      scheduleVisibilitySync()
      return true
    },
    [scheduleVisibilitySync, scrollToPosition, setSpacerHeight]
  )

  const scrollToEnd = React.useCallback(
    ({ behavior = 'auto' }: MessageScrollerScrollOptions = {}) => {
      const viewport = viewportRef.current
      if (!viewport) return false
      setSpacerHeight(0)
      streamingTurnRef.current = null
      modeRef.current = autoScrollRef.current ? 'following-bottom' : 'free-scrolling'
      scrollToPosition(getMaxScrollTop(viewport), { autoscrolling: true, behavior })
      scheduleVisibilitySync()
      return true
    },
    [scheduleVisibilitySync, scrollToPosition, setSpacerHeight]
  )

  const scrollToElement = React.useCallback(
    (
      element: HTMLElement,
      {
        align = 'start',
        behavior = 'auto',
        scrollMargin: margin = scrollMarginRef.current
      }: MessageScrollerScrollOptions = {},
      { keepPreviousPeek = false }: { keepPreviousPeek?: boolean } = {}
    ) => {
      const content = contentRef.current
      const viewport = viewportRef.current
      if (!content || !viewport || !content.contains(element)) return false
      const targetTop = computeTargetScrollTop({
        align,
        element,
        padding: paddingRef.current,
        scrollMargin: keepPreviousPeek ? margin + scrollPreviousItemPeekRef.current : margin,
        viewport
      })
      const actualContentHeight = computeActualContentHeight(
        content,
        spacerRef.current,
        viewport,
        paddingRef.current,
        spacerHeightRef.current
      )
      setSpacerHeight(targetTop + viewport.clientHeight - actualContentHeight)
      prependRestoreRef.current = {
        element,
        viewportTop: getViewportOffsetTop(element, viewport)
      }
      modeRef.current = keepPreviousPeek ? 'anchored-to-message' : 'settling-jump'
      streamingTurnRef.current = keepPreviousPeek ? element : null
      scrollToPosition(targetTop, { behavior })
      scheduleVisibilitySync()
      return true
    },
    [scheduleVisibilitySync, scrollToPosition, setSpacerHeight]
  )

  const reanchorToAnchoredMessage = React.useCallback(() => {
    const target = streamingTurnRef.current
    if (!target || !target.isConnected || modeRef.current !== 'anchored-to-message') return false
    return scrollToElement(target, { align: 'start' }, { keepPreviousPeek: true })
  }, [scrollToElement])

  const markDefaultScrollApplied = React.useCallback(() => {
    defaultScrollPositionAppliedRef.current = true
    pendingDefaultScrollStore.setSnapshot(false)
  }, [pendingDefaultScrollStore])

  const scrollToMessage = React.useCallback(
    (messageId: string, options?: MessageScrollerScrollOptions) => {
      const target = messageElementsRef.current.get(messageId)
      if (target) {
        markDefaultScrollApplied()
        if (scrollToElement(target, options)) {
          pendingScrollToMessageRef.current = null
          return true
        }
        pendingScrollToMessageRef.current = { messageId, options }
        return true
      }
      if (itemCountRef.current === 0) {
        pendingScrollToMessageRef.current = { messageId, options }
        markDefaultScrollApplied()
        return true
      }
      return false
    },
    [markDefaultScrollApplied, scrollToElement]
  )

  const flushPendingScrollToMessage = React.useCallback(() => {
    const pending = pendingScrollToMessageRef.current
    if (!pending) return false
    const target = messageElementsRef.current.get(pending.messageId)
    if (!target || !scrollToElement(target, pending.options)) return false
    pendingScrollToMessageRef.current = null
    markDefaultScrollApplied()
    return true
  }, [markDefaultScrollApplied, scrollToElement])

  const restorePrependScroll = React.useCallback(() => {
    const restore = prependRestoreRef.current
    const viewport = viewportRef.current
    if (!restore || !viewport || !restore.element.isConnected) return false
    const delta = getViewportOffsetTop(restore.element, viewport) - restore.viewportTop
    if (Math.abs(delta) <= EPSILON) return false
    viewport.scrollTop += delta
    restore.viewportTop = getViewportOffsetTop(restore.element, viewport)
    scheduleStateCommit()
    scheduleVisibilitySync()
    return true
  }, [scheduleStateCommit, scheduleVisibilitySync])

  const schedulePendingScrollFlush = React.useCallback(() => {
    if (pendingScrollFrameRef.current !== null) return
    pendingScrollFrameRef.current = window.requestAnimationFrame(() => {
      pendingScrollFrameRef.current = null
      if (flushPendingScrollToMessage()) {
        capturePrependRestore()
      }
    })
  }, [capturePrependRestore, flushPendingScrollToMessage])

  const applyDefaultScrollPosition = React.useCallback(() => {
    if (
      !defaultScrollPosition ||
      defaultScrollPositionAppliedRef.current ||
      itemCountRef.current === 0
    ) {
      return false
    }
    let applied: boolean
    if (defaultScrollPosition === 'last-anchor') {
      const content = contentRef.current
      const viewport = viewportRef.current
      const lastAnchor = content && viewport ? findLastAnchor(content, spacerRef.current) : null
      if (!content || !viewport || !lastAnchor) {
        applied = scrollToEnd({ behavior: 'auto' })
      } else {
        const anchorTop = getElementScrollTop(lastAnchor, viewport)
        const totalHeight = computeActualContentHeight(
          content,
          spacerRef.current,
          viewport,
          paddingRef.current,
          spacerHeightRef.current
        )
        applied =
          totalHeight - anchorTop <= viewport.clientHeight
            ? scrollToEnd({ behavior: 'auto' })
            : scrollToElement(lastAnchor, { align: 'start' }, { keepPreviousPeek: true })
      }
    } else {
      applied =
        defaultScrollPosition === 'end'
          ? scrollToEnd({ behavior: 'auto' })
          : scrollToStart({ behavior: 'auto' })
    }
    if (applied) {
      markDefaultScrollApplied()
      return true
    }
    return false
  }, [defaultScrollPosition, markDefaultScrollApplied, scrollToElement, scrollToEnd, scrollToStart])

  const handleContentChange = React.useCallback(() => {
    const content = contentRef.current
    if (!content) return
    const { count: nextCount, first: nextFirst } = inspectContentChildren(
      content,
      spacerRef.current
    )
    const prevCount = itemCountRef.current
    const prevFirst = firstItemRef.current
    itemCountRef.current = nextCount
    firstItemRef.current = nextFirst

    const process = () => {
      if (flushPendingScrollToMessage()) return
      if (prevCount === 0) {
        if (applyDefaultScrollPosition()) return
        if (nextCount > 0 && autoScrollRef.current && scrollToEnd({ behavior: 'auto' })) return
        commitScrollState()
        scheduleVisibilitySync()
        return
      }
      if (
        preserveScrollOnPrependRef.current &&
        prevFirst &&
        prevFirst !== nextFirst &&
        content.contains(prevFirst)
      ) {
        restorePrependScroll()
        return
      }
      if (nextCount > prevCount) {
        const { first: newAnchor, multiple } = findAnchorFromIndex(
          content,
          spacerRef.current,
          prevCount
        )
        if (newAnchor) {
          if (autoScrollRef.current && modeRef.current === 'following-bottom' && multiple) {
            scrollToEnd({ behavior: 'auto' })
            return
          }
          scrollToElement(newAnchor, { align: 'start' }, { keepPreviousPeek: true })
          handledScrollAnchorsRef.current.add(newAnchor)
          return
        }
      }
      if (nextCount === prevCount) {
        const anchor = findUnhandledAnchor(
          content,
          spacerRef.current,
          handledScrollAnchorsRef.current
        )
        if (anchor) {
          scrollToElement(anchor, { align: 'start' }, { keepPreviousPeek: true })
          handledScrollAnchorsRef.current.add(anchor)
          return
        }
      }
      if (modeRef.current === 'following-bottom' && autoScrollRef.current) {
        scrollToEnd({ behavior: 'auto' })
      } else {
        commitScrollState()
        scheduleVisibilitySync()
      }
    }

    process()
    capturePrependRestore()
  }, [
    applyDefaultScrollPosition,
    capturePrependRestore,
    commitScrollState,
    flushPendingScrollToMessage,
    restorePrependScroll,
    scheduleVisibilitySync,
    scrollToElement,
    scrollToEnd
  ])

  const handleResize = React.useCallback(() => {
    syncContentMetrics()
    if (modeRef.current === 'following-bottom' && autoScrollRef.current) {
      scrollToEnd({ behavior: 'auto' })
      return
    }
    const prevSpacer = spacerHeightRef.current
    if (reanchorToAnchoredMessage()) {
      if (autoScrollRef.current && prevSpacer > 0 && spacerHeightRef.current === 0) {
        scrollToEnd({ behavior: 'auto' })
      }
      return
    }
    scheduleStateCommit()
    scheduleVisibilitySync()
  }, [
    reanchorToAnchoredMessage,
    scheduleStateCommit,
    scheduleVisibilitySync,
    scrollToEnd,
    syncContentMetrics
  ])

  const scheduleResize = React.useCallback(() => {
    if (resizeFrameRef.current !== null) return
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null
      handleResize()
    })
  }, [handleResize])

  const observeVisibility = React.useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport || !visibilityStore.hasListeners()) return
    if (!('IntersectionObserver' in globalThis) || globalThis.IntersectionObserver === undefined) {
      scheduleVisibilitySync()
      return
    }
    if (!visibilityObserverRef.current) {
      visibilityObserverRef.current = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const target = entry.target
            if (!(target instanceof HTMLElement)) continue
            const id = target.dataset.messageId
            if (!id) continue
            if (entry.isIntersecting) visibleMessageIdsRef.current.add(id)
            else visibleMessageIdsRef.current.delete(id)
          }
          scheduleVisibilitySync()
        },
        {
          root: viewport,
          rootMargin: `${-(scrollMarginRef.current + scrollPreviousItemPeekRef.current)}px 0px 0px 0px`,
          threshold: [0, 0.01, 0.5, 1]
        }
      )
    }
    messageElementsRef.current.forEach((node) => {
      visibilityObserverRef.current?.observe(node)
    })
    scheduleVisibilitySync()
  }, [scheduleVisibilitySync, visibilityStore])

  const unobserveVisibility = React.useCallback(() => {
    if (visibilityFrameRef.current !== null) {
      window.cancelAnimationFrame(visibilityFrameRef.current)
      visibilityFrameRef.current = null
    }
    visibilityObserverRef.current?.disconnect()
    visibilityObserverRef.current = null
    visibleMessageIdsRef.current.clear()
    visibilityStore.setSnapshot(INITIAL_VISIBILITY)
  }, [visibilityStore])

  const registerMessage = React.useCallback<RegisterMessageFn>(
    (messageId, node, prevNode) => {
      if (node) {
        messageElementsRef.current.set(messageId, node)
        visibilityObserverRef.current?.observe(node)
        scheduleVisibilitySync()
        if (pendingScrollToMessageRef.current?.messageId === messageId) {
          schedulePendingScrollFlush()
        }
        return
      }
      if (prevNode && messageElementsRef.current.get(messageId) === prevNode) {
        messageElementsRef.current.delete(messageId)
        visibleMessageIdsRef.current.delete(messageId)
        visibilityObserverRef.current?.unobserve(prevNode)
        scheduleVisibilitySync()
      }
    },
    [schedulePendingScrollFlush, scheduleVisibilitySync]
  )

  const userScrollIntent = React.useCallback(() => {
    if (
      modeRef.current === 'following-bottom' ||
      modeRef.current === 'anchored-to-message' ||
      modeRef.current === 'settling-jump'
    ) {
      streamingTurnRef.current = null
      modeRef.current = 'free-scrolling'
    }
  }, [])

  const setRootElement = React.useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node
      if (node) applyDataAttributes(stateStore.getSnapshot(), true)
    },
    [applyDataAttributes, stateStore]
  )

  const setViewportElement = React.useCallback(
    (node: HTMLDivElement | null) => {
      viewportRef.current = node
      if (node) applyDataAttributes(stateStore.getSnapshot(), true)
    },
    [applyDataAttributes, stateStore]
  )

  const setContentElement = React.useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node
      if (node) syncContentMetrics()
    },
    [syncContentMetrics]
  )

  const setSpacerElement = React.useCallback(
    (node: HTMLDivElement | null) => {
      spacerRef.current = node
      if (node) syncContentMetrics()
    },
    [syncContentMetrics]
  )

  React.useLayoutEffect(() => {
    if (!applyDefaultScrollPosition() && itemCountRef.current === 0) {
      pendingDefaultScrollStore.setSnapshot(false)
    }
  }, [applyDefaultScrollPosition, pendingDefaultScrollStore])

  React.useLayoutEffect(() => {
    if (autoScroll && modeRef.current === 'following-bottom' && itemCountRef.current > 0) {
      scrollToEnd({ behavior: 'auto' })
      return
    }
    commitScrollState()
  }, [autoScroll, commitScrollState, scrollToEnd])

  React.useEffect(() => {
    return () => {
      if (stateFrameRef.current !== null) {
        window.cancelAnimationFrame(stateFrameRef.current)
        stateFrameRef.current = null
      }
      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current)
        resizeFrameRef.current = null
      }
      if (visibilityFrameRef.current !== null) {
        window.cancelAnimationFrame(visibilityFrameRef.current)
        visibilityFrameRef.current = null
      }
      if (autoscrollingTimeoutRef.current !== null) {
        window.clearTimeout(autoscrollingTimeoutRef.current)
        autoscrollingTimeoutRef.current = null
      }
      if (pendingScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingScrollFrameRef.current)
        pendingScrollFrameRef.current = null
      }
      visibilityObserverRef.current?.disconnect()
      visibilityObserverRef.current = null
    }
  }, [])

  const contextValue = React.useMemo<ScrollerEngineContextValue>(
    () => ({
      handleContentChange,
      observeVisibility,
      pendingDefaultScrollStore,
      preserveScrollOnPrependRef,
      scheduleResize,
      scrollToEnd,
      scrollToMessage,
      scrollToStart,
      setContentElement,
      setRootElement,
      setSpacerElement,
      setViewportElement,
      stateStore,
      syncAfterScroll,
      unobserveVisibility,
      userScrollIntent,
      viewportRef,
      visibilityStore
    }),
    [
      handleContentChange,
      observeVisibility,
      pendingDefaultScrollStore,
      scheduleResize,
      scrollToEnd,
      scrollToMessage,
      scrollToStart,
      setContentElement,
      setRootElement,
      setSpacerElement,
      setViewportElement,
      stateStore,
      syncAfterScroll,
      unobserveVisibility,
      userScrollIntent,
      visibilityStore
    ]
  )

  return (
    <ScrollerEngineContext.Provider value={contextValue}>
      <RegisterMessageContext.Provider value={registerMessage}>
        {children}
      </RegisterMessageContext.Provider>
    </ScrollerEngineContext.Provider>
  )
}

export function MessageScrollerRootPrimitive({
  children,
  ref,
  ...props
}: MessageScrollerProps): React.JSX.Element {
  const { setRootElement } = useScrollerEngine()
  const pending = usePendingDefaultScroll()
  const mergedRef = React.useCallback(
    (node: HTMLDivElement | null) => mergeRefs(setRootElement, ref)(node),
    [ref, setRootElement]
  )
  return (
    <div ref={mergedRef} data-pending-scroll={pending ? '' : undefined} {...props}>
      {children}
    </div>
  )
}

export function MessageScrollerViewportPrimitive({
  'aria-label': ariaLabel,
  children,
  onKeyDown,
  onScroll,
  onTouchMove,
  onWheel,
  preserveScrollOnPrepend = true,
  ref,
  role,
  tabIndex,
  ...props
}: MessageScrollerViewportProps): React.JSX.Element {
  const {
    preserveScrollOnPrependRef,
    scheduleResize,
    setViewportElement,
    syncAfterScroll,
    userScrollIntent,
    viewportRef
  } = useScrollerEngine()
  const pending = usePendingDefaultScroll()

  React.useLayoutEffect(() => {
    preserveScrollOnPrependRef.current = preserveScrollOnPrepend
  }, [preserveScrollOnPrepend, preserveScrollOnPrependRef])

  const mergedRef = React.useCallback(
    (node: HTMLDivElement | null) => mergeRefs(setViewportElement, ref)(node),
    [ref, setViewportElement]
  )

  React.useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || !('ResizeObserver' in globalThis) || globalThis.ResizeObserver === undefined) {
      return
    }
    const observer = new ResizeObserver(scheduleResize)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [scheduleResize, viewportRef])

  return (
    <div
      ref={mergedRef}
      role={role ?? 'region'}
      aria-label={ariaLabel ?? 'Messages'}
      tabIndex={tabIndex ?? 0}
      data-pending-scroll={pending ? '' : undefined}
      onKeyDown={(event) => {
        if (SCROLL_INTENT_KEYS.has(event.key)) userScrollIntent()
        onKeyDown?.(event)
      }}
      onScroll={(event) => {
        syncAfterScroll()
        onScroll?.(event)
      }}
      onTouchMove={(event) => {
        userScrollIntent()
        onTouchMove?.(event)
      }}
      onWheel={(event) => {
        userScrollIntent()
        onWheel?.(event)
      }}
      {...props}
    >
      {children}
    </div>
  )
}

export function MessageScrollerContentPrimitive({
  'aria-relevant': ariaRelevant,
  children,
  ref,
  role,
  spacerClassName,
  ...props
}: MessageScrollerContentProps): React.JSX.Element {
  const { handleContentChange, scheduleResize, setContentElement, setSpacerElement } =
    useScrollerEngine()
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const mergedRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node
      return mergeRefs(setContentElement, ref)(node)
    },
    [ref, setContentElement]
  )

  React.useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    handleContentChange()
    if (!('MutationObserver' in globalThis) || globalThis.MutationObserver === undefined) {
      return
    }
    const observer = new MutationObserver(() => {
      handleContentChange()
    })
    observer.observe(content, { childList: true })
    return () => observer.disconnect()
  }, [handleContentChange])

  React.useEffect(() => {
    const content = contentRef.current
    if (!content || !('ResizeObserver' in globalThis) || globalThis.ResizeObserver === undefined) {
      return
    }
    const observer = new ResizeObserver(scheduleResize)
    observer.observe(content)
    return () => observer.disconnect()
  }, [scheduleResize])

  return (
    <div
      ref={mergedRef}
      role={role ?? 'log'}
      aria-relevant={ariaRelevant ?? 'additions'}
      {...props}
    >
      {children}
      <div
        ref={setSpacerElement}
        aria-hidden="true"
        data-message-scroller-spacer=""
        hidden
        className={spacerClassName}
      />
    </div>
  )
}

export function MessageScrollerItemPrimitive({
  messageId,
  ref,
  scrollAnchor = false,
  ...props
}: MessageScrollerItemProps): React.JSX.Element {
  const registerMessage = useRegisterMessage()
  const elementRef = React.useRef<HTMLDivElement | null>(null)
  const mergedRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      const prev = elementRef.current
      elementRef.current = node
      if (messageId) registerMessage(messageId, node, prev)
      if (ref instanceof Function) {
        return ref(node)
      }
      if (ref) {
        ref.current = node
      }
      return undefined
    },
    [messageId, ref, registerMessage]
  )

  return (
    <div
      ref={mergedRef}
      data-message-id={messageId}
      data-scroll-anchor={scrollAnchor ? 'true' : 'false'}
      {...props}
    />
  )
}

function chainButtonClicks(
  first?: React.MouseEventHandler<HTMLButtonElement>,
  second?: React.MouseEventHandler<HTMLButtonElement>
): React.MouseEventHandler<HTMLButtonElement> | undefined {
  if (!first) return second
  if (!second) return first
  return (event) => {
    first(event)
    if (!event.defaultPrevented) second(event)
  }
}

export function MessageScrollerButtonPrimitive({
  behavior = 'smooth',
  children,
  className,
  direction = 'end',
  onClick,
  ref,
  render,
  style,
  tabIndex,
  type = 'button',
  ...props
}: MessageScrollerButtonProps): React.ReactElement | null {
  const { scrollToEnd, scrollToStart, stateStore } = useScrollerEngine()

  const subscribe = React.useCallback(
    (listener: () => void) => stateStore.subscribe(listener),
    [stateStore]
  )
  const getSnapshot = React.useCallback(() => {
    const snap = stateStore.getSnapshot()
    return direction === 'start' ? snap.start : snap.end
  }, [direction, stateStore])

  const active = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const handleClick = React.useCallback<React.MouseEventHandler<HTMLButtonElement>>(
    (event) => {
      if (!active) return
      onClick?.(event)
      if (event.defaultPrevented) return
      event.currentTarget.blur()
      if (direction === 'start') scrollToStart({ behavior })
      else scrollToEnd({ behavior })
    },
    [active, behavior, direction, onClick, scrollToEnd, scrollToStart]
  )

  const renderRef = React.isValidElement(render) ? render.props.ref : undefined
  const mergedRef = useMergedRef<HTMLButtonElement>(ref, renderRef)
  const resolvedChildren = children ?? <span>Scroll to {direction}</span>

  const baseProps: Omit<React.ComponentPropsWithRef<'button'>, 'ref'> & {
    'data-active': 'true' | 'false'
    'data-direction': MessageScrollerButtonDirection
  } = {
    'data-active': active ? 'true' : 'false',
    'data-direction': direction,
    ...props,
    type,
    inert: !active,
    tabIndex: active ? tabIndex : -1,
    className,
    style,
    onClick: handleClick,
    children: resolvedChildren
  }

  if (!render) {
    return <button ref={ref} {...baseProps} />
  }

  if (render instanceof Function) {
    return render({ ...baseProps, ref: mergedRef }, { active, direction })
  }

  if (!React.isValidElement(render)) {
    return null
  }

  const renderProps = render.props
  const mergedClassName = [className, renderProps.className].filter(Boolean).join(' ')
  const mergedStyle = style || renderProps.style ? { ...style, ...renderProps.style } : undefined

  return React.cloneElement(render, {
    ...baseProps,
    ...renderProps,
    className: mergedClassName || undefined,
    style: mergedStyle,
    ref: mergedRef,
    onClick: chainButtonClicks(renderProps.onClick, handleClick),
    children: renderProps.children !== undefined ? renderProps.children : resolvedChildren
  })
}
