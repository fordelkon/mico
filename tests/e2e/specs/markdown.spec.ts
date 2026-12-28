import { expect, test } from '../fixtures/local-provider.fixture'
import { assistantMessages, composer, sendUserMessage, waitForReply } from '../utils/chat'

test('user follows repeated footnotes and reads wrapped lists when replies render, then navigation returns and lines align', async ({
  app,
  provider
}) => {
  const page = app.window
  const note = (name: string) =>
    [
      `First reference[^注] and second reference[^注] in ${name}.`,
      ...Array.from({ length: 24 }, (_, index) => `Paragraph ${index + 1} of the report.`),
      `[^注]: Details for ${name}.`
    ].join('\n\n')
  provider.enqueue({ type: 'text', text: note('January') })
  await sendUserMessage(page, 'January report')
  // Keep the second reply streaming until its footnotes render, even on fast machines.
  const response = provider.enqueue({ type: 'text', text: note('February'), hold: true })
  await composer(page).fill('February report')
  await page.getByRole('button', { name: 'Send message' }).click()
  const footnoteReply = assistantMessages(page).nth(1)
  const refs = footnoteReply.locator('a[data-footnote-ref]')
  await expect(refs).toHaveCount(2)
  response.finish()
  await waitForReply(page, footnoteReply)
  const originalUrl = page.url()
  // Intercept only the OS launch boundary so regressions cannot open a browser.
  const externalLinks = await app.electronApp.evaluateHandle(({ shell }) => {
    const opened: string[] = []
    shell.openExternal = async (url) => {
      opened.push(url)
    }
    return opened
  })

  const ref = refs.nth(1)
  const target = footnoteReply
    .locator('[data-footnotes] li')
    .filter({ hasText: 'Details for February.' })
  await ref.focus()
  await ref.press('Enter')
  await expect(target).toBeFocused()
  await expect(target).toBeInViewport()
  await expect(target).toHaveAttribute('id', (await ref.getAttribute('href'))!.slice(1))
  await expect(
    page
      .locator('[data-footnotes] li[id]')
      .evaluateAll((nodes) => new Set(nodes.map((node) => node.id)).size)
  ).resolves.toBe(2)
  const heading = footnoteReply.locator('[data-footnotes] h2')
  await expect(ref).toHaveAttribute('aria-describedby', (await heading.getAttribute('id'))!)
  await target.locator('a[data-footnote-backref]').nth(1).click()
  await expect(ref).toBeFocused()
  await expect(ref).toBeInViewport()
  await expect(page).toHaveURL(originalUrl)
  expect(await externalLinks.jsonValue()).toEqual([])

  const wrapped = 'Read the complete review before sending the next reply. '.repeat(3)
  const listMarkdown = [
    '### Output review',
    '- ' + wrapped + '\n  - A nested item.\n- [x] ' + wrapped + '\n- [ ] Pending review.',
    '1. ' + wrapped
  ].join('\n\n')
  provider.enqueue({ type: 'text', text: listMarkdown })
  const listReply = await sendUserMessage(page, 'Show wrapped lists')
  const task = listReply.getByRole('checkbox').first()
  await expect(task).toBeChecked()
  await expect(listReply.locator('li.task-list-item').first()).toHaveCSS('list-style-type', 'none')
  const list = listReply.locator('ul').first()
  await expect(list).toHaveCSS('list-style-position', 'outside')
  await list.scrollIntoViewIfNeeded()
  // Measure glyphs on the first and second lines, including a task row.
  const offsets = await listReply.locator('li').evaluateAll((items) =>
    items.flatMap((item) => {
      const text = Array.from(item.childNodes).find(
        (node) =>
          node.nodeType === Node.TEXT_NODE && node.textContent?.includes('Read the complete review')
      )
      if (!text) return []
      const range = document.createRange()
      range.selectNodeContents(text)
      const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 1)
      return rects.length > 1 ? [Math.abs(rects[0].left - rects[1].left)] : []
    })
  )
  expect(offsets).toHaveLength(3)
  expect(Math.max(...offsets)).toBeLessThan(1)
})
