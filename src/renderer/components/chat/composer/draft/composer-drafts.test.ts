import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatDocumentPart } from '@mico/protocol'
import { chatComposerDrafts, composerDraftKey, useChatComposerDraft } from './composer-drafts'

const key = composerDraftKey('in-flight-draft')

afterEach(() => chatComposerDrafts.clearDraft(key))

describe('composer draft acceptance', () => {
  it('user switches branches when a rejected draft returns, then each branch keeps its own text', () => {
    const branch = composerDraftKey('in-flight-draft', 'side')
    const { result, rerender } = renderHook((id: string) => useChatComposerDraft(id), {
      initialProps: key
    })
    act(() => result.current[1].observe('Main branch'))
    rerender(branch)
    expect(result.current[0].text).toBe('')
    act(() => result.current[1].observe('Side branch'))
    const restore = chatComposerDrafts.captureDraftRecovery('in-flight-draft', 'side')
    act(() => chatComposerDrafts.clearDraft(branch))
    rerender(key)
    act(() => restore('in-flight-draft'))
    expect(result.current[0].text).toBe('Main branch')
    rerender(branch)
    expect(result.current[0].text).toBe('Side branch')
    act(() => chatComposerDrafts.clearDraft(branch))
  })

  it('user starts writing again when admission fails, then both drafts and attachments remain available', async () => {
    const document: ChatDocumentPart = { type: 'document', name: 'note.txt', text: 'original' }
    const { result } = renderHook(() => useChatComposerDraft(key))
    act(() => {
      result.current[1].observe('Original request')
      result.current[1].setDocuments([document])
    })
    const restore = chatComposerDrafts.captureDraftRecovery('in-flight-draft')
    await act(async () =>
      result.current[1].submit({
        canSend: true,
        hasSelectedModel: true,
        onSend: async () => true,
        resolveInvocation: () => undefined
      })
    )
    expect(result.current[0].text).toBe('')
    act(() => result.current[1].observe('Follow-up'))
    act(() => restore('in-flight-draft'))
    expect(result.current[0].text).toBe('Follow-up')
    act(() => result.current[1].switchDraft())
    expect(result.current[0]).toMatchObject({
      text: 'Original request',
      documents: [document],
      isSending: false
    })
    act(() => result.current[1].switchDraft())
    expect(result.current[0].text).toBe('Follow-up')
  })

  it('user edits the same draft during a send when it is accepted, then the new text stays', async () => {
    const { result } = renderHook(() => useChatComposerDraft(key))
    act(() => result.current[1].observe('submitted text'))
    const send = Promise.withResolvers<boolean>()
    const onSend = vi
      .fn<(content: { text: string; documents: ChatDocumentPart[] }) => Promise<boolean>>()
      .mockReturnValue(send.promise)
    let sending!: Promise<void>
    act(() => {
      sending = result.current[1].submit({
        canSend: true,
        hasSelectedModel: true,
        onSend,
        resolveInvocation: () => undefined
      })
    })
    act(() => result.current[1].observe('follow-up text'))
    await act(async () => {
      send.resolve(true)
      await sending
    })
    expect(onSend).toHaveBeenCalledWith({ text: 'submitted text', documents: [] })
    expect(result.current[0].text).toBe('follow-up text')
    expect(result.current[0].isSending).toBe(false)
  })

  it('user replaces attachments during a send when their content is equal, then the newer selection stays', async () => {
    const { result } = renderHook(() => useChatComposerDraft(key))
    const document: ChatDocumentPart = { type: 'document', name: 'note.txt', text: 'original' }
    act(() => result.current[1].setDocuments([document]))
    const send = Promise.withResolvers<boolean>()
    let sending!: Promise<void>
    act(() => {
      sending = result.current[1].submit({
        canSend: true,
        hasSelectedModel: true,
        onSend: () => send.promise,
        resolveInvocation: () => undefined
      })
    })
    act(() => result.current[1].setDocuments([{ ...document }]))
    await act(async () => {
      send.resolve(true)
      await sending
    })
    expect(result.current[0].documents).toEqual([document])
    expect(result.current[0].isSending).toBe(false)
  })

  it('user types in one composer when another draft exists, then unrelated draft subscribers do not rerender', () => {
    const otherKey = composerDraftKey('other-conversation')
    let otherRenders = 0
    const otherHook = renderHook(() => {
      otherRenders += 1
      return useChatComposerDraft(otherKey)
    })
    const activeHook = renderHook(() => useChatComposerDraft(key))
    expect(otherRenders).toBe(1)

    act(() => {
      activeHook.result.current[1].observe('typing fast in main composer')
      activeHook.result.current[1].observe('typing even faster')
    })

    expect(activeHook.result.current[0].text).toBe('typing even faster')
    expect(otherHook.result.current[0].text).toBe('')
    expect(otherRenders).toBe(1)
    act(() => chatComposerDrafts.clearDraft(otherKey))
  })
})
