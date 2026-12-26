import type { ChatToolTracePresentation } from '@mico/protocol'
import * as React from 'react'

import { BashToolTrace } from './bash-tool-trace'
import { EditToolTrace } from './edit-tool-trace'
import { getToolCodeLanguage, ToolCodePreview } from './tool-code-preview'
import type { ToolOutputDelta, ToolOutputStreamChunk } from './tool-trace'
import { WriteToolTrace } from './write-tool-trace'

function searchDetails(content: string): string {
  const lines = content.split('\n')
  return /^(Found \d+|No matches found\.|No entries at this offset\.)/.test(lines[0] ?? '')
    ? lines.slice(1).join('\n')
    : content
}

function normalizeBashContent(content: string): string {
  return content.trim() === '(no output)' ? '' : content
}

function extractBashErrorBody(errorText: string | undefined): string {
  if (!errorText) return ''
  const separator = errorText.indexOf('\n\n')
  if (separator < 0) return ''
  return normalizeBashContent(errorText.slice(separator + 2))
}

type ResolvedBashOutput = {
  chunks?: readonly ToolOutputStreamChunk[]
  output: string
  stderr?: string
}

function resolveBashOutput({
  errorText,
  isError,
  isStreaming,
  liveOutput,
  presentationContent
}: {
  errorText?: string
  isError: boolean
  isStreaming: boolean
  liveOutput?: ToolOutputDelta
  presentationContent: string
}): ResolvedBashOutput {
  const hasLive = Boolean(
    liveOutput && (liveOutput.stdout || liveOutput.stderr || liveOutput.chunks?.length)
  )
  if (isStreaming) {
    return {
      chunks: liveOutput?.chunks,
      output: liveOutput?.stdout ?? '',
      stderr: liveOutput?.stderr || undefined
    }
  }
  const normalizedContent = normalizeBashContent(presentationContent)
  if (normalizedContent) {
    return { output: normalizedContent }
  }
  if (isError) {
    const errorBody = extractBashErrorBody(errorText)
    if (errorBody && (!hasLive || errorBody.includes('[Output truncated'))) {
      return { output: errorBody }
    }
  }
  if (hasLive && liveOutput) {
    return {
      chunks: liveOutput.chunks,
      output: liveOutput.stdout,
      stderr: liveOutput.stderr || undefined
    }
  }
  return { output: '' }
}

function ToolTracePresentationView({
  command,
  errorText,
  isDraft = false,
  isError = false,
  isStreaming = false,
  liveOutput,
  path,
  presentation
}: {
  command?: string
  errorText?: string
  isDraft?: boolean
  isError?: boolean
  isStreaming?: boolean
  liveOutput?: ToolOutputDelta
  path?: string
  presentation: ChatToolTracePresentation
}): React.JSX.Element {
  if (presentation.type === 'edit')
    return (
      <EditToolTrace
        edits={presentation.edits}
        isDraft={isDraft}
        isStreaming={isStreaming}
        isTruncated={presentation.isTruncated}
        language={getToolCodeLanguage(path)}
      />
    )
  if (presentation.type === 'bash') {
    const bashOutput = resolveBashOutput({
      errorText,
      isError,
      isStreaming,
      liveOutput,
      presentationContent: presentation.content
    })
    return (
      <BashToolTrace
        chunks={bashOutput.chunks}
        command={command}
        isError={isError}
        isStreaming={isStreaming}
        output={bashOutput.output}
        stderr={bashOutput.stderr}
        isTruncated={presentation.isTruncated}
      />
    )
  }
  if (presentation.type === 'read')
    return (
      <ToolCodePreview
        content={presentation.content}
        label="File content"
        language={getToolCodeLanguage(path)}
      />
    )
  if (presentation.type === 'search')
    return (
      <ToolCodePreview
        content={searchDetails(presentation.content)}
        label="Search results"
        showLineNumbers={false}
      />
    )
  if (presentation.type === 'code-program')
    return (
      <ToolCodePreview
        content={presentation.content}
        isStreaming={isStreaming}
        label="Code Mode output"
        language="text"
        showLineNumbers={false}
      />
    )
  if (presentation.type === 'write')
    return (
      <WriteToolTrace
        content={liveOutput?.preview ?? presentation.content}
        isDraft={isDraft}
        isStreaming={isStreaming}
        isTruncated={presentation.isTruncated}
        language={getToolCodeLanguage(path)}
      />
    )
  return <></>
}

export { ToolTracePresentationView }
