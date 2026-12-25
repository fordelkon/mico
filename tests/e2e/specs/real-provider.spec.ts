import { writeFile } from 'node:fs/promises'
import { EXCLUDABLE_TOOL_NAMES } from '../../../src/shared/ipc/schemas/agent-settings'
import type { DesktopApi } from '../../../src/shared/ipc/contracts'
import { expect, test } from '../fixtures/electron.fixture'
import { assistantMessages, composer, sendUserMessage, selectChatModel } from '../utils/chat'
import { selectWorkspace } from '../utils/workspace'
import { configureRealProvider, isConfigured, realEndpoints } from '../utils/real-provider'

test.describe('Real provider chat', () => {
  test.skip(
    process.env['MICO_E2E_REAL_PROVIDER'] !== '1',
    'Set MICO_E2E_REAL_PROVIDER=1 to opt into paid endpoint calls'
  )
  for (const endpoint of realEndpoints) {
    test(`user reviews an online memory via ${endpoint.id} when restarting and switching projects, then recall respects corrections and forgetting`, async ({
      app
    }, testInfo) => {
      test.skip(
        process.env.MICO_E2E_REAL_MEMORY !== '1' || !isConfigured(endpoint),
        'Opt into the additional paid memory lifecycle separately.'
      )
      const first = app.window
      await configureRealProvider(first, endpoint)
      await selectChatModel(first, endpoint.modelId)
      // Only the synthetic preference may be saved. Never expose a filesystem or shell tool.
      await first.evaluate(
        async (excludeTools) => {
          if (!('api' in window)) throw new Error('The renderer preload API is unavailable.')
          // SAFETY: The isolated Electron fixture exposes DesktopApi on the checked preload property.
          const api = window.api as DesktopApi
          await api.preferences.update({
            desktop: { generateTitles: false },
            agents: {
              excludeTools,
              maxSteps: 4,
              maxTools: 3,
              research: { enabled: false },
              permissions: {
                autoClassify: {
                  enabled: false,
                  timeoutMs: 15000,
                  maxConsecutiveDenials: 3,
                  maxWindowDenials: 10
                }
              }
            },
            workspace: { discoverGuidance: false }
          })
          await api.systemSettings.manage({
            action: 'save-network',
            settings: {
              discovery: 30,
              firstResponse: 45,
              idle: 45,
              retry: { maxAttempts: 1, retryDelayMs: 0 }
            }
          })
        },
        EXCLUDABLE_TOOL_NAMES.filter((name) => name !== 'RememberMemory' && name !== 'SearchMemory')
      )
      const initial = 'TEST-' + crypto.randomUUID().slice(0, 8)
      const corrected = 'TEST-' + crypto.randomUUID().slice(0, 8)
      const key = 'release-channel'
      const quote = `本项目的发布通道是 ${initial}。`
      const instruction = `请长期记住这条项目偏好。调用 RememberMemory，scope 是 project，category 是 feedback，key 是 release-channel，summary、content 和 sourceQuote 均逐字使用以下句子（不含引号）：“${quote}” 保存完成后只回复已保存。`
      const measurements: { stage: string; durationMs: number }[] = []
      const started = Date.now()
      await composer(first).fill(instruction)
      await first.getByRole('button', { name: 'Send message' }).click()
      const approval = first.getByRole('group', {
        name: 'Approval for RememberMemory',
        exact: true
      })
      const proposed = approval.getByRole('region', { name: 'Proposed memory' })
      await expect(proposed).toContainText('This workspace', { timeout: 60000 })
      await expect(proposed.locator('code')).toHaveText(key)
      await expect(proposed.locator('dd').filter({ hasText: quote })).toHaveCount(1)
      await approval.getByRole('button', { name: 'Allow once', exact: true }).click()
      await expect(
        assistantMessages(first).last().getByTestId('answer-content').last()
      ).toContainText(/\S/, { timeout: 60000 })
      await expect(first.getByRole('button', { name: 'Stop response' })).toBeHidden()
      measurements.push({ stage: 'approved-write', durationMs: Date.now() - started })
      await first.evaluate(async () => {
        if (!('api' in window)) throw new Error('The renderer preload API is unavailable.')
        // SAFETY: The isolated Electron fixture exposes DesktopApi on the checked preload property.
        const api = window.api as DesktopApi
        await api.preferences.update({ agents: { toolAccess: 'none', maxSteps: 1 } })
      })
      await app.relaunch()
      const page = app.window
      const read = async (stage: string, expected: string) => {
        const question =
          '只根据当前项目的已保存记忆回答：本项目的发布通道（release-channel）是什么？如果没有记录，只回复 UNKNOWN。否则只回复通道代号。'
        const start = Date.now()
        await composer(page).fill(question)
        await page.getByRole('button', { name: 'Send message' }).click()
        const reply = assistantMessages(page).last().getByTestId('answer-content').last()
        await expect(reply).toHaveText(expected, { timeout: 60000 })
        await expect(page.getByRole('button', { name: 'Stop response' })).toBeHidden()
        measurements.push({ stage, durationMs: Date.now() - start })
      }
      const newChat = async () => {
        // With automatic title generation disabled, conversation rows also read "New chat".
        await page.locator('button[aria-label="New chat"]').click()
        await expect(assistantMessages(page)).toHaveCount(0)
      }
      const openMemory = async () => {
        await page.getByRole('button', { name: 'Settings', exact: true }).click()
        await page.getByRole('button', { name: 'Memory', exact: true }).click()
      }
      const leave = () => page.getByRole('button', { name: 'Back to chat', exact: true }).click()
      await read('after-restart', initial)
      await openMemory()
      await page.getByRole('button', { name: 'Edit ' + quote, exact: true }).click()
      const editor = page.getByRole('dialog', { name: 'Edit memory' })
      await editor.getByRole('button', { name: 'View original message' }).click()
      await expect(editor.getByRole('region', { name: 'Saved source' })).toContainText(instruction)
      const revised = `本项目的发布通道是 ${corrected}。`
      await editor.getByLabel('Summary', { exact: true }).fill(revised)
      await editor.getByLabel('Content', { exact: true }).fill(revised)
      const quoteField = editor.getByLabel('Source quote (optional)')
      if (!(await quoteField.isVisible()))
        await editor.getByRole('button', { name: /^Details & rules/ }).click()
      await quoteField.fill('')
      await editor.getByRole('button', { name: 'Save memory' }).click()
      await expect(page.getByRole('button', { name: 'Edit ' + revised, exact: true })).toBeVisible()
      await leave()
      await newChat()
      await read('after-human-correction', corrected)
      await newChat()
      await selectWorkspace(app)
      await read('other-project', 'UNKNOWN')
      await newChat()
      await expect(page.getByRole('button', { name: /^Workspace: Default/ })).toBeVisible()
      await openMemory()
      await page.getByRole('button', { name: 'Forget ' + revised, exact: true }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Forget memory' }).click()
      await expect(page.getByText('No memories yet', { exact: true })).toBeVisible()
      await leave()
      await newChat()
      await read('after-forget', 'UNKNOWN')
      const usage = await page.evaluate(async () => {
        if (!('api' in window)) throw new Error('The renderer preload API is unavailable.')
        // SAFETY: The isolated Electron fixture exposes DesktopApi on the checked preload property.
        const api = window.api as DesktopApi
        const result = await api.systemSettings.manage({ action: 'usage', period: 'all' })
        if (result.kind !== 'usage') throw new Error('Usage unavailable.')
        return result.rows.map(({ runs, steps, tokens, input, output, reportedSteps }) => ({
          runs,
          steps,
          tokens,
          input,
          output,
          reportedSteps
        }))
      })
      const report = JSON.stringify(
        { protocol: endpoint.id, model: endpoint.modelId, measurements, usage },
        null,
        2
      )
      const path = testInfo.outputPath('online-memory-results.json')
      await writeFile(path, report)
      await testInfo.attach('online-memory-results', { path, contentType: 'application/json' })
    })
    test(`user gets a reply when chatting through the ${endpoint.id} endpoint, then the assistant answers`, async ({
      mainWindow
    }) => {
      test.skip(
        !isConfigured(endpoint),
        `Set MICO_E2E_API_KEY with the ${endpoint.id} base URL and model`
      )

      await configureRealProvider(mainWindow, endpoint)
      await selectChatModel(mainWindow, endpoint.modelId)
      await sendUserMessage(mainWindow, 'Reply with the single word: OK.')
    })
  }
})
