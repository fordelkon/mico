import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ArrowDownIcon, FileTextIcon } from 'lucide-react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createLayoutRect, mockLayoutBox } from '../../../../test/layout'

import {
  Attachment,
  AttachmentAction,
  AttachmentTrigger
} from '../../../components/primitives/attachment'
import { Bubble, BubbleContent } from '../../../components/primitives/bubble'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from '../../../components/primitives/empty'
import { Input } from '../../../components/primitives/input'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupTextarea
} from '../../../components/primitives/input-group'
import { Marker, MarkerContent, MarkerIcon } from '../../../components/primitives/marker'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport
} from '../../../components/primitives/message-scroller'
import { Separator } from '../../../components/primitives/separator'
import { Textarea } from '../../../components/primitives/textarea'
import { InkProvider } from '../../../lib/ink'

describe('chat primitives', () => {
  it('user opens the bubble link when it uses a child, then the href is preserved', () => {
    render(
      <Bubble variant="outline">
        <BubbleContent asChild>
          <a href="https://example.com/source">Open source</a>
        </BubbleContent>
      </Bubble>
    )

    expect(screen.getByRole('link', { name: 'Open source' })).toHaveAttribute(
      'href',
      'https://example.com/source'
    )
  })

  it('user reads ink-enabled and ghost bubbles when measured, then non-ghost bubbles draw ink and ghost or ink-disabled bubbles skip SVG', () => {
    mockLayoutBox(220, 48)

    render(
      <>
        <Bubble variant="default" seed="user-msg">
          <BubbleContent>Hello there</BubbleContent>
        </Bubble>
        <Bubble variant="ghost">
          <BubbleContent>Plain assistant text</BubbleContent>
        </Bubble>
        <Bubble variant="outline" ink={false}>
          <BubbleContent>Uninked outline</BubbleContent>
        </Bubble>
      </>
    )

    const inked = screen.getByText('Hello there')
    const ghost = screen.getByText('Plain assistant text')
    const plain = screen.getByText('Uninked outline')

    expect(inked).toHaveAttribute('data-ink-ready', '')
    expect(inked.querySelector('svg[data-ink="bubble"]')).not.toBeNull()
    expect(ghost).not.toHaveAttribute('data-ink-ready')
    expect(ghost.querySelector('svg[data-ink]')).toBeNull()
    expect(plain).not.toHaveAttribute('data-ink-ready')
    expect(plain.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user clicks the attachment trigger when in a form, then nothing submits', async () => {
    const user = userEvent.setup()
    function AttachmentForm() {
      const [submitted, setSubmitted] = useState(false)

      return (
        <>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              setSubmitted(true)
            }}
          >
            <Attachment>
              <AttachmentTrigger aria-label="Open attachment" />
            </Attachment>
          </form>
          <output>{submitted ? 'Submitted' : 'Not submitted'}</output>
        </>
      )
    }

    render(<AttachmentForm />)
    await user.click(screen.getByRole('button', { name: 'Open attachment' }))

    expect(screen.getByRole('status')).toHaveTextContent('Not submitted')
  })

  it('user clicks the attachment action when removing a file, then it disappears', async () => {
    const user = userEvent.setup()
    function AttachmentRemoval() {
      const [removed, setRemoved] = useState(false)

      return (
        <>
          <Attachment>
            <AttachmentAction aria-label="Remove report.pdf" onClick={() => setRemoved(true)}>
              <FileTextIcon />
            </AttachmentAction>
          </Attachment>
          <output>{removed ? 'Removed' : 'Attached'}</output>
        </>
      )
    }

    render(<AttachmentRemoval />)
    await user.click(screen.getByRole('button', { name: 'Remove report.pdf' }))

    expect(screen.getByRole('status')).toHaveTextContent('Removed')
  })

  it('user renders fields when ink is enabled or bypassed, then framed fields draw ink and bypassed controls stay bare', () => {
    mockLayoutBox(260, 36)

    const { container } = render(
      <>
        <Input aria-label="Title" seed="title-input" />
        <Input aria-label="Bare input" ink={false} />
        <Input aria-label="Borderless input" className="border-0" />
        <Input type="hidden" name="token" value="abc" />
        <Textarea aria-label="Notes" seed="notes-area" />
        <Textarea aria-label="Composer draft" className="border-0" />
        <Textarea aria-label="Plain notes" ink={false} />
      </>
    )

    const framedInput = screen.getByRole('textbox', { name: 'Title' })
    const inputFrame = framedInput.closest('[data-slot="input-frame"]')
    expect(inputFrame).not.toBeNull()
    expect(inputFrame).toHaveAttribute('data-ink-ready', '')
    expect(inputFrame?.querySelector('svg[data-ink="field"]')).not.toBeNull()

    expect(
      screen.getByRole('textbox', { name: 'Bare input' }).closest('[data-slot="input-frame"]')
    ).toBeNull()
    expect(
      screen.getByRole('textbox', { name: 'Borderless input' }).closest('[data-slot="input-frame"]')
    ).toBeNull()
    expect(
      container.querySelector('input[type="hidden"]')?.closest('[data-slot="input-frame"]')
    ).toBeNull()

    const framedTextarea = screen.getByRole('textbox', { name: 'Notes' })
    const textareaFrame = framedTextarea.closest('[data-slot="textarea-frame"]')
    expect(textareaFrame).not.toBeNull()
    expect(textareaFrame).toHaveAttribute('data-ink-ready', '')
    expect(textareaFrame?.querySelector('svg[data-ink="field"]')).not.toBeNull()

    expect(
      screen
        .getByRole('textbox', { name: 'Composer draft' })
        .closest('[data-slot="textarea-frame"]')
    ).toBeNull()
    expect(
      screen.getByRole('textbox', { name: 'Plain notes' }).closest('[data-slot="textarea-frame"]')
    ).toBeNull()
  })

  it('user renders Input and Textarea when InkProvider disables ink, then both stay bare without frames', () => {
    mockLayoutBox(260, 36)

    render(
      <InkProvider enabled={false}>
        <Input aria-label="Disabled ink input" />
        <Textarea aria-label="Disabled ink textarea" />
      </InkProvider>
    )

    expect(
      screen
        .getByRole('textbox', { name: 'Disabled ink input' })
        .closest('[data-slot="input-frame"]')
    ).toBeNull()
    expect(
      screen
        .getByRole('textbox', { name: 'Disabled ink textarea' })
        .closest('[data-slot="textarea-frame"]')
    ).toBeNull()
  })

  it('user renders InputGroup when measured, then the outer group draws field ink without double-wrapping inner controls', () => {
    mockLayoutBox(280, 36)

    render(
      <>
        <InputGroup seed="search-group">
          <InputGroupAddon>@</InputGroupAddon>
          <InputGroupInput aria-label="Search query" />
        </InputGroup>
        <InputGroup ink={false}>
          <InputGroupTextarea aria-label="Plain group notes" />
        </InputGroup>
      </>
    )

    const input = screen.getByRole('textbox', { name: 'Search query' })
    const group = input.closest('[data-slot="input-group"]')
    expect(input.closest('[data-slot="input-frame"]')).toBeNull()
    expect(group).toHaveAttribute('data-ink-ready', '')
    expect(group?.querySelector('svg[data-ink="field"]')).not.toBeNull()

    const plainTextarea = screen.getByRole('textbox', { name: 'Plain group notes' })
    const plainGroup = plainTextarea.closest('[data-slot="input-group"]')
    expect(plainTextarea.closest('[data-slot="textarea-frame"]')).toBeNull()
    expect(plainGroup).not.toHaveAttribute('data-ink-ready')
    expect(plainGroup?.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user reads the empty conversation state when it is shown, then its media, title and description are visible', () => {
    mockLayoutBox(320, 180)

    render(
      <Empty seed="empty-chat">
        <EmptyHeader>
          <EmptyMedia variant="icon" seed="empty-icon">
            M
          </EmptyMedia>
          <EmptyTitle>Start a conversation</EmptyTitle>
          <EmptyDescription>Message Mico when you are ready.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )

    expect(screen.getByText('Start a conversation')).toBeVisible()
    expect(screen.getByText('Message Mico when you are ready.')).toBeVisible()
    expect(screen.getByText('M')).toBeVisible()

    const empty = screen.getByText('Start a conversation').closest('[data-slot="empty"]')
    const media = screen.getByText('M').closest('[data-slot="empty-icon"]')
    expect(empty).toHaveAttribute('data-ink-ready', '')
    expect(empty?.querySelector('svg[data-ink="frame"]')).not.toBeNull()
    expect(media).toHaveAttribute('data-ink-ready', '')
    expect(media?.querySelector('svg[data-ink="tile"]')).not.toBeNull()
  })

  it('user views an empty state when ink is disabled, then neither empty container nor icon tile mounts SVG ink', () => {
    mockLayoutBox(320, 180)

    render(
      <Empty ink={false}>
        <EmptyHeader>
          <EmptyMedia variant="icon" ink={false}>
            M
          </EmptyMedia>
          <EmptyTitle>No items</EmptyTitle>
        </EmptyHeader>
      </Empty>
    )

    const empty = screen.getByText('No items').closest('[data-slot="empty"]')
    const media = screen.getByText('M').closest('[data-slot="empty-icon"]')
    expect(empty).not.toHaveAttribute('data-ink-ready')
    expect(empty?.querySelector('svg[data-ink]')).toBeNull()
    expect(media).not.toHaveAttribute('data-ink-ready')
    expect(media?.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user renders separators across variants when measured, then pencil draws rule ink while hairline and ink-false omit SVG', () => {
    mockLayoutBox(240, 1)

    render(
      <>
        <Separator decorative={false} aria-label="Pencil rule" seed="rule-1" />
        <Separator decorative={false} aria-label="Hairline rule" variant="hairline" />
        <Separator decorative={false} aria-label="Uninked rule" ink={false} />
      </>
    )

    const pencil = screen.getByRole('separator', { name: 'Pencil rule' })
    const hairline = screen.getByRole('separator', { name: 'Hairline rule' })
    const uninked = screen.getByRole('separator', { name: 'Uninked rule' })

    expect(pencil).toHaveAttribute('data-ink-ready', '')
    expect(pencil.querySelector('svg[data-ink="rule"]')).not.toBeNull()
    expect(hairline).not.toHaveAttribute('data-ink-ready')
    expect(hairline.querySelector('svg[data-ink]')).toBeNull()
    expect(uninked).not.toHaveAttribute('data-ink-ready')
    expect(uninked.querySelector('svg[data-ink]')).toBeNull()
  })

  it('user opens the marker link when it uses a child, then icons stay hidden', () => {
    render(
      <Marker asChild variant="separator">
        <a href="#unread">
          <MarkerIcon data-testid="marker-icon">
            <ArrowDownIcon />
          </MarkerIcon>
          <MarkerContent>Unread messages</MarkerContent>
        </a>
      </Marker>
    )

    expect(screen.getByRole('link', { name: 'Unread messages' })).toHaveAttribute('href', '#unread')
    expect(screen.getByTestId('marker-icon')).toHaveAttribute('aria-hidden', 'true')
  })

  it.each([
    ['end', 'Scroll to end'],
    ['start', 'Scroll to start']
  ] as const)(
    'user finds the %s scroller control when using the message scroller, then it is reachable by its accessible name',
    (direction, accessibleName) => {
      render(
        <MessageScrollerProvider>
          <MessageScroller>
            <MessageScrollerViewport>
              <MessageScrollerContent />
            </MessageScrollerViewport>
            <MessageScrollerButton direction={direction} />
          </MessageScroller>
        </MessageScrollerProvider>
      )

      expect(screen.getByRole('button', { name: accessibleName })).toBeInTheDocument()
    }
  )

  it('user clicks MessageScrollerButton when InkProvider sets reduced motion, then viewport scrolls with instant behavior', async () => {
    const user = userEvent.setup()
    const scrollTo = vi.fn<(options?: ScrollToOptions) => void>()

    const setupViewport = (el: HTMLDivElement | null) => {
      if (!el) return
      Object.defineProperty(el, 'clientHeight', { configurable: true, value: 200 })
      Object.defineProperty(el, 'scrollHeight', { configurable: true, value: 1000 })
      Object.defineProperty(el, 'scrollTop', { configurable: true, writable: true, value: 0 })
      Object.defineProperty(el, 'scrollTo', {
        configurable: true,
        writable: true,
        value: scrollTo
      })
      el.getBoundingClientRect = () => createLayoutRect(320, 200)
    }
    const setupMessage = (el: HTMLDivElement | null) => {
      if (!el) return
      el.getBoundingClientRect = () => createLayoutRect(320, 1000)
    }

    const { rerender } = render(
      <InkProvider motion="reduced">
        <MessageScrollerProvider defaultScrollPosition="start">
          <MessageScroller>
            <MessageScrollerViewport ref={setupViewport}>
              <MessageScrollerContent>
                <div ref={setupMessage}>Message</div>
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton direction="end" />
          </MessageScroller>
        </MessageScrollerProvider>
      </InkProvider>
    )

    const button = screen.getByRole('button', { name: 'Scroll to end' })
    expect(button).toHaveAttribute('data-active', 'true')
    await user.click(button)
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 800, behavior: 'instant' })

    scrollTo.mockClear()
    rerender(
      <InkProvider motion="system">
        <MessageScrollerProvider defaultScrollPosition="start">
          <MessageScroller>
            <MessageScrollerViewport ref={setupViewport}>
              <MessageScrollerContent>
                <div ref={setupMessage}>Message</div>
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton direction="end" />
          </MessageScroller>
        </MessageScrollerProvider>
      </InkProvider>
    )

    await user.click(screen.getByRole('button', { name: 'Scroll to end' }))
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 800, behavior: 'smooth' })
  })
})

afterEach(() => {
  delete document.documentElement.dataset.motion
})
