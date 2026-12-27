import * as React from 'react'

import { useReadingPreference } from '../../settings/appearances/reading-preferences'
import type { ComposerToken } from './draft/composer-draft-types'

type Props = {
  draft: string
  /** Hides the mirror so IME composition shows the native textarea glyphs. */
  hidden?: boolean
  tokens: readonly ComposerToken[]
  /**
   * The observed textarea element, held in state so this effect re-runs when
   * the element mounts. The mirror renders before the textarea sibling, so a
   * ref read inside the layout effect can still be null on remount and the
   * sync (and its ResizeObserver) would never be established.
   */
  textarea: HTMLTextAreaElement | null
}

const MIRRORED_TYPOGRAPHY_PROPERTIES = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant',
  'font-feature-settings',
  'font-variation-settings',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-indent',
  'text-transform',
  'direction',
  'white-space',
  'word-break',
  'overflow-wrap',
  'tab-size',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left'
] as const

type SyncedMirrorBox = {
  textarea: HTMLTextAreaElement | null
  mirror: HTMLDivElement | null
  width: number | null
  height: number | null
  styleHeight: string | null
  scrollTop: number | null
  scrollLeft: number | null
}

type SyncedTypographyCache = {
  mirror: HTMLDivElement | null
  values: Map<string, string>
  paddingX: number
  paddingY: number
}

