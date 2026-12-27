import type { ChatDocumentPart } from '@mico/protocol'
import { stubWindowApi } from '@renderer/test/window-api'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ComposerAttachmentList, ComposerAttachments } from './composer-attachments'

const pickCodeDocuments = vi.fn<() => Promise<ChatDocumentPart[]>>()

beforeEach(() => {
  pickCodeDocuments.mockReset().mockResolvedValue([])
  stubWindowApi({ attachments: { pickCodeDocuments } })
})

function AttachmentHarness({ initial = [] }: { initial?: ChatDocumentPart[] }): React.JSX.Element {
  const [documents, setDocuments] = React.useState(initial)
  const [error, setError] = React.useState<string | null>(null)
  return (
    <>
      <ComposerAttachmentList documents={documents} onDocumentsChange={setDocuments} />
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <ComposerAttachments
        documents={documents}
        onDocumentsChange={setDocuments}
        onErrorChange={setError}
      />
    </>
  )
}

async function attachFiles(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Add attachment' }))
}

describe('ComposerAttachments', () => {
  it('user sees file names and UTF-8 byte sizes in titles when attaching, then a remove control appears', async () => {
    const user = userEvent.setup()
    pickCodeDocuments.mockResolvedValue([{ type: 'document', name: 'index.ts', text: '你好' }])
    render(<AttachmentHarness />)

    await attachFiles(user)

    expect(await screen.findByText('index.ts')).toBeVisible()
    expect(screen.getByText('index.ts')).toHaveAttribute('title', 'index.ts (6 B)')
    expect(screen.getByText('6 B')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Remove index.ts' })).toBeVisible()
  })

  it('user attaches a larger file when drafting, then its size formats in kilobytes', async () => {
    const user = userEvent.setup()
    pickCodeDocuments.mockResolvedValue([
      { type: 'document', name: 'bundle.ts', text: 'a'.repeat(1_536) }
    ])
    render(<AttachmentHarness />)

    await attachFiles(user)

    expect(await screen.findByText('bundle.ts')).toBeVisible()
    expect(screen.getByText('bundle.ts')).toHaveAttribute('title', 'bundle.ts (1.5 KB)')
    expect(screen.getByText('1.5 KB')).toBeVisible()
  })

  it('user removes just one duplicate when names are identical, then the other stays listed', async () => {
    const user = userEvent.setup()
    render(
      <AttachmentHarness
        initial={[
          { type: 'document', name: 'index.ts', text: 'a' },
          { type: 'document', name: 'index.ts', text: 'different' }
        ]}
      />
    )

    await user.click(screen.getAllByRole('button', { name: 'Remove index.ts' })[0])

    expect(screen.getAllByText('index.ts')).toHaveLength(1)
    expect(screen.getByText('index.ts')).toHaveAttribute('title', 'index.ts (9 B)')
    expect(screen.queryByTitle('index.ts (1 B)')).toBeNull()
  })

  it('user keeps attachments when the picker is cancelled, then no error alert appears', async () => {
    const user = userEvent.setup()
    render(<AttachmentHarness initial={[{ type: 'document', name: 'keep.txt', text: 'keep' }]} />)

    await attachFiles(user)

    expect(screen.getByText('keep.txt')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('user sees a picker error when a selection fails, then another selection clears it', async () => {
    const user = userEvent.setup()
    pickCodeDocuments.mockRejectedValueOnce(
      new Error('Cannot attach image.png: unsupported file type. Choose a code or text file.')
    )
    render(<AttachmentHarness />)

    await attachFiles(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Cannot attach image.png: unsupported file type. Choose a code or text file.'
    )
    pickCodeDocuments.mockResolvedValueOnce([{ type: 'document', name: 'valid.txt', text: 'ok' }])
    await attachFiles(user)
    expect(await screen.findByText('valid.txt')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('user sees a batch rejected when it exceeds the byte limit, then existing attachments remain', async () => {
    const user = userEvent.setup()
    render(
      <AttachmentHarness
        initial={Array.from({ length: 4 }, (_, index) => ({
          type: 'document',
          name: `${index}.txt`,
          text: 'a'.repeat(256 * 1024)
        }))}
      />
    )
    pickCodeDocuments.mockResolvedValue([{ type: 'document', name: 'extra.txt', text: 'a' }])

    await attachFiles(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(/1 MB/)
    expect(screen.queryByText('extra.txt')).toBeNull()
    expect(screen.getByText('0.txt')).toBeVisible()
  })

  it('user cannot reopen the picker when a selection is pending, then the control re-enables', async () => {
    const user = userEvent.setup()
    let resolvePicker: (documents: ChatDocumentPart[]) => void = () => undefined
    pickCodeDocuments.mockReturnValue(
      new Promise((resolve) => {
        resolvePicker = resolve
      })
    )
    render(<AttachmentHarness />)

    await attachFiles(user)
    expect(screen.getByRole('button', { name: 'Add attachment' })).toBeDisabled()
    resolvePicker([])
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add attachment' })).toBeEnabled()
    )
  })

  it('user sees the removal stick when the pending picker completes, then only the new file remains', async () => {
    const user = userEvent.setup()
    let resolvePicker: (documents: ChatDocumentPart[]) => void = () => undefined
    pickCodeDocuments.mockReturnValue(
      new Promise((resolve) => {
        resolvePicker = resolve
      })
    )
    render(<AttachmentHarness initial={[{ type: 'document', name: 'old.txt', text: 'old' }]} />)

    await attachFiles(user)
    await user.click(screen.getByRole('button', { name: 'Remove old.txt' }))
    resolvePicker([{ type: 'document', name: 'new.txt', text: 'new' }])

    expect(await screen.findByText('new.txt')).toBeVisible()
    expect(screen.queryByText('old.txt')).toBeNull()
  })
})
