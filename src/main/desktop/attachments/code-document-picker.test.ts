import type { ReadOptions } from 'node:fs'
import {
  CodeDocumentMaxNameLength,
  CodeDocumentMaxTextBytes,
  CodeDocumentsMaxTextBytes
} from '@mico/protocol'
import { describe, expect, it, vi } from 'vitest'

import { type CodeDocumentPickerDependencies, pickCodeDocuments } from './code-document-picker'

type TestWindow = { readonly id: string }

type FakeFileHandle = {
  close: () => Promise<void>
  read: (
    buffer: Uint8Array,
    offset?: number | ReadOptions | null,
    length?: number,
    position?: number
  ) => Promise<{ bytesRead: number; buffer: Uint8Array }>
}

function createFakeFileHandle(bytes: Uint8Array, maxChunkSize = bytes.byteLength) {
  const close = vi.fn<FakeFileHandle['close']>().mockResolvedValue(undefined)
  const read = vi.fn<FakeFileHandle['read']>(async (buffer, offset, length, position) => {
    const from = position ?? 0
    const chunk = bytes.subarray(from, from + Math.min(length ?? bytes.byteLength, maxChunkSize))
    buffer.set(chunk, Number(offset ?? 0))
    return { buffer, bytesRead: chunk.byteLength }
  })
  return { close, read }
}

function createDeps(
  overrides: Partial<CodeDocumentPickerDependencies<TestWindow>> = {}
): CodeDocumentPickerDependencies<TestWindow> {
  return {
    pickCodeDocuments: vi
      .fn<CodeDocumentPickerDependencies<TestWindow>['pickCodeDocuments']>()
      .mockResolvedValue({ canceled: true, filePaths: [] }),
    stat: vi
      .fn<CodeDocumentPickerDependencies<TestWindow>['stat']>()
      .mockResolvedValue({ size: 0 }),
    openFile: vi.fn<CodeDocumentPickerDependencies<TestWindow>['openFile']>(),
    ...overrides
  }
}

describe('pickCodeDocuments', () => {
  const testWindow: TestWindow = { id: 'picker-window' }

  it('user cancels or picker fails when selecting documents, then empty list resolves or user-friendly error throws', async () => {
    const cancelled = createDeps()
    await expect(pickCodeDocuments(testWindow, cancelled)).resolves.toEqual([])
    expect(cancelled.pickCodeDocuments).toHaveBeenCalledWith(testWindow)

    const failing = createDeps({
      pickCodeDocuments: vi
        .fn<CodeDocumentPickerDependencies<TestWindow>['pickCodeDocuments']>()
        .mockRejectedValue(new Error('dialog crashed'))
    })
    await expect(pickCodeDocuments(testWindow, failing)).rejects.toThrow(
      'Unable to open the document picker. Please try again.'
    )
  })

  it('user selects valid UTF-8 documents when reads return short chunks, then full text returns and handles close', async () => {
    const source = new TextEncoder().encode('export const greeting = "hello"\n')
    const handle = createFakeFileHandle(source, 5)
    const deps = createDeps({
      pickCodeDocuments: async () => ({ canceled: false, filePaths: ['/tmp/hello.ts'] }),
      stat: async () => ({ size: source.byteLength }),
      openFile: async () => handle
    })

    await expect(pickCodeDocuments(testWindow, deps)).resolves.toEqual([
      { type: 'document', name: 'hello.ts', text: 'export const greeting = "hello"\n' }
    ])
    expect(handle.close).toHaveBeenCalledOnce()
  })

  it('user picks an unsupported extension or overlong filename when attaching files, then policy rejects before inspecting disk', async () => {
    const stat = vi.fn<CodeDocumentPickerDependencies<TestWindow>['stat']>()
    const openFile = vi.fn<CodeDocumentPickerDependencies<TestWindow>['openFile']>()

    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: ['/tmp/bundle.zip'] }),
          stat,
          openFile
        })
      )
    ).rejects.toThrow('Only code and text documents can be attached.')

    const overlongName = `${'a'.repeat(CodeDocumentMaxNameLength - 2)}.ts`
    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: [`/tmp/${overlongName}`] }),
          stat,
          openFile
        })
      )
    ).rejects.toThrow(`"${overlongName}" is too long. Shorten or rename it and try again.`)

    expect(stat).not.toHaveBeenCalled()
    expect(openFile).not.toHaveBeenCalled()
  })

  it('user attaches a file exceeding 256 KiB when checked by stat or grown during read, then size limit rejects', async () => {
    const openFile = vi.fn<CodeDocumentPickerDependencies<TestWindow>['openFile']>()
    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: ['/tmp/huge.ts'] }),
          stat: async () => ({ size: CodeDocumentMaxTextBytes + 1 }),
          openFile
        })
      )
    ).rejects.toThrow('"huge.ts" is larger than 256 KiB. Choose a smaller file and try again.')
    expect(openFile).not.toHaveBeenCalled()

    const grownHandle = createFakeFileHandle(new Uint8Array(CodeDocumentMaxTextBytes + 1))
    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: ['/tmp/grown.ts'] }),
          stat: async () => ({ size: 128 }),
          openFile: async () => grownHandle
        })
      )
    ).rejects.toThrow('"grown.ts" is larger than 256 KiB. Choose a smaller file and try again.')
    expect(grownHandle.close).toHaveBeenCalledOnce()
  })

  it('user selects multiple files exceeding 1 MiB total when checked by stat or actual bytes, then batch limit rejects', async () => {
    const files = Array.from({ length: 5 }, (_, index) => `/tmp/chunk-${index}.ts`)
    const openFile = vi
      .fn<CodeDocumentPickerDependencies<TestWindow>['openFile']>()
      .mockImplementation(async () =>
        createFakeFileHandle(new Uint8Array(CodeDocumentMaxTextBytes))
      )

    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: files }),
          stat: async () => ({ size: CodeDocumentMaxTextBytes }),
          openFile
        })
      )
    ).rejects.toThrow(
      'Selected documents exceed the 1 MiB total limit. Choose fewer or smaller files and try again.'
    )
    expect(openFile).toHaveBeenCalledTimes(CodeDocumentsMaxTextBytes / CodeDocumentMaxTextBytes)
  })

  it('user picks an unreadable or non-UTF-8 file when reading disk, then actionable diagnostics are thrown', async () => {
    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: ['/tmp/missing.ts'] }),
          stat: async () => {
            throw new Error('ENOENT')
          }
        })
      )
    ).rejects.toThrow(
      'Unable to inspect "missing.ts". Check that the file still exists and try again.'
    )

    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: ['/tmp/locked.ts'] }),
          stat: async () => ({ size: 10 }),
          openFile: async () => {
            throw new Error('EACCES')
          }
        })
      )
    ).rejects.toThrow(
      'Unable to read "locked.ts". Check that the file is accessible and try again.'
    )

    const binaryHandle = createFakeFileHandle(Uint8Array.from([0xc3, 0x28]))
    await expect(
      pickCodeDocuments(
        testWindow,
        createDeps({
          pickCodeDocuments: async () => ({ canceled: false, filePaths: ['/tmp/binary.ts'] }),
          stat: async () => ({ size: 2 }),
          openFile: async () => binaryHandle
        })
      )
    ).rejects.toThrow(
      '"binary.ts" is not valid UTF-8 text. Choose a UTF-8 encoded file and try again.'
    )
    expect(binaryHandle.close).toHaveBeenCalledOnce()
  })
})
