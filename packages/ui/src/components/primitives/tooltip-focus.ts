// Radix calls the consumer's close handler and restores focus in the same turn.
// Cover both custom and default restoration, including closes that move focus outside.
const restoringFocus = new WeakSet<Document>()

function onOverlayCloseAutoFocus(handler?: (event: Event) => void) {
  return (event: Event) => {
    if (event.target instanceof Element) {
      const owner = event.target.ownerDocument
      restoringFocus.add(owner)
      queueMicrotask(() => restoringFocus.delete(owner))
    }
    handler?.(event)
  }
}

function isRestoringFocus(trigger: Element): boolean {
  return restoringFocus.has(trigger.ownerDocument)
}

export { isRestoringFocus, onOverlayCloseAutoFocus }
