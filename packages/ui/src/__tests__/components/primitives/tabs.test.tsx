import '@testing-library/jest-dom/vitest'

import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  tabsListVariants
} from '@mico/ui/components/primitives/tabs'
import { InkProvider } from '@mico/ui/lib/ink'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

function mockLayoutBox(width: number, height: number) {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
    // SAFETY: jsdom reports 0x0 boxes; a synthetic DOMRect exercises hand-drawn tab ink rendering.
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({})
    } as DOMRect
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Tabs', () => {
  it('user switches tabs when clicking or using arrow keys, then the matching panel becomes visible', async () => {
    const user = userEvent.setup()

    render(
      <Tabs defaultValue="general">
        <TabsList>
          <TabsTrigger value="general">General</TabsTrigger>
          <TabsTrigger value="models">Models</TabsTrigger>
          <TabsTrigger value="disabled" disabled>
            Locked
          </TabsTrigger>
        </TabsList>
        <TabsContent value="general">General settings panel</TabsContent>
        <TabsContent value="models">Models configuration panel</TabsContent>
        <TabsContent value="disabled">Locked panel</TabsContent>
      </Tabs>
    )

    const generalTab = screen.getByRole('tab', { name: 'General' })
    const modelsTab = screen.getByRole('tab', { name: 'Models' })
    const lockedTab = screen.getByRole('tab', { name: 'Locked' })

    expect(generalTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('General settings panel')).toBeVisible()
    expect(lockedTab).toBeDisabled()

    await user.click(modelsTab)
    expect(modelsTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Models configuration panel')).toBeVisible()

    await user.keyboard('{ArrowLeft}')
    expect(generalTab).toHaveFocus()
    expect(generalTab).toHaveAttribute('aria-selected', 'true')
  })

  it('user renders vertical line tabs when inside InkProvider, then vertical ink tab SVG and swipe layer mount', () => {
    mockLayoutBox(140, 36)

    render(
      <InkProvider>
        <Tabs defaultValue="appearance" orientation="vertical">
          <TabsList variant="line">
            <TabsTrigger value="appearance" seed="tab1">
              Appearance
            </TabsTrigger>
            <TabsTrigger value="providers" seed="tab2">
              Providers
            </TabsTrigger>
          </TabsList>
          <TabsContent value="appearance">Theme picker</TabsContent>
          <TabsContent value="providers">API keys</TabsContent>
        </Tabs>
      </InkProvider>
    )

    const tablist = screen.getByRole('tablist')
    const activeTab = screen.getByRole('tab', { name: 'Appearance' })
    expect(tablist).toHaveAttribute('data-variant', 'line')
    expect(activeTab).toHaveAttribute('data-orientation', 'vertical')
    expect(activeTab).toHaveAttribute('data-ink-ready', '')
    expect(activeTab.querySelector('svg[data-ink="tab"]')).not.toBeNull()
    expect(activeTab.querySelector('[data-part="swipe"]')).not.toBeNull()
    expect(tabsListVariants({ variant: 'line' })).toContain('gap-1')
  })

  it('user disables ink at the Tabs root when ink is false, then triggers render without ink SVGs', () => {
    mockLayoutBox(120, 36)

    render(
      <Tabs defaultValue="one" ink={false}>
        <TabsList>
          <TabsTrigger value="one">One</TabsTrigger>
          <TabsTrigger value="two">Two</TabsTrigger>
        </TabsList>
        <TabsContent value="one">First</TabsContent>
        <TabsContent value="two">Second</TabsContent>
      </Tabs>
    )

    const tab = screen.getByRole('tab', { name: 'One' })
    expect(tab).not.toHaveAttribute('data-ink-host')
    expect(tab.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user switches segmented tabs when inside InkProvider, then tablist semantics work without ink SVGs', async () => {
    const user = userEvent.setup()
    mockLayoutBox(96, 26)

    render(
      <InkProvider>
        <Tabs defaultValue="preview">
          <TabsList variant="segmented">
            <TabsTrigger value="preview">Preview</TabsTrigger>
            <TabsTrigger value="code">Code</TabsTrigger>
          </TabsList>
          <TabsContent value="preview">Rendered preview</TabsContent>
          <TabsContent value="code">Raw source</TabsContent>
        </Tabs>
      </InkProvider>
    )

    const tablist = screen.getByRole('tablist')
    const previewTab = screen.getByRole('tab', { name: 'Preview' })
    const codeTab = screen.getByRole('tab', { name: 'Code' })

    expect(tablist).toHaveAttribute('data-variant', 'segmented')
    expect(previewTab).toHaveAttribute('data-variant', 'segmented')
    expect(previewTab).toHaveAttribute('aria-selected', 'true')
    expect(previewTab).not.toHaveAttribute('data-ink-host')
    expect(previewTab.querySelector('svg[data-ink]')).toBeNull()

    await user.click(codeTab)
    expect(codeTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Raw source')).toBeVisible()
  })
})
