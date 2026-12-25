import { fireEvent, render, screen } from '@testing-library/react'
import * as React from 'react'
import type { ExtraProps } from 'streamdown'
import { describe, expect, it, vi } from 'vitest'

import { followFootnote, scopeFootnotes } from './markdown-footnotes'

type MarkdownElement = NonNullable<ExtraProps['node']>
type ElementChild = MarkdownElement['children'][number]

function createElement(
  tagName: string,
  properties: MarkdownElement['properties'],
  children: ElementChild[] = []
): MarkdownElement {
  return {
    type: 'element',
    tagName,
    properties,
    children
  }
}

describe('markdown-footnotes', () => {
  it('user scopes footnote refs and backrefs when citations share a reply, then IDs, hrefs, and ARIA links are namespaced', () => {
    const firstRef = createElement('a', {
      dataFootnoteRef: '',
      id: 'user-content-fnref-1',
      href: '#fn-1',
      target: '_blank'
    })
    const secondRef = createElement('a', {
      dataFootnoteRef: '',
      id: 'user-content-fnref-1-2',
      href: '#user-content-fn-1',
      target: '_blank'
    })
    const externalLink = createElement('a', {
      id: 'regular-heading-link',
      href: 'https://example.com',
      target: '_blank'
    })
    const nonFragmentRef = createElement('a', {
      dataFootnoteRef: '',
      href: 'https://example.com/note',
      target: '_blank'
    })
    const backref1 = createElement('a', {
      dataFootnoteBackref: '',
      href: '#fnref-1',
      target: '_blank'
    })
    const backref2 = createElement('a', {
      dataFootnoteBackref: '',
      href: '#user-content-fnref-1-2'
    })
    const footnoteItem = createElement('li', { id: 'user-content-fn-1' }, [backref1, backref2])
    const footnoteHeading = createElement('h2', { id: 'user-content-footnote-label' })
    const footnotesSection = createElement('section', { dataFootnotes: '' }, [
      footnoteHeading,
      createElement('ol', {}, [footnoteItem])
    ])

    const root = {
      children: [
        { type: 'text' as const, value: 'Prose text' },
        createElement('p', {}, [firstRef, secondRef, externalLink, nonFragmentRef]),
        footnotesSection
      ]
    }

    scopeFootnotes('reply-1')(root)

    expect(firstRef.properties).toEqual({
      dataFootnoteRef: '',
      id: 'reply-1-user-content-fnref-1',
      href: '#reply-1-user-content-fn-1',
      ariaDescribedBy: ['reply-1-user-content-footnote-label']
    })
    expect(secondRef.properties).toEqual({
      dataFootnoteRef: '',
      id: 'reply-1-user-content-fnref-1-2',
      href: '#reply-1-user-content-fn-1',
      ariaDescribedBy: ['reply-1-user-content-footnote-label']
    })
    expect(externalLink.properties).toEqual({
      id: 'regular-heading-link',
      href: 'https://example.com',
      target: '_blank'
    })
    expect(nonFragmentRef.properties).toEqual({
      dataFootnoteRef: '',
      href: 'https://example.com/note',
      target: '_blank',
      ariaDescribedBy: ['reply-1-user-content-footnote-label']
    })
    expect(footnoteHeading.properties.id).toBe('reply-1-user-content-footnote-label')
    expect(footnoteItem.properties.id).toBe('reply-1-user-content-fn-1')
    expect(footnoteItem.properties.tabIndex).toBe(-1)
    expect(backref1.properties).toEqual({
      dataFootnoteBackref: '',
      href: '#reply-1-user-content-fnref-1'
    })
    expect(backref2.properties).toEqual({
      dataFootnoteBackref: '',
      href: '#reply-1-user-content-fnref-1-2'
    })
  })

  it('user clicks a footnote link when the target belongs to the same reply, then focus and scroll jump inside that container only', () => {
    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          'div',
          { className: 'mico-markdown' },
          React.createElement('a', { href: '#reply-1-fn-1', onClick: followFootnote }, 'Same note'),
          React.createElement(
            'a',
            { href: '#outside-fn-1', onClick: followFootnote },
            'Outside note'
          ),
          React.createElement(
            'a',
            { href: '#missing-target', onClick: followFootnote },
            'Missing note'
          ),
          React.createElement('li', { id: 'reply-1-fn-1', tabIndex: -1 }, 'Scoped target')
        ),
        React.createElement('div', { id: 'outside-fn-1', tabIndex: -1 }, 'Other reply target')
      )
    )

    const target = screen.getByText('Scoped target')
    const outsideTarget = screen.getByText('Other reply target')
    const focusSpy = vi.spyOn(target, 'focus')
    const scrollSpy = vi.spyOn(target, 'scrollIntoView')
    const outsideFocusSpy = vi.spyOn(outsideTarget, 'focus')

    const sameClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    fireEvent(screen.getByRole('link', { name: 'Same note' }), sameClick)
    expect(sameClick.defaultPrevented).toBe(true)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' })

    const outsideClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    fireEvent(screen.getByRole('link', { name: 'Outside note' }), outsideClick)
    expect(outsideClick.defaultPrevented).toBe(true)
    expect(outsideFocusSpy).not.toHaveBeenCalled()

    const missingClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    fireEvent(screen.getByRole('link', { name: 'Missing note' }), missingClick)
    expect(missingClick.defaultPrevented).toBe(true)
  })

  it('user renders plain markdown without footnotes when scopeFootnotes is active, then AST nodes remain untouched', () => {
    const link = createElement('a', {
      dataFootnoteRef: '',
      id: 'user-content-fnref-1',
      href: '#fn-1'
    })
    const root = { children: [createElement('p', {}, [link])] }

    scopeFootnotes('reply-plain')(root, { value: 'Plain paragraph with no footnote tokens.' })

    expect(link.properties.id).toBe('user-content-fnref-1')
    expect(link.properties.href).toBe('#fn-1')
  })
})
