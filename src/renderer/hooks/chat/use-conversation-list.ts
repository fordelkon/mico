import { desktopApi } from '@renderer/api'
import type { Conversation } from '@renderer/types/chat'
import * as React from 'react'

type ConversationListStore = {
  conversations: Conversation[]
  isLoading: boolean
  /** Adopts the persisted list the first time it loads, without clobbering newer state. */
  seedConversations: (loaded: Conversation[]) => void
  addConversation: (conversation: Conversation) => void
  removeConversation: (conversationId: string) => void
  touchConversationActivity: (conversationId: string, at: number) => void
  applyConversationTitle: (conversationId: string, title: string) => void
}

/** Owns the workspace's conversation list: bootstrap, ordering metadata, and title updates. */
function useConversationList(): ConversationListStore {
  const [conversations, setConversations] = React.useState<Conversation[]>([])
  const [isLoading, setIsLoading] = React.useState(true)

  const seedConversations = React.useCallback((loaded: Conversation[]): void => {
    setConversations((current) => {
      if (!current.length) return loaded
      const seen = new Set(current.map(({ id }) => id))
      return [...current, ...loaded.filter(({ id }) => !seen.has(id))]
    })
  }, [])

  const addConversation = React.useCallback((conversation: Conversation): void => {
    setConversations((current) => {
      const previous = current.find(({ id }) => id === conversation.id)
      if (!previous) return [...current, conversation]
      if (
        previous.branchId === conversation.branchId &&
        previous.branchName === conversation.branchName
      )
        return current
      return current.map((item) =>
        item === previous
          ? { ...item, branchId: conversation.branchId, branchName: conversation.branchName }
          : item
      )
    })
  }, [])

  const removeConversation = React.useCallback((conversationId: string): void => {
    setConversations((current) =>
      current.filter((conversation) => conversation.id !== conversationId)
    )
  }, [])

  const touchConversationActivity = React.useCallback(
    (conversationId: string, at: number): void => {
      setConversations((current) =>
        current.map((conversation) =>
          conversation.id === conversationId
            ? { ...conversation, lastActivityAt: at }
            : conversation
        )
      )
    },
    []
  )

  const applyConversationTitle = React.useCallback(
    (conversationId: string, title: string): void => {
      setConversations((current) =>
        current.map((conversation) =>
          conversation.id === conversationId ? { ...conversation, title } : conversation
        )
      )
    },
    []
  )

  React.useEffect(() => {
    let active = true

    void desktopApi.sessions.list().then(
      (sessions) => {
        if (!active) return

        seedConversations(
          sessions.map(({ id, branchId, title, projectId, cwd, lastActivityAt }) => ({
            id,
            branchId,
            title,
            projectId,
            cwd,
            lastActivityAt
          }))
        )
        setIsLoading(false)
      },
      () => {
        if (active) {
          setIsLoading(false)
        }
      }
    )

    return () => {
      active = false
    }
  }, [seedConversations])

  return {
    conversations,
    isLoading,
    seedConversations,
    addConversation,
    removeConversation,
    touchConversationActivity,
    applyConversationTitle
  }
}

export { useConversationList, type ConversationListStore }
