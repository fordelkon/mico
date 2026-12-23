import * as React from 'react'

import { ChatCodeBlock } from '../../../markdown/chat-code-block'
import { useTraceScroll } from './use-trace-scroll'

const WriteToolTrace = React.memo(function WriteToolTrace({
  content,
  isTruncated,
  language,
  isStreaming = false,
  isDraft = false
}: {
  content: string
  isTruncated: boolean
  language: string
  /** Content received while the model is preparing the call is not committed yet. */
  isDraft?: boolean
  isStreaming?: boolean
}): React.JSX.Element {
  const followActive = isDraft && isStreaming
  const { contentRef, viewportRef, onScroll } = useTraceScroll(
    followActive,
    followActive ? content : undefined
  )
  return (
    <div
      aria-busy={isStreaming}
      className="tool-trace__detail overflow-hidden"
      data-state={isDraft ? 'draft' : 'complete'}
    >
      <ChatCodeBlock
        bodyAriaLabel="File preview"
        bodyClassName="tool-trace__content overflow-auto"
        bodyRef={viewportRef}
        bodyRole="region"
        bodyTabIndex={0}
        code={content}
        contentRef={contentRef}
        isStreaming={isStreaming}
        language={language}
        onBodyScroll={onScroll}
        outputLabel={isDraft ? 'Proposed file content' : 'File preview'}
      />
      {isTruncated ? (
        <p className="border-t border-border-hairline px-2.5 py-1.5 text-xs text-text-tertiary">
          Preview truncated.
        </p>
      ) : null}
    </div>
  )
})

export { WriteToolTrace }
