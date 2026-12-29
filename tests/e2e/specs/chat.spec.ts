import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'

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

test('user runs /context when streaming and after restart, then live estimates stay scoped and restored history shows counts', async ({
  app,
  provider
}) => {
  const held = provider.enqueue({ type: 'text', text: 'Measured reply.', hold: true })
  await composer(app.window).fill('Measure this prepared request')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await held.received
  const details = app.window.getByRole('region', { name: 'Context usage' })
  await expect(details).toBeHidden()
  await showContext(app.window)
  await expect(details).toContainText('Last request')
  await expect(details).toContainText('Free input space')
  await expect(details.getByRole('button', { name: 'Compact context' })).toHaveCount(0)
  await expect(app.window.getByRole('button', { name: 'Stop response' })).toBeVisible()
  held.finish()
  await waitForReply(app.window, assistantMessages(app.window).last())
  await expect(details).toBeVisible()
  await app.window.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(details).toBeHidden()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(assistantMessages(app.window)).toHaveCount(1)
  await expect(details).toBeHidden()
  await showContext(app.window)
  await expect(details).toContainText('Last request')
  await details.getByText('System & tools', { exact: true }).click()
  await expect(details.getByText('System prompt', { exact: true })).toBeVisible()
  expect(provider.requests).toHaveLength(1)
  await expect(app.window.locator('html')).not.toHaveAttribute('data-navigation-transition')
  provider.enqueue({ type: 'text', text: 'Next reply.' })
  await sendUserMessage(app.window, 'Continue')
  await expect(details).toBeHidden()

  await app.relaunch()
  await app.window.getByRole('button', { name: 'E2E conversation', exact: true }).click()
  await expect(assistantMessages(app.window)).toHaveCount(2)
  await composer(app.window).fill('/context')
  await composer(app.window).press('Enter')
  const report = app.window.getByRole('region', { name: 'Context usage' })
  await expect(report).toContainText('2 messages')
  await expect(report).not.toContainText('Last request')
  expect(provider.requests).toHaveLength(2)
})

test('user sends with Enter or the button when reading history, then the viewport follows each new reply', async ({
  app,
  provider
}) => {
  const page = app.window
  const history = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n')
  provider.enqueue({ type: 'text', text: history })
  await sendUserMessage(page, 'Write a long reply')

  const viewport = page.getByRole('region', { name: 'Messages', exact: true })
  const distanceToEnd = () =>
    viewport.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
  const jump = page.getByRole('button', { name: 'Jump to latest', includeHidden: true })
  const input = composer(page)

  for (const method of ['Enter', 'Send button'] as const) {
    await expect.poll(distanceToEnd).toBeLessThanOrEqual(1)
    await viewport.hover()
    await page.mouse.wheel(0, -700)
    await expect(jump).toHaveCSS('opacity', '1')
    await input.fill(`Continue with ${method}`)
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
  }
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

test('user stops a streamed reply when partial output is arriving, then completion controls wait and later turns send', async ({
  app,
  provider
}) => {
  const response = provider.enqueue({ type: 'text', text: 'Partial reply to stop.', hold: true })
  await composer(app.window).fill('Keep streaming')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  const partial = assistantMessages(app.window).last()
  await expect(partial.getByTestId('answer-content')).toHaveText('Partial reply to stop.')
  await expect(app.window.getByRole('button', { name: 'Stop response' })).toBeVisible()
  await expect(partial.getByRole('button', { name: 'Copy message' })).toHaveCount(0)
  // The sidebar status indicator must pulse in place without vertical drift across a full cycle.
  const rowIndicator = app.window
    .getByLabel('Sidebar', { exact: true })
    .getByRole('status', { name: 'Generating response' })
  await expect(rowIndicator).toBeVisible()
  const indicatorGeometry = await rowIndicator.evaluate((element) => {
    const row = element.closest('.conversation-row')
    const reducedMotion =
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.dataset.motion === 'reduced'
    const firstCell = element.querySelector<HTMLElement>('.subagent-dots__cell')
    const pulse = element
      .getAnimations({ subtree: true })
      .find(
        (animation) =>
          animation instanceof CSSAnimation && animation.animationName === 'subagent-dot-pulse'
      )
    if (!row || !firstCell) {
      return { hasPulse: false, maxDrift: Number.POSITIVE_INFINITY, pulsed: false }
    }
    const rowRect = row.getBoundingClientRect()
    const rowCenterY = rowRect.top + rowRect.height / 2
    if (reducedMotion) {
      const rect = element.getBoundingClientRect()
      return {
        hasPulse: true,
        maxDrift: Math.round(Math.abs(rect.top + rect.height / 2 - rowCenterY) * 100) / 100,
        pulsed: Number.parseFloat(window.getComputedStyle(firstCell).opacity) > 0.5
      }
    }
    if (!pulse) {
      return { hasPulse: false, maxDrift: Number.POSITIVE_INFINITY, pulsed: false }
    }
    pulse.pause()
    const samples: { centerY: number; opacity: string }[] = []
    for (const time of [0, 475, 950, 1425, 1850]) {
      pulse.currentTime = time
      const rect = element.getBoundingClientRect()
      samples.push({
        centerY: rect.top + rect.height / 2,
        opacity: window.getComputedStyle(firstCell).opacity
      })
    }
    pulse.play()
    const maxDrift = Math.max(...samples.map(({ centerY }) => Math.abs(centerY - rowCenterY)))
    return {
      hasPulse: true,
      maxDrift: Math.round(maxDrift * 100) / 100,
      pulsed: new Set(samples.map((sample) => sample.opacity)).size > 1
    }
  })
  expect(indicatorGeometry.hasPulse).toBe(true)
  expect(indicatorGeometry.pulsed).toBe(true)
  expect(indicatorGeometry.maxDrift).toBeLessThan(0.5)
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
}) => {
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
  const retry = app.window.getByRole('button', { name: 'Try again' })
  await expect(retry).toBeVisible()
  await retry.focus()
  await expect(retry).toBeInViewport()
  provider.enqueue({ type: 'text', text: 'Recovered answer.' })
  await app.window.keyboard.press('Enter')
  await waitForReply(app.window, assistantMessages(app.window).last())
  await expect(app.window.getByRole('alert')).toHaveCount(0)
  await expect(
    app.window.getByTestId('answer-content').filter({ hasText: 'Recover this request' })
  ).toHaveCount(1)
  await expect(assistantMessages(app.window).last()).toContainText('Recovered answer.')
})

test('user stops a response when waiting to retry, then only the next message reaches the provider', async ({
  app,
  provider
}) => {
  const rejected = provider.enqueue({ type: 'error', status: 503, retryAfter: '2' })
  await composer(app.window).fill('Stop this retry')
  await app.window.getByRole('button', { name: 'Send message' }).click()
  await rejected.closed
  const retryDeadline = Date.now() + 2_000
  await expect(app.window.getByRole('status').filter({ hasText: 'Retrying' })).toBeVisible()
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
})
