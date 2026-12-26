import { isMacPlatform } from '@renderer/api'
import { isEditableElement } from '@renderer/lib'
import type { Conversation } from '@renderer/types/chat'
import * as React from 'react'

type UseSidebarShortcutsOptions = {
  settingsActive: boolean
  settingsSearchInputRef: React.RefObject<HTMLInputElement | null>
  shortcutTargets: readonly Conversation[]
  onOpenSearch: () => void
  onNewChat: () => void
  onOpenSettings: () => void
  onBackFromSettings: () => void
  onSelectConversation: (conversationId: string) => void
}

function useSidebarShortcuts({
  settingsActive,
  settingsSearchInputRef,
  shortcutTargets,
  onOpenSearch,
  onNewChat,
  onOpenSettings,
  onBackFromSettings,
  onSelectConversation
}: UseSidebarShortcutsOptions): boolean {
  const [commandKeyPressed, setCommandKeyPressed] = React.useState(false)

  // Keep application shortcuts available while focus is inside navigation or the composer.
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const isMacOS = isMacPlatform()
      const modifierPressed = isMacOS ? event.metaKey : event.ctrlKey
      if (
        !modifierPressed ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.defaultPrevented
      )
        return

      const key = event.key.toLowerCase()
      if (key !== 'n' && key !== 'k' && key !== ',') return

      event.preventDefault()
      if (key === 'k') onOpenSearch()
      else if (key === ',') {
        if (settingsActive) onBackFromSettings()
        else onOpenSettings()
      } else onNewChat()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onBackFromSettings, onNewChat, onOpenSearch, onOpenSettings, settingsActive])

  // Focus the Settings search input on Cmd/Ctrl+F or '/' (when not editing text) while in Settings.
  React.useEffect(() => {
    if (!settingsActive) return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      const isMacOS = isMacPlatform()
      const modifierPressed = isMacOS ? event.metaKey : event.ctrlKey
      const isFindShortcut =
        modifierPressed && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f'
      const isSlashShortcut =
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key === '/' &&
        !isEditableElement(event.target) &&
        !isEditableElement(document.activeElement)

      if (!isFindShortcut && !isSlashShortcut) return

      event.preventDefault()
      settingsSearchInputRef.current?.focus()
      settingsSearchInputRef.current?.select()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [settingsActive, settingsSearchInputRef])

  // Windows and Linux shells reserve Win/Super+digit for the taskbar/dock, so they use Alt.
  React.useEffect(() => {
    const isMacOS = isMacPlatform()
    const modifierHeld = (event: KeyboardEvent): boolean => (isMacOS ? event.metaKey : event.altKey)
    const otherModifierHeld = (event: KeyboardEvent): boolean =>
      isMacOS
        ? event.ctrlKey || event.altKey || event.shiftKey
        : event.ctrlKey || event.shiftKey || event.metaKey

    const handleKeyDown = (event: KeyboardEvent): void => {
      const active = modifierHeld(event) && !otherModifierHeld(event)
      setCommandKeyPressed(active)

      if (!active || event.isComposing || event.defaultPrevented || !/^[1-9]$/.test(event.key))
        return

      const conversation = shortcutTargets[Number(event.key) - 1]
      if (!conversation) return

      event.preventDefault()
      onSelectConversation(conversation.id)
    }
    const handleKeyUp = (event: KeyboardEvent): void => {
      const modifierReleased = isMacOS
        ? event.key === 'Meta' || !event.metaKey
        : event.key === 'Alt' || !event.altKey
      if (modifierReleased) setCommandKeyPressed(false)
    }
    const handleWindowBlur = (): void => setCommandKeyPressed(false)

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [onSelectConversation, shortcutTargets])

  return commandKeyPressed
}

export { useSidebarShortcuts }
