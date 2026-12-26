import { stubWindowApi } from '@renderer/test/window-api'
import type { DesktopApi } from '@shared/ipc/contracts'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import { MAX_CONTENT_LENGTH } from './prompt-constants'
import { PromptEditorDialog } from './prompt-editor-dialog'
import { SecretsSettings } from './secrets-settings'

it('user inserts a variable when the prompt is full, then can make room by selecting text', async () => {
  const user = userEvent.setup()
  const content = 'a'.repeat(MAX_CONTENT_LENGTH)
  render(
    <PromptEditorDialog
      draft={{ name: 'example', content, description: '', projectId: null }}
      existingPrompts={[]}
      onCancel={() => undefined}
      onSave={async () => undefined}
      projects={[]}
      saving={false}
    />
  )
  const text = screen.getByLabelText('Content')
  const variable = screen.getByRole('button', { name: '{{file}}' })
  await user.click(variable)
  expect(screen.getByRole('alert')).toHaveTextContent(/make room/i)
  expect(text).toHaveValue(content)
  await user.click(text)
  await user.keyboard('{Control>}a{/Control}')
  await user.click(variable)
  expect(text).toHaveValue('{{file}}')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('user removes a secret when keychain access fails, then can retry in the same dialog', async () => {
  const user = userEvent.setup()
  const manage = vi
    .fn<DesktopApi['secrets']['manage']>()
    .mockResolvedValueOnce({
      encryptionAvailable: true,
      entries: [{ id: crypto.randomUUID(), name: 'TEST', hint: '', description: '', updatedAt: 1 }]
    })
    .mockRejectedValueOnce(new Error('Keychain unavailable'))
    .mockResolvedValueOnce({ encryptionAvailable: true, entries: [] })
  stubWindowApi({ secrets: { manage } })
  render(<SecretsSettings />)
  await user.click(await screen.findByRole('button', { name: 'Remove TEST' }))
  const dialog = within(screen.getByRole('alertdialog'))
  const remove = dialog.getByRole('button', { name: 'Remove secret' })
  await user.click(remove)
  expect(dialog.getByText('Keychain unavailable')).toBeVisible()
  await user.click(remove)
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.queryByText('Keychain unavailable')).toBeNull()
})
