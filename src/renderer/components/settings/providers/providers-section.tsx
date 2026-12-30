import type { ModelProvider } from '@shared/data/schemas/provider'
import * as React from 'react'

import { useSettingsNavigation } from '../settings-navigation'
import { ProviderConnectionFields } from './provider-connection-fields'
import { ProviderDetailPanel } from './provider-detail-panel'
import { ProviderModelsSection } from './provider-models-section'
import { useProvidersSection } from './use-providers-section'

function ProvidersSection({
  onCustomProviderRemoved,
  providerId
}: {
  onCustomProviderRemoved: (providerId: ModelProvider) => void
  providerId: ModelProvider
}): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const state = useProvidersSection({ providerId, onCustomProviderRemoved })
  const onManageSecrets = React.useMemo(
    () => (navigate ? () => navigate('secrets') : undefined),
    [navigate]
  )
  const { deleteCustomProvider, saveCustomProvider, testModel } = state
  const handleDeleteCustomProvider = React.useCallback((): void => {
    void deleteCustomProvider()
  }, [deleteCustomProvider])
  const handleRetrySave = React.useCallback((): void => {
    saveCustomProvider()
  }, [saveCustomProvider])
  const handleTestModel = React.useCallback(
    (modelId: string): void => {
      void testModel(modelId)
    },
    [testModel]
  )

  return (
    <section aria-label="Provider configuration" className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-6 py-5 sm:px-8">
        <ProviderDetailPanel
          canTest={Boolean(state.providerConfiguration)}
          customProvider={state.customProvider}
          enabled={state.configuration.enabled}
          hasModels={state.hasModels}
          isDeleteDialogOpen={state.isDeleteDialogOpen}
          isTestingModel={state.isTestingModel}
          models={state.models}
          onDeleteCustomProvider={handleDeleteCustomProvider}
          onDeleteDialogOpenChange={state.setIsDeleteDialogOpen}
          onRetrySave={handleRetrySave}
          onTestModel={handleTestModel}
          onToggleEnabled={state.toggleEnabled}
          providerId={providerId}
          providerLabel={state.providerLabel}
          saveError={state.saveError}
          status={state.status}
          testState={state.testState}
        />
        <div className="mt-5 space-y-7">
          <ProviderConnectionFields
            activeSecretHeaders={state.activeSecretHeaders}
            apiKeyLink={state.apiKeyLink}
            apiKeySecretId={state.apiKeySecretId}
            customProvider={state.customProvider}
            displayedApiKey={state.fieldText.apiKey}
            displayedBaseUrl={state.displayedBaseUrl}
            displayedName={state.fieldText.name}
            endpointPreview={state.endpointPreview}
            fieldErrors={state.fieldErrors}
            hasSecretsApi={state.hasSecretsApi}
            headerCustomizedCount={state.headerCustomizedCount}
            headersText={state.headersText}
            isApiKeyVisible={state.isApiKeyVisible}
            isCreatingSecret={state.isCreatingSecret}
            keyMode={state.keyMode}
            missingBoundSecret={state.missingBoundSecret}
            newSecretError={state.newSecretError}
            newSecretName={state.newSecretName}
            newSecretValue={state.newSecretValue}
            onApiKeyChange={state.updateManualApiKey}
            onBaseUrlBlur={state.handleBaseUrlBlur}
            onBaseUrlChange={state.updateBaseUrl}
            onCloseCreateSecret={() => state.setIsCreatingSecret(false)}
            onCreateInlineSecret={() => void state.createInlineSecret()}
            onHeadersBlur={state.handleHeadersBlur}
            onHeadersChange={state.handleHeadersChange}
            onManageSecrets={onManageSecrets}
            onNameChange={state.updateCustomName}
            onNewSecretNameChange={state.setNewSecretName}
            onNewSecretValueChange={state.setNewSecretValue}
            onResetHeaders={state.resetAllHeaders}
            onSaveCustomProvider={state.saveCustomProvider}
            onSecretHeadersChange={state.applySecretHeaders}
            onSwitchKeyMode={state.switchKeyMode}
            onToggleApiKeyVisible={state.toggleApiKeyVisible}
            onToggleCreateSecret={() => {
              if (state.isCreatingSecret) state.setIsCreatingSecret(false)
              else state.openInlineNewSecret()
            }}
            providerId={providerId}
            savingSecret={state.savingSecret}
            secretOptions={state.secretOptions}
            secrets={state.secrets}
          />
          <ProviderModelsSection
            isCustomProvider={Boolean(state.customProvider)}
            onFetchStart={state.handleFetchStart}
            onStatusChange={state.setStatus}
            protocol={state.protocol}
            providerConfiguration={state.providerConfiguration}
            providerId={providerId}
            providerLabel={state.providerLabel}
          />
        </div>
      </div>
    </section>
  )
}

export { ProvidersSection }
