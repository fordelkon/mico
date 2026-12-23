import type { Page } from '@playwright/test'
import { test as unconfiguredTest } from '../fixtures/electron.fixture'
import { expect, test } from '../fixtures/local-provider.fixture'
import { selectTheme } from '../utils/appearance'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'
import { waitForAppReady } from '../utils/wait-helpers'

async function showContext(page: Page): Promise<void> {
  const input = composer(page)
  await input.fill('/cont')
  const commands = page.getByRole('region', { name: 'Commands and skills' })
  await expect(commands.getByRole('option', { name: /\/context/ })).toBeVisible()
  await input.press('Tab')
  await expect(input).toHaveValue('/context ')
  await input.press('Enter')
  await expect(page.getByRole('region', { name: 'Context usage' })).toBeVisible()
  await expect(input).toHaveValue('')
  await expect(input).toBeEditable()
}

unconfiguredTest(
  'user runs /context when no model is configured, then no conversation starts',
  async ({ mainWindow }) => {
    await waitForAppReady(mainWindow)
    await expect(mainWindow.getByRole('button', { name: 'Select model' })).toBeVisible()
    await showContext(mainWindow)
    const context = mainWindow.getByRole('region', { name: 'Context usage' })
    await expect(context).not.toContainText('Last request')
    const draft = 'Keep this question for later'
    await composer(mainWindow).fill(draft)
    await context.getByRole('button', { name: 'Close context' }).click()
    await expect(context).toBeHidden()
    await expect(composer(mainWindow)).toHaveValue(draft)
    await expect(mainWindow.locator('[data-slot="message"]')).toHaveCount(0)
  }
)

test('user runs /context when a reply streams, then the last estimate can be reopened after navigation', async ({
  app,
  provider
}, testInfo) => {
  const held = provider.enqueue({ type: 'text', text: 'Measured reply.', hold: true })
  await composer(app.window).fill('Measure this prepared request')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await held.received
  const details = app.window.getByRole('region', { name: 'Context usage' })
  await expect(details).toBeHidden()
  await showContext(app.window)
  await expect(details).toContainText('Last request')
  await expect(details).toContainText('Input budget')
  await expect(details.getByRole('button', { name: 'Compact context' })).toHaveCount(0)
  await expect(app.window.getByRole('button', { name: 'Stop response' })).toBeVisible()
  await app.window.screenshot({ path: testInfo.outputPath('context-measurement-streaming.png') })
  held.finish()
  await waitForReply(app.window, assistantMessages(app.window).last())
  await expect(details).toBeVisible()
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(details).toBeHidden()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(assistantMessages(app.window)).toHaveCount(1)
  await expect(details).toBeHidden()
  await selectTheme(app.window, 'Dark')
  await expect(app.window.locator('html')).toHaveClass(/dark/)
  await showContext(app.window)
  await expect(details).toContainText('Last request')
  await details.getByText('System & tools', { exact: true }).click()
  await expect(details.getByText('System prompt', { exact: true })).toBeVisible()
  expect(provider.requests).toHaveLength(1)
  await expect(app.window.locator('html')).not.toHaveAttribute('data-navigation-transition')
  await app.window.screenshot({ path: testInfo.outputPath('context-measurement-dark.png') })
  provider.enqueue({ type: 'text', text: 'Next reply.' })
  await sendUserMessage(app.window, 'Continue')
  await expect(details).toBeHidden()
})

test('user opens /context when restoring a saved conversation, then history appears without inventing an estimate', async ({
  app,
  provider
}) => {
  provider.enqueue({ type: 'text', text: 'Saved response.' })
  await sendUserMessage(app.window, 'Remember this exchange')
  await expect(
    app.window.getByRole('button', { name: 'E2E conversation', exact: true })
  ).toBeVisible()
  await app.relaunch()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(assistantMessages(app.window)).toHaveCount(1)
  await composer(app.window).fill('/context')
  await composer(app.window).press('Enter')
  const report = app.window.getByRole('region', { name: 'Context usage' })
  await expect(report).toContainText('1 turn · 0 checkpoints')
  await expect(report).not.toContainText('Last request')
  expect(provider.requests).toHaveLength(1)
})

