import type { MouseEvent } from 'react'
import type { ExtraProps } from 'streamdown/core'

type MarkdownElement = NonNullable<ExtraProps['node']>
type FootnoteSourceFile = {
  value?: string | Uint8Array
}
const SANITIZED_ID_PREFIX = 'user-content-'

function scopeFootnoteId(scope: string, id: string): string {
  return `${scope}-${id}`
}

function scopeFootnoteTargetId(scope: string, fragment: string): string {
  return `${scope}-${fragment.startsWith(SANITIZED_ID_PREFIX) ? fragment : `${SANITIZED_ID_PREFIX}${fragment}`}`
}

function scopeFootnoteHref(scope: string, href: string): string {
  return href.startsWith('#') ? `#${scopeFootnoteTargetId(scope, href.slice(1))}` : href
}

// The default sanitizer prefixes IDs but leaves fragment URLs and ARIA ID
// references untouched. Work after sanitization, keeping a namespace per reply.
function scopeFootnotes(scope: string) {
  function visit(parent: Pick<MarkdownElement, 'children'>, inFootnotes: boolean): void {
    for (const node of parent.children) {
      if (node.type !== 'element') continue
      const props = node.properties
      const ref = props.dataFootnoteRef !== undefined
      if ((ref || inFootnotes) && props.id) {
        props.id = scopeFootnoteId(scope, String(props.id))
        if (node.tagName === 'li') props.tabIndex = -1
      }
      if (ref || props.dataFootnoteBackref !== undefined) {
        const href = String(props.href ?? '')
        if (href.startsWith('#')) {
          props.href = scopeFootnoteHref(scope, href)
          delete props.target
        }
        if (ref) props.ariaDescribedBy = [scopeFootnoteTargetId(scope, 'footnote-label')]
      }
      visit(node, inFootnotes || props.dataFootnotes !== undefined)
    }
  }
  return (root: Pick<MarkdownElement, 'children'>, file?: FootnoteSourceFile): void => {
    const value = file?.value
    if (value !== undefined && !(value instanceof Uint8Array) && !value.includes('[^')) return
    visit(root, false)
  }
}

function followFootnote(event: MouseEvent<HTMLAnchorElement>): void {
  event.preventDefault()
  const link = event.currentTarget
  const fragment = link.hash.slice(1)
  const target = link.ownerDocument.getElementById(fragment)
  if (!target || !link.closest('.mico-markdown')?.contains(target)) return
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'start', behavior: 'instant' })
}

export { followFootnote, scopeFootnoteHref, scopeFootnoteId, scopeFootnotes, scopeFootnoteTargetId }
