import { describe, expect, it } from 'vitest'
import { isEditableElement } from './dom'

describe('isEditableElement', () => {
  it('user focuses form fields, contenteditable descendants, or plain buttons when pressing shortcuts, then editability matches accurately', () => {
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const button = document.createElement('button')

    const editableHost = document.createElement('div')
    editableHost.setAttribute('contenteditable', 'true')
    const nestedSpan = document.createElement('span')
    editableHost.append(nestedSpan)

    const roleTextbox = document.createElement('div')
    roleTextbox.setAttribute('role', 'textbox')
    const textboxChild = document.createElement('span')
    roleTextbox.append(textboxChild)

    expect(isEditableElement(null)).toBe(false)
    expect(isEditableElement(window)).toBe(false)
    expect(isEditableElement(button)).toBe(false)
    expect(isEditableElement(input)).toBe(true)
    expect(isEditableElement(textarea)).toBe(true)
    expect(isEditableElement(select)).toBe(true)
    expect(isEditableElement(editableHost)).toBe(true)
    expect(isEditableElement(nestedSpan)).toBe(true)
    expect(isEditableElement(textboxChild)).toBe(true)
  })
})
