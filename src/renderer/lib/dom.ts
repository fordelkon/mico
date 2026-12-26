const EDITABLE_ELEMENT_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="combobox"]'

/**
 * Reports whether an event target (or one of its ancestors) is an editable
 * control so global keyboard shortcuts do not hijack user text entry.
 */
function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return Boolean(target.closest(EDITABLE_ELEMENT_SELECTOR))
}

export { EDITABLE_ELEMENT_SELECTOR, isEditableElement }
