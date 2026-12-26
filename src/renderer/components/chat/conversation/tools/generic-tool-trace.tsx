import * as React from 'react'

import { ChatCodeBlock } from '../../../markdown/chat-code-block'
import { decodeJsonValue, isJsonString } from './json-decode'

type FormattedToolPayload = { language: 'json' | 'text'; text: string }

function formatGenericToolPayload<T>(payload: T): FormattedToolPayload | null {
  const decoded = decodeJsonValue(payload)
  if (decoded === undefined || decoded === null) return null
  if (isJsonString(decoded)) {
    return decoded.length > 0 ? { language: 'text', text: decoded } : null
  }
  const text = JSON.stringify(decoded, null, 2)
  return text ? { language: 'json', text } : null
}

function GenericToolTrace({
  input,
  output
}: {
  input: FormattedToolPayload | null
  output: FormattedToolPayload | null
}): React.JSX.Element {
  if (!input && !output) {
    return <div className="tool-trace__detail px-3 py-2 text-xs text-text-tertiary">No output</div>
  }

  return (
    <div className="tool-trace__detail overflow-hidden">
      {input ? (
        <div
          className="border-b border-border-hairline last:border-b-0"
          role="log"
          aria-label="Tool input"
        >
          <ChatCodeBlock
            bodyClassName="tool-trace__content overflow-auto"
            code={input.text}
            isStreaming={false}
            language={input.language}
            outputLabel="Input"
            showLineNumbers={false}
          />
        </div>
      ) : null}
      {output ? (
        <div role="log" aria-label="Tool output">
          <ChatCodeBlock
            bodyClassName="tool-trace__content overflow-auto"
            code={output.text}
            isStreaming={false}
            language={output.language}
            outputLabel="Output"
            showLineNumbers={false}
          />
        </div>
      ) : null}
    </div>
  )
}

export { type FormattedToolPayload, formatGenericToolPayload, GenericToolTrace }
