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

const SHORTCUT_HINT_HOLD_MS = 150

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
  const shortcutTargetsRef = React.useRef(shortcutTargets)
  const onSelectConversationRef = React.useRef(onSelectConversation)

  React.useLayoutEffect(() => {
    shortcutTargetsRef.current = shortcutTargets
    onSelectConversationRef.current = onSelectConversation
  }, [onSelectConversation, shortcutTargets])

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
  // Digit shortcuts execute immediately; the visual badge overlay waits for a brief hold so
  // rapid Cmd+C/V/Z chords never re-render the sidebar.
  React.useEffect(() => {
    let hintTimer: ReturnType<typeof window.setTimeout> | undefined
    let hintShown = false

    const cancelHintTimer = (): void => {
      if (hintTimer !== undefined) {
        window.clearTimeout(hintTimer)
        hintTimer = undefined
      }
    }

    const resetHints = (): void => {
      cancelHintTimer()
      if (hintShown) {
        hintShown = false
        setCommandKeyPressed(false)
      }
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      const isMacOS = isMacPlatform()
      const modifierHeld = isMacOS ? event.metaKey : event.altKey
      const otherModifierHeld = isMacOS
        ? event.ctrlKey || event.altKey || event.shiftKey
        : event.ctrlKey || event.shiftKey || event.metaKey
      const active = modifierHeld && !otherModifierHeld

      if (!active) {
        resetHints()
        return
      }

      const isModifierKeyOnly = isMacOS ? event.key === 'Meta' : event.key === 'Alt'
      if (isModifierKeyOnly) {
        if (!hintShown && hintTimer === undefined) {
          hintTimer = window.setTimeout(() => {
            hintTimer = undefined
            hintShown = true
            setCommandKeyPressed(true)
          }, SHORTCUT_HINT_HOLD_MS)
        }
        return
      }

      // Any chord pressed before the hold threshold (such as Cmd+C/V/Z) cancels
      // the pending badge reveal while leaving already-visible hints intact.
      cancelHintTimer()

      if (event.isComposing || event.defaultPrevented || !/^[1-9]$/.test(event.key)) return

      const conversation = shortcutTargetsRef.current[Number(event.key) - 1]
      if (!conversation) return

      event.preventDefault()
      onSelectConversationRef.current(conversation.id)
    }

    const handleKeyUp = (event: KeyboardEvent): void => {
      const isMacOS = isMacPlatform()
      const modifierReleased = isMacOS
        ? event.key === 'Meta' || !event.metaKey
        : event.key === 'Alt' || !event.altKey
      if (modifierReleased) resetHints()
    }

    const handleWindowBlur = (): void => resetHints()

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      cancelHintTimer()
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [])

  return commandKeyPressed
}

export { useSidebarShortcuts }
