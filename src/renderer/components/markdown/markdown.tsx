import { cjk } from '@streamdown/cjk'
import * as React from 'react'
import {
  Block,
  type BlockProps,
  type Components,
  defaultRehypePlugins,
  type ExtraProps,
  parseMarkdownIntoBlocks,
  Streamdown
} from 'streamdown'

import 'katex/dist/katex.min.css'
import 'streamdown/styles.css'
import './markdown.css'

import { ChatCodeBlock } from './chat-code-block'
import { followFootnote, scopeFootnotes } from './markdown-footnotes'
import {
  createMarkdownMathParserCache,
  decodeMarkdownMath,
  prepareMarkdownMath,
  renderMarkdownMath
} from './markdown-math-parser'

type MarkdownProps = {
  isStreaming: boolean
  text: string
}

type MarkdownCodeProps = React.ComponentPropsWithoutRef<'code'> &
  ExtraProps & {
    'data-mico-fence-end'?: number | string
  }
type MarkdownElement = NonNullable<ExtraProps['node']>

const FencedCodeContext = React.createContext(false)
const OpenFenceEnd = React.createContext<number | null>(null)
const REMEND_OPTIONS = { katex: false }
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE_TRAIL_RE = /^[ \t\r]*$/
const REFERENCE_DEF_RE = /^ {0,3}\[[^\]]+\]:/

const MarkdownBlock = React.memo(function MarkdownBlock(props: BlockProps): React.JSX.Element {
  // Reference definitions keep several Markdown nodes in one parser block.
  // Only the code node reaching its unfinished tail can still receive text.
  const end = props.isIncomplete ? props.content.trimEnd().length : null
  return (
    <OpenFenceEnd.Provider value={end}>
      <Block {...props} />
    </OpenFenceEnd.Provider>
  )
})

function textFromChildren(children: React.ReactNode): string {
  return React.Children.toArray(children).map(String).join('')
}

const plugins = {
  cjk
}

// rehype-harden 1.1.12 rebuilds AST elements without `position`. Record the
// fenced code node's end offset after sanitization so streaming detection can
// still tell which fence reaches the block's open tail.
function preserveFenceEnd() {
  function visit(parent: Pick<MarkdownElement, 'children'>, inPre: boolean): void {
    for (const node of parent.children) {
      if (node.type !== 'element') continue
      if (inPre && node.tagName === 'code') {
        const offset = node.position?.end.offset
        if (offset !== undefined) node.properties.dataMicoFenceEnd = offset
      }
      visit(node, node.tagName === 'pre')
    }
  }
  return (root: Pick<MarkdownElement, 'children'>): void => visit(root, false)
}

const FENCE_REHYPE_PLUGINS: NonNullable<BlockProps['rehypePlugins']> = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.undoubleClobberPrefix,
  preserveFenceEnd,
  defaultRehypePlugins.harden
]

function MarkdownCode({
  children,
  className,
  'data-mico-fence-end': fenceEnd,
  node,
  ...props
}: MarkdownCodeProps): React.JSX.Element {
  const isFencedCode = React.useContext(FencedCodeContext)
  const end = React.useContext(OpenFenceEnd)
  const endOffset = fenceEnd !== undefined ? Number(fenceEnd) : node?.position?.end.offset
  const isStreaming = end !== null && endOffset !== undefined && endOffset >= end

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

const components: Partial<Components> = {
  pre: ({ children }) => <FencedCodeContext.Provider value>{children}</FencedCodeContext.Provider>,
  a: ({ children, node, ...props }) => {
    if (
      props.href?.startsWith('#') &&
      (node?.properties.dataFootnoteRef !== undefined ||
        node?.properties.dataFootnoteBackref !== undefined)
    ) {
      return (
        <a {...props} onClick={followFootnote} onAuxClick={(event) => event.preventDefault()}>
          {children}
        </a>
      )
    }
    const math = decodeMarkdownMath(textFromChildren(children))
    if (!math) return <a {...props}>{children}</a>
    if (math.draft) {
      return <span className="mico-math-draft">{math.formula}</span>
    }

    return (
      <span
        className={math.display ? 'mico-math mico-math--display' : 'mico-math'}
        dangerouslySetInnerHTML={{ __html: renderMarkdownMath(math.formula, math.display) }}
      />
    )
  },
  code: MarkdownCode
}

function hasReferenceDefinition(source: string): boolean {
  if (!source.includes(']:')) return false

  let fenceChar = ''
  let fenceLength = 0
  let lineStart = 0

  while (lineStart <= source.length) {
    const lineEnd = source.indexOf('\n', lineStart)
    const end = lineEnd === -1 ? source.length : lineEnd
    const line = source.slice(lineStart, end)

    if (fenceChar) {
      let indent = 0
      while (indent < 3 && line[indent] === ' ') indent += 1
      let count = 0
      while (line[indent + count] === fenceChar) count += 1
      if (count >= fenceLength && FENCE_CLOSE_TRAIL_RE.test(line.slice(indent + count))) {
        fenceChar = ''
        fenceLength = 0
      }
    } else {
      const fenceMatch = FENCE_OPEN_RE.exec(line)
      if (fenceMatch) {
        const marker = fenceMatch[1]
        const info = line.slice(fenceMatch[0].length)
        if (marker[0] === '~' || !info.includes('`')) {
          fenceChar = marker[0]
          fenceLength = marker.length
        }
      } else if (REFERENCE_DEF_RE.test(line)) {
        return true
      }
    }

    if (lineEnd === -1) break
    lineStart = lineEnd + 1
  }

  return false
}

// Reference definitions can resolve links in earlier paragraphs. In that case
// the Markdown parser needs the full document, including after streaming ends.
function splitMarkdown(source: string): string[] {
  return hasReferenceDefinition(source) ? [source] : parseMarkdownIntoBlocks(source)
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
  const scope = React.useId()
  // Keep scopeFootnotes stably mounted so adding `[^1]` mid-stream never flips
  // rehypePlugins identity and remounts preceding blocks.
  const rehypePlugins = React.useMemo<NonNullable<BlockProps['rehypePlugins']>>(
    () => [...FENCE_REHYPE_PLUGINS, [scopeFootnotes, scope]],
    [scope]
  )

  return (
    <div className="mico-markdown" data-streaming={isStreaming ? 'true' : 'false'}>
      {/* Per-word animation retains a wrapper for every streamed word and can exhaust renderer memory. */}
      <Streamdown
        BlockComponent={MarkdownBlock}
        caret="circle"
        components={components}
        isAnimating={isStreaming}
        mode={startedLive || isStreaming ? 'streaming' : 'static'}
        parseIncompleteMarkdown={isStreaming}
        parseMarkdownIntoBlocksFn={splitMarkdown}
        plugins={plugins}
        rehypePlugins={rehypePlugins}
        remend={REMEND_OPTIONS}
      >
        {source}
      </Streamdown>
    </div>
  )
})

export { Markdown }
