import * as React from 'react'

import { ChatCodeBlock } from '../../../markdown/chat-code-block'

function getToolCodeLanguage(path?: string): string {
  const extension = path?.split('/').at(-1)?.split('.').at(-1)?.toLowerCase()
  if (!extension) return 'text'
  return (
    {
      cjs: 'js',
      cts: 'ts',
      mjs: 'js',
      mts: 'ts',
      yml: 'yaml',
      zsh: 'bash'
    }[extension] ?? extension
  )
}

function ToolCodePreview({
  bare = false,
  content,
  isStreaming = false,
  language = 'text',
  label,
  showLineNumbers = true
}: {
  bare?: boolean
  content: string
  isStreaming?: boolean
  language?: string
  label: string
  showLineNumbers?: boolean
}): React.JSX.Element {
  const codeBlock = (
    <ChatCodeBlock
      bodyAriaLabel={label}
      bodyAriaLive="off"
      bodyClassName={
        bare
          ? 'overflow-x-auto overscroll-x-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
          : 'tool-trace__content overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
      }
      bodyRole="log"
      bodyTabIndex={0}
      code={content}
      isStreaming={isStreaming}
      language={language}
      outputLabel={label}
      showLineNumbers={showLineNumbers}
    />
  )

  if (bare) return codeBlock

  return <div className="tool-trace__detail overflow-hidden">{codeBlock}</div>
}

export { getToolCodeLanguage, ToolCodePreview }
