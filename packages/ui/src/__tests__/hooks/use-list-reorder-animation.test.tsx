import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useListReorderAnimation } from '../../hooks/use-list-reorder-animation'

class FakeAnimation extends EventTarget implements Animation {
  currentTime: CSSNumberish | null = null
  effect: AnimationEffect | null = null
  readonly finished: Promise<Animation> = Promise.resolve(this)
  id = ''
  oncancel: ((this: Animation, ev: AnimationPlaybackEvent) => void) | null = null
  onfinish: ((this: Animation, ev: AnimationPlaybackEvent) => void) | null = null
  onremove: ((this: Animation, ev: AnimationPlaybackEvent) => void) | null = null
  readonly pending = false
  readonly playState: AnimationPlayState = 'running'
  playbackRate = 1
  readonly ready: Promise<Animation> = Promise.resolve(this)
  readonly replaceState: AnimationReplaceState = 'active'
  startTime: CSSNumberish | null = null
  timeline: AnimationTimeline | null = null
  readonly cancel = vi.fn<() => void>()

  commitStyles(): void {}
  finish(): void {}
  pause(): void {}
  persist(): void {}
  play(): void {}
  reverse(): void {}
  updatePlaybackRate(): void {}
}

function ReorderHarness({
  initialOrder,
  onOrderChange
}: {
  initialOrder: readonly string[]
  onOrderChange?: (next: readonly string[]) => void
}): React.JSX.Element {
  const [order, setOrder] = React.useState<readonly string[]>(initialOrder)
  const { capture, itemRef } = useListReorderAnimation(order.join(','))

  const reverse = (): void => {
    capture()
    const next = [...order].reverse()
    setOrder(next)
    onOrderChange?.(next)
  }

  return (
    <div>
      <button onClick={reverse} type="button">
        Reverse
      </button>
      <ul>
        {order.map((id) => (
          <li data-item-id={id} key={id} ref={itemRef(id)}>
            {id}
          </li>
        ))}
      </ul>
    </div>
  )
}

afterEach(() => {
  delete document.documentElement.dataset.motion
  vi.restoreAllMocks()
})

describe('useListReorderAnimation', () => {
  it('user reorders items when capture precedes a layout change, then moved rows animate smoothly from previous positions', async () => {
    const user = userEvent.setup()
    let positions = new Map([
      ['a', 0],
      ['b', 40]
    ])
    const created: FakeAnimation[] = []
    const animateCalls: Array<{
      id: string
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null
    }> = []

    // Stub bounding rect and Web Animations API because jsdom lacks layout and Element.animate.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const id = this.dataset.itemId ?? ''
      const top = positions.get(id) ?? 0
      return new DOMRect(0, top, 120, 32)
    })

    const animateSpy = vi.fn<Element['animate']>(function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null
    ): Animation {
      animateCalls.push({ id: this.dataset.itemId ?? '', keyframes })
      const animation = new FakeAnimation()
      created.push(animation)
      return animation
    })
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animateSpy,
      writable: true
    })

    const { unmount } = render(
      <ReorderHarness
        initialOrder={['a', 'b']}
        onOrderChange={() => {
          positions = new Map([
            ['a', 40],
            ['b', 0]
          ])
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Reverse' }))

    expect(animateCalls).toEqual([
      {
        id: 'b',
        keyframes: [{ transform: 'translateY(40px)' }, { transform: 'translateY(0)' }]
      },
      {
        id: 'a',
        keyframes: [{ transform: 'translateY(-40px)' }, { transform: 'translateY(0)' }]
      }
    ])

    unmount()
    expect(created[0]?.cancel).toHaveBeenCalledTimes(1)
    expect(created[1]?.cancel).toHaveBeenCalledTimes(1)
  })

  it('user enables reduced motion when reordering items, then rows settle immediately without animations', async () => {
    const user = userEvent.setup()
    document.documentElement.dataset.motion = 'reduced'
    let positions = new Map([
      ['a', 0],
      ['b', 40]
    ])

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const id = this.dataset.itemId ?? ''
      return new DOMRect(0, positions.get(id) ?? 0, 120, 32)
    })

    const animateSpy = vi.fn<Element['animate']>()
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animateSpy,
      writable: true
    })

    render(
      <ReorderHarness
        initialOrder={['a', 'b']}
        onOrderChange={() => {
          positions = new Map([
            ['a', 40],
            ['b', 0]
          ])
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Reverse' }))
    expect(animateSpy).not.toHaveBeenCalled()
  })

  it('user triggers an unrelated rerender when an animation is running, then cached item refs do not cancel the active animation', async () => {
    const user = userEvent.setup()
    let positions = new Map([
      ['a', 0],
      ['b', 40]
    ])
    const created: FakeAnimation[] = []

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const id = this.dataset.itemId ?? ''
      return new DOMRect(0, positions.get(id) ?? 0, 120, 32)
    })

    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: vi.fn<Element['animate']>(() => {
        const animation = new FakeAnimation()
        created.push(animation)
        return animation
      }),
      writable: true
    })

    const { rerender } = render(
      <ReorderHarness
        initialOrder={['a', 'b']}
        onOrderChange={() => {
          positions = new Map([
            ['a', 40],
            ['b', 0]
          ])
        }}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Reverse' }))
    expect(created).toHaveLength(2)

    rerender(<ReorderHarness initialOrder={['a', 'b']} />)

    expect(created[0]?.cancel).not.toHaveBeenCalled()
    expect(created[1]?.cancel).not.toHaveBeenCalled()
  })
})