test('user continues a conversation when sending another turn, then each reply finishes separately', async ({
  app,
  provider
}) => {
  provider.enqueue({ type: 'text', text: 'First complete answer.' })
  await expect(await sendUserMessage(app.window, 'First question')).toContainText(
    'First complete answer.'
  )
  provider.enqueue({ type: 'text', text: 'Second complete answer.' })
  await expect(await sendUserMessage(app.window, 'Follow-up question')).toContainText(
    'Second complete answer.'
  )
  await expect(assistantMessages(app.window)).toHaveCount(2)
})

for (const method of ['Enter', 'Send button'] as const) {
  test(`user sends with ${method} when reading history, then follows the new reply to the end`, async ({
    app,
    provider
  }) => {
    const page = app.window
    const history = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n')
    provider.enqueue({ type: 'text', text: history })
    await sendUserMessage(page, 'Write a long reply')

    const viewport = page.getByRole('region', { name: 'Messages', exact: true })
    const distanceToEnd = () =>
      viewport.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop
      )
    await expect.poll(distanceToEnd).toBeLessThanOrEqual(1)
    await viewport.hover()
    await page.mouse.wheel(0, -700)
    const jump = page.getByRole('button', { name: 'Scroll to end', includeHidden: true })
    await expect(jump).toHaveCSS('opacity', '1')
    const input = composer(page)
    await input.fill('Continue the conversation')
    await expect.poll(distanceToEnd).toBeGreaterThan(200)

    const response = provider.enqueue({
      type: 'text',
      text: 'Starting the next reply.',
      hold: true
    })
    if (method === 'Enter') await input.press('Enter')
    else await page.getByRole('button', { name: 'Send message' }).click()
    const reply = assistantMessages(page).last()
    await expect(reply.getByTestId('answer-content')).toHaveText('Starting the next reply.')
    await expect.poll(distanceToEnd).toBeLessThanOrEqual(1)
    response.finish(`\n\n${history}`)
    await waitForReply(page, reply)
    await expect.poll(distanceToEnd).toBeLessThanOrEqual(1)
    await expect(jump).toHaveCSS('opacity', '0')
  })
}

test('user presses modified Enter when a model is selected, then only plain Enter sends the turn', async ({
  app,
  provider
}) => {
  const input = composer(app.window)
  await input.fill('Ctrl draft')
  await input.press('Control+Enter')
  await input.press('Meta+Enter')
  await expect(input).toHaveValue('Ctrl draft')
  await expect(assistantMessages(app.window)).toHaveCount(0)
  await expect(app.window.getByRole('button', { name: 'Send message' })).toBeVisible()

  provider.enqueue({ type: 'text', text: 'The plain Enter turn completed.' })
  await input.press('Enter')
  await waitForReply(app.window, assistantMessages(app.window).last())
  expect(provider.requests).toHaveLength(1)
  await expect(assistantMessages(app.window)).toHaveCount(1)
})

test('user sees an unfinished reply when the stream pauses, then completion controls wait for the end', async ({
  app,
  provider
}) => {
  const response = provider.enqueue({ type: 'text', text: 'Partial answer', hold: true })
  await composer(app.window).fill('Stream an answer')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  const reply = assistantMessages(app.window).last()
  await expect(reply.getByTestId('answer-content')).toHaveText('Partial answer')
  await expect(app.window.getByRole('button', { name: 'Stop response' })).toBeVisible()
  await expect(reply.getByRole('button', { name: 'Copy message' })).toHaveCount(0)
  response.finish(' is now complete.')
  await waitForReply(app.window, reply)
  await expect(reply.getByTestId('answer-content')).toHaveText('Partial answer is now complete.')
})

