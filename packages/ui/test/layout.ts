import { onTestFinished, vi } from 'vitest'

/** Builds a synthetic DOMRect for jsdom layout measurements (where elements report 0x0). */
export function createLayoutRect(width: number, height: number): DOMRect {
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
  }
}

/**
 * Stubs `Element.prototype.getBoundingClientRect` to return a fixed `width x height` box
 * and restores the spy automatically when the current test finishes.
 */
export function mockLayoutBox(width: number, height: number) {
  const spy = vi
    .spyOn(Element.prototype, 'getBoundingClientRect')
    .mockReturnValue(createLayoutRect(width, height))
  onTestFinished(() => {
    spy.mockRestore()
  })
  return spy
}
