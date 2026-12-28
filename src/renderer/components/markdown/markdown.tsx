import { cjk } from '@streamdown/cjk'
import * as React from 'react'
import {
  type BlockProps,
  type Components,
  defaultComponents,
  defaultRehypePlugins,
  type ExtraProps,
  Streamdown,
  useIsCodeFenceIncomplete
} from 'streamdown/core'

import 'streamdown/styles.css'
import './markdown.css'

import { ChatCodeBlock } from './chat-code-block'
import {
  followFootnote,
  scopeFootnoteHref,
  scopeFootnoteId,
  scopeFootnoteTargetId
} from './markdown-footnotes'
import {
  createMarkdownMathParserCache,
  decodeMarkdownMath,
  isMarkdownMathRendererLoaded,
  loadMarkdownMathRenderer,
  MATH_LINK_HREF,
  prepareMarkdownMath,
  renderMarkdownMath
} from './markdown-math-parser'

type MarkdownProps = {
  isStreaming: boolean
  text: string
}

type MarkdownCodeProps = React.ComponentPropsWithoutRef<'code'> &
  ExtraProps & {
    'data-mico-fence-at-tail'?: string
  }
type MarkdownAnchorProps = React.ComponentPropsWithoutRef<'a'> & ExtraProps
type MarkdownSectionProps = React.ComponentPropsWithoutRef<'section'> &
  ExtraProps & {
    'data-footnotes'?: string
  }
type MarkdownHeading2Props = React.ComponentPropsWithoutRef<'h2'> & ExtraProps
type MarkdownListItemProps = React.ComponentPropsWithoutRef<'li'> & ExtraProps
type MarkdownElement = NonNullable<ExtraProps['node']>
type FenceSourceFile = {
  value?: string | Uint8Array
}

const FencedCodeContext = React.createContext(false)
const FootnoteScopeContext = React.createContext('')
const InFootnotesContext = React.createContext(false)
const REMEND_OPTIONS = { katex: false }

// Streamdown's block splitter only recognizes ASCII footnote labels. Keep
// definitions with their references and retain incremental parsing elsewhere.
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^[^\]\r\n]+\]:/m

function singleMarkdownBlock(source: string): string[] {
  return [source]
}

const DefaultSection = defaultComponents.section
const DefaultH2 = defaultComponents.h2
const DefaultLi = defaultComponents.li

function textFromChildren(children: React.ReactNode): string {
  return React.Children.toArray(children).map(String).join('')
}

function preventAuxClick(event: React.MouseEvent<HTMLAnchorElement>): void {
  event.preventDefault()
}

const plugins = {
  cjk
}

// rehype-harden rebuilds AST elements without `position`. Record whether a
// fenced code node reaches the block's trailing end so streaming detection can
// tell which fence is still open when multiple fences share one block.
function preserveFenceEnd() {
  function visit(
    parent: Pick<MarkdownElement, 'children'>,
    inPre: boolean,
    blockEnd: number | null
  ): void {
    for (const node of parent.children) {
      if (node.type !== 'element') continue
      if (inPre && node.tagName === 'code') {
        const offset = node.position?.end.offset
        if (offset !== undefined && blockEnd !== null && offset >= blockEnd) {
          node.properties.dataMicoFenceAtTail = 'true'
        }
      }
      visit(node, node.tagName === 'pre', blockEnd)
    }
  }
  return (root: Pick<MarkdownElement, 'children'>, file?: FenceSourceFile): void => {
    const value = file?.value
    const blockEnd =
      value !== undefined && !(value instanceof Uint8Array) ? value.trimEnd().length : null
    visit(root, false, blockEnd)
  }
}

const FENCE_REHYPE_PLUGINS: NonNullable<BlockProps['rehypePlugins']> = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.undoubleClobberPrefix,
  preserveFenceEnd,
  defaultRehypePlugins.harden
]

