import { expect, test } from '@playwright/test'

test('user tabs to an off switch when reading settings, then the thumb is distinct', async ({
  page
}) => {
  await page.goto('/iframe.html?id=components-composites-toggle--interactive&viewMode=story')
  const toggle = page.getByRole('switch', { name: 'Enable notifications' })
  await toggle.focus()
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  const contrast = await toggle.evaluate((track) => {
    const thumb = track.querySelector('[data-slot="toggle-thumb"]')
    if (!thumb) throw new Error('Missing thumb')
    const luminance = (element: Element): number => {
      const components = getComputedStyle(element).backgroundColor.match(/[\d.]+/g)
      if (!components || components.length !== 3) throw new Error('Expected an opaque RGB color')
      const [r, g, b] = components.map((channel) => {
        const value = Number(channel) / 255
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const a = luminance(track)
    const b = luminance(thumb)
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  })
  expect(contrast).toBeGreaterThanOrEqual(3)
  await toggle.press('Space')
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
})
