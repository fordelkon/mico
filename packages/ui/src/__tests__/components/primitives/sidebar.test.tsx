import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  Sidebar,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarResizeHandle,
  SidebarTrigger,
  useSidebar
} from '../../../components/primitives/sidebar'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '../../../components/primitives/tooltip'

afterEach(() => {
  vi.useRealTimers()
})

function SidebarState() {
  const { state } = useSidebar()

  return <output aria-label="Sidebar state">{state}</output>
}

function renderResizable(
  children: React.ReactNode,
  resize: React.ComponentProps<typeof SidebarProvider>['resize'] = {
    defaultWidth: 240,
    maxWidth: 320,
    minWidth: 180
  }
) {
  render(<SidebarProvider resize={resize}>{children}</SidebarProvider>)
}

describe('Sidebar', () => {
  it('user clicks the trigger when the sidebar is open, then it collapses', async () => {
    const user = userEvent.setup()

    render(
      <SidebarProvider defaultOpen>
        <SidebarTrigger />
        <SidebarState />
      </SidebarProvider>
    )

    const state = screen.getByRole('status', { name: 'Sidebar state' })

    expect(state).toHaveTextContent('expanded')

    await user.click(screen.getByRole('button', { name: 'Toggle Sidebar' }))

    expect(state).toHaveTextContent('collapsed')
  })

  it('user drags the resize handle when past the max, then the width clamps at 320', () => {
    renderResizable(<SidebarResizeHandle />)

    const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })

    fireEvent.pointerDown(resizeHandle, { clientX: 240, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 400, pointerId: 7 })

    expect(resizeHandle).toHaveAttribute('aria-valuenow', '320')

    fireEvent.pointerUp(resizeHandle, { pointerId: 7 })
  })

  it('user drags past the threshold when resizing, then the sidebar collapses before release', async () => {
    const user = userEvent.setup()

    renderResizable(
      <>
        <Sidebar>
          <SidebarResizeHandle />
        </Sidebar>
        <SidebarTrigger />
        <SidebarState />
      </>,
      { defaultWidth: 240, maxWidth: 320, minWidth: 180, collapseThreshold: 100 }
    )

    const state = screen.getByRole('status', { name: 'Sidebar state' })
    const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })

    fireEvent.pointerDown(resizeHandle, { clientX: 240, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 120, pointerId: 7 })

    expect(state).toHaveTextContent('expanded')
    expect(screen.getByRole('separator', { name: 'Resize Sidebar' })).toHaveAttribute(
      'aria-valuenow',
      '180'
    )

    fireEvent.pointerMove(resizeHandle, { clientX: 100, pointerId: 7 })
    expect(state).toHaveTextContent('expanded')

    fireEvent.pointerMove(resizeHandle, { clientX: 99, pointerId: 7 })

    expect(state).toHaveTextContent('collapsed')
    expect(screen.queryByRole('separator', { name: 'Resize Sidebar' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Toggle Sidebar' }))

    expect(screen.getByRole('separator', { name: 'Resize Sidebar' })).toHaveAttribute(
      'aria-valuenow',
      '180'
    )
  })

  it('user reaches the minimum when resizing, then the sidebar stays open', () => {
    renderResizable(
      <>
        <Sidebar>
          <SidebarResizeHandle />
        </Sidebar>
        <SidebarState />
      </>,
      { defaultWidth: 240, maxWidth: 320, minWidth: 180, collapseThreshold: 100 }
    )

    const state = screen.getByRole('status', { name: 'Sidebar state' })
    const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })

    fireEvent.pointerDown(resizeHandle, { clientX: 240, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 180, pointerId: 7 })

    expect(state).toHaveTextContent('expanded')
    expect(resizeHandle).toHaveAttribute('aria-valuenow', '180')

    fireEvent.pointerUp(resizeHandle, { pointerId: 7 })
  })

  it('user cancels when dragging, then stale pointer moves no longer resize', () => {
    renderResizable(<SidebarResizeHandle />)

    const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })

    fireEvent.pointerDown(resizeHandle, { clientX: 240, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 200, pointerId: 7 })
    fireEvent.pointerCancel(resizeHandle, { pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 60, pointerId: 7 })

    expect(resizeHandle).toHaveAttribute('aria-valuenow', '200')

    fireEvent.pointerUp(resizeHandle, { pointerId: 7 })
  })

  it.each([undefined, 180, 240, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'user has threshold %s when dragging below the minimum, then resizing only clamps',
    (collapseThreshold) => {
      renderResizable(
        <>
          <Sidebar>
            <SidebarResizeHandle />
          </Sidebar>
          <SidebarState />
        </>,
        { defaultWidth: 240, maxWidth: 320, minWidth: 180, collapseThreshold }
      )

      const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })
      fireEvent.pointerDown(resizeHandle, { clientX: 240, pointerId: 7 })
      fireEvent.pointerMove(resizeHandle, { clientX: 60, pointerId: 7 })

      expect(screen.getByRole('status', { name: 'Sidebar state' })).toHaveTextContent('expanded')
      expect(resizeHandle).toHaveAttribute('aria-valuenow', '180')
      fireEvent.pointerUp(resizeHandle, { pointerId: 7 })
    }
  )

  it('user has a fixed sidebar when dragging past the threshold, then it stays expanded', () => {
    renderResizable(
      <>
        <Sidebar collapsible="none">
          <SidebarResizeHandle />
        </Sidebar>
        <SidebarState />
      </>,
      { defaultWidth: 240, maxWidth: 320, minWidth: 180, collapseThreshold: 100 }
    )

    const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })
    fireEvent.pointerDown(resizeHandle, { clientX: 240, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 60, pointerId: 7 })

    expect(screen.getByRole('status', { name: 'Sidebar state' })).toHaveTextContent('expanded')
    expect(resizeHandle).toHaveAttribute('aria-valuenow', '180')
    fireEvent.pointerUp(resizeHandle, { pointerId: 7 })
  })

  it('user presses ArrowRight when resizing, then the width grows by eight pixels', () => {
    renderResizable(
      <Sidebar>
        <SidebarResizeHandle />
      </Sidebar>
    )

    const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })

    fireEvent.keyDown(resizeHandle, { key: 'ArrowRight' })

    expect(resizeHandle).toHaveAttribute('aria-valuenow', '248')
  })

  it('user restores the sidebar when it was collapsed, then the width is remembered', async () => {
    const user = userEvent.setup()

    renderResizable(
      <>
        <Sidebar>
          <SidebarResizeHandle />
        </Sidebar>
        <SidebarTrigger />
      </>
    )

    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize Sidebar' }), {
      key: 'ArrowRight'
    })
    await user.click(screen.getByRole('button', { name: 'Toggle Sidebar' }))

    expect(screen.queryByRole('separator', { name: 'Resize Sidebar' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Toggle Sidebar' }))

    expect(screen.getByRole('separator', { name: 'Resize Sidebar' })).toHaveAttribute(
      'aria-valuenow',
      '248'
    )
  })

  it('user hovers tooltips when sidebar sits inside a provider, then menu buttons stay instant', () => {
    vi.useFakeTimers()

    render(
      <TooltipProvider delayDuration={500}>
        <SidebarProvider defaultOpen={false}>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton tooltip="Home">Home</SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button">Help</button>
            </TooltipTrigger>
            <TooltipContent>Help details</TooltipContent>
          </Tooltip>
        </SidebarProvider>
      </TooltipProvider>
    )

    const helpButton = screen.getByRole('button', { name: 'Help' })
    fireEvent.pointerMove(helpButton, { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.pointerLeave(helpButton)

    fireEvent.pointerMove(screen.getByRole('button', { name: 'Home' }), { pointerType: 'mouse' })
    act(() => {
      vi.advanceTimersByTime(0)
    })
    expect(screen.getByRole('tooltip')).toHaveTextContent('Home')
  })

  it('user drags the resize handle when resizing the sidebar, then DOM width updates without rerendering sidebar consumers until release', () => {
    const stateRenders = vi.fn<() => void>()
    const triggerRenders = vi.fn<() => void>()

    function StateProbe() {
      const { state } = useSidebar()
      stateRenders()
      return <output aria-label="Sidebar state">{state}</output>
    }

    function RenderCountingTrigger() {
      triggerRenders()
      return <SidebarTrigger />
    }

    renderResizable(
      <>
        <Sidebar>
          <SidebarResizeHandle />
        </Sidebar>
        <RenderCountingTrigger />
        <StateProbe />
      </>,
      { defaultWidth: 240, maxWidth: 320, minWidth: 180 }
    )

    const wrapper = document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')
    const resizeHandle = screen.getByRole('separator', { name: 'Resize Sidebar' })
    stateRenders.mockClear()
    triggerRenders.mockClear()

    fireEvent.pointerDown(resizeHandle, { clientX: 240, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 270, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 300, pointerId: 7 })
    fireEvent.pointerMove(resizeHandle, { clientX: 340, pointerId: 7 })

    expect(stateRenders).not.toHaveBeenCalled()
    expect(triggerRenders).not.toHaveBeenCalled()
    expect(wrapper).toHaveAttribute('data-resizing', 'true')
    expect(wrapper).toHaveAttribute('data-resize-edge', 'max')
    expect(wrapper?.style.getPropertyValue('--sidebar-width')).toBe('320px')
    expect(resizeHandle).toHaveAttribute('aria-valuenow', '320')

    fireEvent.pointerUp(resizeHandle, { pointerId: 7 })

    expect(wrapper).not.toHaveAttribute('data-resizing')
    expect(wrapper?.style.getPropertyValue('--sidebar-width')).toBe('320px')
    expect(resizeHandle).toHaveAttribute('aria-valuenow', '320')
  })
})