const MarkdownMath = React.memo(function MarkdownMath({
  display,
  formula
}: {
  display: boolean
  formula: string
}): React.JSX.Element {
  const [, setReady] = React.useState(isMarkdownMathRendererLoaded)
  const html = renderMarkdownMath(formula, display)

  React.useEffect(() => {
    if (html !== null) return
    let active = true
    void loadMarkdownMathRenderer()
      .then(() => {
        if (active) setReady(true)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [html])

  const className = display ? 'mico-math mico-math--display' : 'mico-math'
  if (html === null) {
    return <span className={className}>{formula}</span>
  }
  return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />
})

function MarkdownCode({
  children,
  className,
  'data-mico-fence-at-tail': fenceAtTail,
  node: _node,
  ...props
}: MarkdownCodeProps): React.JSX.Element {
  const isFencedCode = React.useContext(FencedCodeContext)
  const blockIncomplete = useIsCodeFenceIncomplete()
  const isStreaming = blockIncomplete && fenceAtTail === 'true'

  if (!isFencedCode) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    )
  }

  const language = className?.match(/language-([^\s]+)/)?.[1]

  return (
    <ChatCodeBlock
      code={textFromChildren(children).replace(/\n$/, '')}
      isStreaming={isStreaming}
      language={language}
    />
  )
}

function MarkdownPre({
  children
}: React.ComponentPropsWithoutRef<'pre'> & ExtraProps): React.JSX.Element {
  return <FencedCodeContext.Provider value>{children}</FencedCodeContext.Provider>
}

function MarkdownSection({ id, node, ...props }: MarkdownSectionProps): React.JSX.Element {
  const scope = React.useContext(FootnoteScopeContext)
  const inFootnotes = React.useContext(InFootnotesContext)
  const isFootnotes =
    node?.properties.dataFootnotes !== undefined || props['data-footnotes'] !== undefined
  const scopedId = inFootnotes && scope && id ? scopeFootnoteId(scope, id) : id
  const rendered = DefaultSection ? (
    <DefaultSection {...props} id={scopedId} node={node} />
  ) : (
    <section {...props} id={scopedId} />
  )
  if (!isFootnotes) return rendered
  return <InFootnotesContext.Provider value>{rendered}</InFootnotesContext.Provider>
}

function MarkdownH2({ id, node, ...props }: MarkdownHeading2Props): React.JSX.Element {
  const scope = React.useContext(FootnoteScopeContext)
  const inFootnotes = React.useContext(InFootnotesContext)
  const scopedId = inFootnotes && scope && id ? scopeFootnoteId(scope, id) : id
  return DefaultH2 ? (
    <DefaultH2 {...props} id={scopedId} node={node} />
  ) : (
    <h2 {...props} id={scopedId} />
  )
}

function MarkdownLi({ id, node, tabIndex, ...props }: MarkdownListItemProps): React.JSX.Element {
  const scope = React.useContext(FootnoteScopeContext)
  const inFootnotes = React.useContext(InFootnotesContext)
  const isScopedFootnoteItem = Boolean(inFootnotes && scope && id)
  const scopedId = isScopedFootnoteItem && id ? scopeFootnoteId(scope, id) : id
  const scopedTabIndex = isScopedFootnoteItem ? (tabIndex ?? -1) : tabIndex
  return DefaultLi ? (
    <DefaultLi {...props} id={scopedId} node={node} tabIndex={scopedTabIndex} />
  ) : (
    <li {...props} id={scopedId} tabIndex={scopedTabIndex} />
  )
}

function MarkdownLink({
  'aria-describedby': ariaDescribedBy,
  children,
  href,
  id,
  node,
  target,
  ...props
}: MarkdownAnchorProps): React.JSX.Element {
  const scope = React.useContext(FootnoteScopeContext)
  const inFootnotes = React.useContext(InFootnotesContext)

  if (href === MATH_LINK_HREF) {
    const math = decodeMarkdownMath(textFromChildren(children))
    if (math) {
      if (math.draft) {
        return <span className="mico-math-draft">{math.formula}</span>
      }
      return <MarkdownMath display={math.display} formula={math.formula} />
    }
  }

  const isFootnoteRef = node?.properties.dataFootnoteRef !== undefined
  const isFootnoteBackref = node?.properties.dataFootnoteBackref !== undefined
  const scopedId = (isFootnoteRef || inFootnotes) && scope && id ? scopeFootnoteId(scope, id) : id

  if (isFootnoteRef || isFootnoteBackref) {
    const isFragment = Boolean(href?.startsWith('#'))
    const scopedHref = href && scope && isFragment ? scopeFootnoteHref(scope, href) : href
    const scopedDescribedBy =
      isFootnoteRef && scope ? scopeFootnoteTargetId(scope, 'footnote-label') : ariaDescribedBy

    if (isFragment) {
      return (
        <a
          {...props}
          aria-describedby={scopedDescribedBy}
          href={scopedHref}
          id={scopedId}
          onAuxClick={preventAuxClick}
          onClick={followFootnote}
        >
          {children}
        </a>
      )
    }

    return (
      <a
        {...props}
        aria-describedby={scopedDescribedBy}
        href={scopedHref}
        id={scopedId}
        target={target}
      >
        {children}
      </a>
    )
  }

  return (
    <a {...props} aria-describedby={ariaDescribedBy} href={href} id={scopedId} target={target}>
      {children}
    </a>
  )
}

const components: Partial<Components> = {
  pre: MarkdownPre,
  section: MarkdownSection,
  h2: MarkdownH2,
  li: MarkdownLi,
  a: MarkdownLink,
  code: MarkdownCode
}

const Markdown = React.memo(function Markdown({
  isStreaming,
  text
}: MarkdownProps): React.JSX.Element {
  const [cache] = React.useState(createMarkdownMathParserCache)
  const source = React.useMemo(
    () => prepareMarkdownMath(text, cache, { isStreaming }),
    [cache, isStreaming, text]
  )
  const [startedLive] = React.useState(isStreaming)
  const streamingMode = startedLive || isStreaming
  const hasFootnotes = streamingMode && source.includes('[^') && FOOTNOTE_DEFINITION.test(source)
  const scope = React.useId()

  return (
    <div className="mico-markdown" data-streaming={isStreaming ? 'true' : 'false'}>
      <FootnoteScopeContext.Provider value={scope}>
        {/* Per-word animation retains a wrapper for every streamed word and can exhaust renderer memory. */}
        <Streamdown
          caret="circle"
          components={components}
          isAnimating={isStreaming}
          mode={streamingMode ? 'streaming' : 'static'}
          parseIncompleteMarkdown={isStreaming}
          parseMarkdownIntoBlocksFn={hasFootnotes ? singleMarkdownBlock : undefined}
          plugins={plugins}
          rehypePlugins={FENCE_REHYPE_PLUGINS}
          remend={REMEND_OPTIONS}
        >
          {source}
        </Streamdown>
      </FootnoteScopeContext.Provider>
    </div>
  )
})

export { Markdown }
