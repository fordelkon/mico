import type { SkillDocument } from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import { loadError, type Skill } from './skill-presentation'

type InlineContentEntry = {
  readonly status: 'loading' | 'loaded' | 'error'
  readonly document?: SkillDocument
  readonly error?: string
}

function useSkillInlineContent(projectId: string | undefined, scopeKey: string) {
  const [inlineState, setInlineState] = React.useState<{
    scopeKey: string
    expandedIds: string[]
    content: Record<string, InlineContentEntry>
  }>({ scopeKey: '', expandedIds: [], content: {} })

  const expandedInline = inlineState.scopeKey === scopeKey ? inlineState.expandedIds : []
  const inlineContent = inlineState.scopeKey === scopeKey ? inlineState.content : {}
  const expandedInlineSet = new Set(expandedInline)

  const loadInlineDocument = (skill: Skill): void => {
    if (!projectId) return
    const targetScopeKey = scopeKey
    setInlineState((prev) => {
      const base =
        prev.scopeKey === targetScopeKey
          ? prev
          : { scopeKey: targetScopeKey, expandedIds: [], content: {} }
      return {
        ...base,
        content: { ...base.content, [skill.id]: { status: 'loading' } }
      }
    })
    void desktopApi.skills.readDocument({ projectId, skillId: skill.id }).then(
      (document) => {
        setInlineState((prev) => {
          if (prev.scopeKey !== targetScopeKey) return prev
          return {
            ...prev,
            content: { ...prev.content, [skill.id]: { status: 'loaded', document } }
          }
        })
      },
      (err) => {
        setInlineState((prev) => {
          if (prev.scopeKey !== targetScopeKey) return prev
          return {
            ...prev,
            content: {
              ...prev.content,
              [skill.id]: {
                status: 'error',
                error: loadError(cleanIpcMessage(err, ''), 'SKILL.md')
              }
            }
          }
        })
      }
    )
  }

  const toggleInlineContent = (skill: Skill): void => {
    const isOpen = expandedInlineSet.has(skill.id)
    if (isOpen) {
      setInlineState((prev) =>
        prev.scopeKey === scopeKey
          ? { ...prev, expandedIds: prev.expandedIds.filter((id) => id !== skill.id) }
          : prev
      )
      return
    }
    setInlineState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev : { scopeKey, expandedIds: [], content: {} }
      return {
        ...base,
        expandedIds: base.expandedIds.includes(skill.id)
          ? base.expandedIds
          : [...base.expandedIds, skill.id]
      }
    })
    const existing = inlineContent[skill.id]
    if (!existing || existing.status === 'error') {
      loadInlineDocument(skill)
    }
  }

  return {
    expandedInlineSet,
    inlineContent,
    loadInlineDocument,
    toggleInlineContent
  }
}

export { type InlineContentEntry, useSkillInlineContent }