test('user reads fenced code when a reply streams, then blocks fill the message and scroll long lines', async ({
  app,
  provider
}) => {
  const response = provider.enqueue({
    type: 'text',
    text: '```ts\nconst ready = true\n' + '// A long source line '.repeat(40),
    hold: true
  })
  await composer(app.window).fill('Show a code example')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  const reply = assistantMessages(app.window).last()
  const codeBlock = reply.getByTestId('code-block')
  await expect(codeBlock).toHaveAttribute('data-state', 'streaming')
  const geometry = async () =>
    reply.evaluate((element) => {
      const message = element.querySelector('[data-slot="message-content"]')
      const bubble = element.querySelector('[data-slot="bubble-content"]')
      const markdown = element.querySelector('[data-testid="answer-content"]')
      const block = element.querySelector('[data-slot="code-block"]')
      if (!message || !bubble || !markdown || !block)
        throw new Error('The answer code block is missing.')
      const availableWidth = message.getBoundingClientRect().width
      const bubbleStyle = getComputedStyle(bubble)
      // Compare fractional CSS geometry on both sides; clientWidth rounds to
      // integer pixels on displays with non-integer scaling.
      const contentWidth =
        bubble.getBoundingClientRect().width -
        Number.parseFloat(bubbleStyle.borderLeftWidth) -
        Number.parseFloat(bubbleStyle.borderRightWidth) -
        Number.parseFloat(bubbleStyle.paddingLeft) -
        Number.parseFloat(bubbleStyle.paddingRight)
      return {
        messageGap: Math.abs(availableWidth - bubble.getBoundingClientRect().width),
        // CSSOM serializes computed border widths with limited precision.
        contentGap: Math.abs(contentWidth - markdown.getBoundingClientRect().width) < 0.01 ? 0 : 1,
        blockGap: Math.abs(
          markdown.getBoundingClientRect().width - block.getBoundingClientRect().width
        ),
        pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      }
    })
  await expect
    .poll(geometry)
    .toEqual({ messageGap: 0, contentGap: 0, blockGap: 0, pageOverflow: false })
  const copy = codeBlock.getByRole('button', { name: 'Copy code' })
  await copy.focus()
  const horizontalOffset = await codeBlock.locator('pre').evaluate((pre) => {
    const viewport = pre.parentElement
    if (!viewport) throw new Error('The code viewport is missing.')
    viewport.scrollLeft = 100
    return viewport.scrollLeft
  })
  expect(horizontalOffset).toBeGreaterThan(0)
  response.finish('\n```\n\nThe example is complete.')
  await waitForReply(app.window, reply)
  await expect(codeBlock).toHaveAttribute('data-state', 'complete')
  await expect(copy).toBeFocused()
  expect(await codeBlock.locator('pre').evaluate((pre) => pre.parentElement?.scrollLeft)).toBe(
    horizontalOffset
  )
  await expect
    .poll(geometry)
    .toEqual({ messageGap: 0, contentGap: 0, blockGap: 0, pageOverflow: false })
  // The code's own viewport owns horizontal scrolling, not the message or page.
  expect(
    await codeBlock.locator('pre').evaluate((element) => {
      const viewport = element.parentElement
      if (!viewport) throw new Error('The code scroll viewport is missing.')
      viewport.scrollLeft = viewport.scrollWidth
      return viewport.scrollWidth > viewport.clientWidth && viewport.scrollLeft > 0
    })
  ).toBe(true)
})

