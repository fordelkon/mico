import {
  type CodeDocumentPickerDependencies,
  pickCodeDocuments
} from '@main/attachments/code-document-picker'
import { IpcError } from '@mico/protocol'
import { IpcChannel } from '@shared/IpcChannel'
import type { SecretConsumer } from '@shared/ipc/schemas/secrets'

import type { DomainHandlers, IpcServices } from './types'

type DesktopChannel =
  | IpcChannel.Preferences_Get
  | IpcChannel.Preferences_Update
  | IpcChannel.Preferences_MigrateLegacy
  | IpcChannel.Secrets_Manage
  | IpcChannel.SystemSettings_Manage
  | IpcChannel.WindowControls_Close
  | IpcChannel.WindowControls_IsFocused
  | IpcChannel.WindowControls_IsFullscreen
  | IpcChannel.WindowControls_IsMaximized
  | IpcChannel.WindowControls_Maximize
  | IpcChannel.WindowControls_Minimize
  | IpcChannel.WindowControls_ToggleFullscreen
  | IpcChannel.WindowControls_Unmaximize
  | IpcChannel.Appearance_SetPreference
  | IpcChannel.Appearance_GetThemeState
  | IpcChannel.Appearance_SetThemePreferences
  | IpcChannel.Attachments_PickCodeDocuments

type DesktopHandlerServices = Pick<
  IpcServices,
  | 'activity'
  | 'appearancePreferences'
  | 'mcp'
  | 'models'
  | 'preferences'
  | 'secretVault'
  | 'systemSettings'
>

function createDesktopHandlers(
  {
    activity,
    appearancePreferences,
    mcp,
    models,
    preferences,
    secretVault,
    systemSettings
  }: DesktopHandlerServices,
  dependencies: CodeDocumentPickerDependencies
): DomainHandlers<DesktopChannel> {
  const getSecretConsumers = (secretId: string): SecretConsumer[] => [
    ...(models.getSecretConsumers?.(secretId) ?? []),
    ...(mcp.getSecretConsumers?.(secretId) ?? [])
  ]
  const onSecretChanged = (secretId: string): void => {
    models.invalidateCache?.()
    mcp.invalidateSecret?.(secretId)
  }

  return {
    [IpcChannel.Preferences_Get]: () => preferences.get(),
    [IpcChannel.Preferences_Update]: async (patch) => {
      const saved = await preferences.update(patch)
      activity.sync()
      return saved
    },
    [IpcChannel.Preferences_MigrateLegacy]: async (payload) => {
      const saved = preferences.migrateLegacy
        ? await preferences.migrateLegacy(payload)
        : preferences.get()
      activity.sync()
      return saved
    },
    [IpcChannel.Secrets_Manage]: (request) => {
      if (!secretVault) {
        throw new IpcError('UNAVAILABLE', 'Secret vault is unavailable.')
      }
      return secretVault.manage(request, { getConsumers: getSecretConsumers, onSecretChanged })
    },
    [IpcChannel.SystemSettings_Manage]: (request, { window }) =>
      systemSettings.manage(request, window),

    [IpcChannel.WindowControls_Close]: (_input, { window }) => window.close(),
    [IpcChannel.WindowControls_IsFocused]: (_input, { window }) => window.isFocused(),
    [IpcChannel.WindowControls_IsFullscreen]: (_input, { window }) => window.isFullScreen(),
    [IpcChannel.WindowControls_IsMaximized]: (_input, { window }) => window.isMaximized(),
    [IpcChannel.WindowControls_Maximize]: (_input, { window }) => window.maximize(),
    [IpcChannel.WindowControls_Minimize]: (_input, { window }) => window.minimize(),
    [IpcChannel.WindowControls_ToggleFullscreen]: (_input, { window }) =>
      window.setFullScreen(!window.isFullScreen()),
    [IpcChannel.WindowControls_Unmaximize]: (_input, { window }) => window.unmaximize(),

    [IpcChannel.Appearance_SetPreference]: (input) =>
      appearancePreferences.setAppearancePreference(input),
    [IpcChannel.Appearance_GetThemeState]: () => appearancePreferences.getThemeState(),
    [IpcChannel.Appearance_SetThemePreferences]: (input) =>
      appearancePreferences.setThemePreferences(input),

    [IpcChannel.Attachments_PickCodeDocuments]: (_input, { window }) =>
      pickCodeDocuments(window, dependencies)
  }
}

export { createDesktopHandlers }