function parseCssPx(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function syncMirrorScroll(
  textarea: HTMLTextAreaElement,
  mirror: HTMLDivElement,
  lastBox: SyncedMirrorBox
): void {
  const { scrollTop, scrollLeft } = textarea
  if (scrollTop !== lastBox.scrollTop) {
    mirror.scrollTop = scrollTop
    lastBox.scrollTop = scrollTop
  }
  if (scrollLeft !== lastBox.scrollLeft) {
    mirror.scrollLeft = scrollLeft
    lastBox.scrollLeft = scrollLeft
  }
}

function applyMirrorDimensions(
  mirror: HTMLDivElement,
  lastBox: SyncedMirrorBox,
  width: number,
  height: number
): void {
  if (width !== lastBox.width) {
    mirror.style.width = `${width}px`
    lastBox.width = width
  }
  if (height !== lastBox.height) {
    mirror.style.height = `${height}px`
    lastBox.height = height
  }
}

function syncMirrorBox(
  textarea: HTMLTextAreaElement,
  mirror: HTMLDivElement,
  lastBox: SyncedMirrorBox
): void {
  applyMirrorDimensions(mirror, lastBox, textarea.clientWidth, textarea.clientHeight)
  lastBox.styleHeight = textarea.style.height
  syncMirrorScroll(textarea, mirror, lastBox)
}

function syncMirrorTypography(
  textarea: HTMLTextAreaElement,
  mirror: HTMLDivElement,
  lastTypography: SyncedTypographyCache
): void {
  const style = window.getComputedStyle(textarea)
  const cachedValues = lastTypography.values
  // Use the actual control metrics, including responsive typography and
  // scrollbar width. Token spans must never add padding or change fonts.
  for (const property of MIRRORED_TYPOGRAPHY_PROPERTIES) {
    const value = style.getPropertyValue(property)
    if (cachedValues.get(property) !== value) {
      mirror.style.setProperty(property, value)
      cachedValues.set(property, value)
    }
  }
  lastTypography.paddingX =
    parseCssPx(cachedValues.get('padding-left') ?? '') +
    parseCssPx(cachedValues.get('padding-right') ?? '')
  lastTypography.paddingY =
    parseCssPx(cachedValues.get('padding-top') ?? '') +
    parseCssPx(cachedValues.get('padding-bottom') ?? '')
}

/**
 * Renders the visible text for the composer: the native textarea keeps focus,
 * the caret, and selection but paints its glyphs transparent, while this
 * mirror paints the identical layout with invocation tokens colored. During
 * IME composition the mirror hides and the textarea shows its native text so
 * composition underlines stay visible.
 */
const ComposerTokenHighlight = React.memo(function ComposerTokenHighlight({
  draft,
  hidden,
  tokens,
  textarea
}: Props): React.JSX.Element | null {
  const fontSize = useReadingPreference('fontSize')
  const interfaceFont = useReadingPreference('interfaceFont')
  const density = useReadingPreference('density')
  const mirrorRef = React.useRef<HTMLDivElement>(null)
  const lastBoxRef = React.useRef<SyncedMirrorBox>({
    textarea: null,
    mirror: null,
    width: null,
    height: null,
    styleHeight: null,
    scrollTop: null,
    scrollLeft: null
  })
  const lastTypographyRef = React.useRef<SyncedTypographyCache>({
    mirror: null,
    values: new Map(),
    paddingX: 0,
    paddingY: 0
  })

  React.useLayoutEffect(() => {
    const mirror = mirrorRef.current
    if (!textarea || !mirror) return

    const lastBox = lastBoxRef.current
    if (lastBox.textarea !== textarea || lastBox.mirror !== mirror) {
      lastBox.textarea = textarea
      lastBox.mirror = mirror
      lastBox.width = null
      lastBox.height = null
      lastBox.styleHeight = null
      lastBox.scrollTop = null
      lastBox.scrollLeft = null
    }

    const lastTypography = lastTypographyRef.current
    if (lastTypography.mirror !== mirror) {
      lastTypography.mirror = mirror
      lastTypography.values.clear()
      lastTypography.paddingX = 0
      lastTypography.paddingY = 0
    }

    syncMirrorTypography(textarea, mirror, lastTypography)
    syncMirrorBox(textarea, mirror, lastBox)

    const syncBoxFromResize = (entries: ResizeObserverEntry[]): void => {
      const entry = entries[entries.length - 1]
      if (entry && (entry.contentRect.width > 0 || entry.contentRect.height > 0)) {
        applyMirrorDimensions(
          mirror,
          lastBox,
          entry.contentRect.width + lastTypography.paddingX,
          entry.contentRect.height + lastTypography.paddingY
        )
        lastBox.styleHeight = textarea.style.height
        syncMirrorScroll(textarea, mirror, lastBox)
        return
      }
      syncMirrorBox(textarea, mirror, lastBox)
    }
    const syncScroll = (): void => {
      syncMirrorScroll(textarea, mirror, lastBox)
    }
    const observer = new ResizeObserver(syncBoxFromResize)
    observer.observe(textarea)
    textarea.addEventListener('scroll', syncScroll)
    return () => {
      observer.disconnect()
      textarea.removeEventListener('scroll', syncScroll)
    }
  }, [textarea])

  // Re-sync after root reading-preference layout effects commit updated CSS
  // variables so mirror metrics never drift when font or density preferences change.
  React.useEffect(() => {
    const mirror = mirrorRef.current
    if (!textarea || !mirror) return
    syncMirrorTypography(textarea, mirror, lastTypographyRef.current)
    syncMirrorBox(textarea, mirror, lastBoxRef.current)
  }, [textarea, fontSize, interfaceFont, density])

  React.useLayoutEffect(() => {
    const mirror = mirrorRef.current
    if (!textarea || !mirror) return
    const lastBox = lastBoxRef.current
    const styleHeight = textarea.style.height
    const heightChanged = styleHeight !== lastBox.styleHeight
    if (heightChanged) {
      lastBox.styleHeight = styleHeight
      const { clientHeight } = textarea
      if (clientHeight !== lastBox.height) {
        mirror.style.height = `${clientHeight}px`
        lastBox.height = clientHeight
      }
    }
    if (heightChanged || (lastBox.scrollTop ?? 0) > 0 || (lastBox.scrollLeft ?? 0) > 0) {
      syncMirrorScroll(textarea, mirror, lastBox)
    }
  }, [draft, textarea])

  const segments: Array<React.ReactNode> = []
  let cursor = 0
  for (const token of tokens) {
    if (token.start > cursor) segments.push(draft.slice(cursor, token.start))
    segments.push(
      <span
        key={token.start}
        data-token-kind={token.kind}
        data-token-state={token.state}
        className={
          token.state === 'damaged'
            ? 'text-destructive underline decoration-wavy underline-offset-2'
            : token.kind === 'paste'
              ? 'rounded-[3px] bg-brand-surface text-brand-ink'
              : 'text-brand-ink'
        }
      >
        {draft.slice(token.start, token.end)}
      </span>
    )
    cursor = token.end
  }
  if (cursor < draft.length) segments.push(draft.slice(cursor))
  // A textarea keeps the last empty line after a newline; an ordinary div
  // needs an invisible glyph there to preserve the same scrollable height.
  if (draft.endsWith('\n')) segments.push('​')

  return (
    <div
      ref={mirrorRef}
      aria-hidden="true"
      style={hidden ? { visibility: 'hidden' } : undefined}
      className="chat-composer__mirror chat-composer__typography pointer-events-none absolute left-0 top-0 z-0 box-border overflow-hidden select-none"
    >
      {segments}
    </div>
  )
})

export { ComposerTokenHighlight }