test('user stops a streamed reply when reading partial output, then another message can be sent', async ({
  app,
  provider
}) => {
  const response = provider.enqueue({ type: 'text', text: 'Partial reply to stop.', hold: true })
  await composer(app.window).fill('Keep streaming')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await expect(assistantMessages(app.window).last().getByTestId('answer-content')).toHaveText(
    'Partial reply to stop.'
  )
  await app.window.getByRole('button', { name: 'Stop response' }).click()
  await response.closed
  await expect(app.window.getByRole('button', { name: 'Stop response' })).toBeHidden()
  await expect(composer(app.window)).toBeEditable()
  provider.enqueue({ type: 'text', text: 'The next turn completed.' })
  await expect(await sendUserMessage(app.window, 'Continue after stopping')).toContainText(
    'The next turn completed.'
  )
})

test('user retries a failed reply when the app restarts, then the user message is not duplicated', async ({
  app,
  provider
}, testInfo) => {
  provider.enqueue({ type: 'error', status: 401 })
  await composer(app.window).fill('Recover this request')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await expect(app.window.getByRole('alert')).toBeVisible()
  await expect(app.window.getByRole('button', { name: 'Try again' })).toBeVisible()
  const title = await app.window.locator('.conversation-row__title').first().innerText()
  await app.relaunch()
  await app.window
    .getByLabel('Sidebar', { exact: true })
    .getByRole('button', { name: title, exact: true })
    .click()
  await expect(app.window.getByRole('alert')).toBeVisible()
  await expect(app.window.getByRole('button', { name: 'Try again' })).toBeVisible()
  await app.window.screenshot({ path: testInfo.outputPath('failed-401-restored.png') })
  await selectTheme(app.window, 'Dark')
  await app.window.emulateMedia({ reducedMotion: 'reduce' })
  await app.electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1000, 800)
  )
  const retry = app.window.getByRole('button', { name: 'Try again' })
  await retry.hover()
  await retry.focus()
  await expect(retry).toBeInViewport()
  await app.window.screenshot({ path: testInfo.outputPath('failed-401-dark.png') })
  provider.enqueue({ type: 'text', text: 'Recovered answer.' })
  await app.window.keyboard.press('Enter')
  await waitForReply(app.window, assistantMessages(app.window).last())
  await expect(app.window.getByRole('alert')).toHaveCount(0)
  await expect(
    app.window.getByTestId('answer-content').filter({ hasText: 'Recover this request' })
  ).toHaveCount(1)
  await expect(assistantMessages(app.window).last()).toContainText('Recovered answer.')
  await app.window.screenshot({ path: testInfo.outputPath('failed-401-recovered.png') })
})

test('user stops a response when waiting to retry, then only the next message reaches the provider', async ({
  app,
  provider
}, testInfo) => {
  const rejected = provider.enqueue({ type: 'error', status: 503, retryAfter: '4' })
  await composer(app.window).fill('Stop this retry')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await rejected.closed
  const retryDeadline = Date.now() + 4_000
  await expect(app.window.getByRole('status').filter({ hasText: 'Retrying' })).toBeVisible()
  await app.window.screenshot({ path: testInfo.outputPath('retry-after-wait.png') })
  await app.window.getByRole('button', { name: 'Stop response' }).click()
  await expect(app.window.getByRole('button', { name: 'Stop response' })).toBeHidden()
  await expect(composer(app.window)).toBeEditable()
  provider.enqueue({ type: 'text', text: 'The next message completed.' })
  await expect(await sendUserMessage(app.window, 'Continue after cancelled retry')).toContainText(
    'The next message completed.'
  )
  // Observe real requests past the original deadline; an immediate count cannot prove cancellation.
  await expect
    .poll(() => ({
      deadlinePassed: Date.now() >= retryDeadline,
      cancelledRequests: provider.requests.filter(
        (request) =>
          request.messages.findLast(({ role }) => role === 'user')?.content === 'Stop this retry'
      ).length
    }))
    .toEqual({ deadlinePassed: true, cancelledRequests: 1 })
  expect(provider.requests).toHaveLength(2)
  await app.window.screenshot({ path: testInfo.outputPath('retry-after-stopped-next-turn.png') })
})
