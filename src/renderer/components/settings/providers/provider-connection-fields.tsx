import {
  Button,
  Field,
  FieldError,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  Textarea
} from '@mico/ui'
import type {
  CustomProvider,
  ModelProvider,
  ProviderSecretHeader
} from '@shared/data/schemas/provider'
import type { SecretEntry } from '@shared/ipc/schemas/secrets'
import { ArrowRightIcon, ExternalLinkIcon, EyeIcon, EyeOffIcon, PlusIcon } from 'lucide-react'
import type * as React from 'react'

import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsHelpTip,
  SettingsSectionCard
} from '../settings-shell'
import {
  apiFormatHints,
  customProviderApiFormats,
  ProviderIconPicker
} from './provider-icon-picker'
import { SecretHeadersEditor } from './secret-headers-editor'
import type { ApiKeySource, ProviderFieldErrors } from './use-providers-section'

const API_KEY_SOURCE_OPTIONS: readonly SegmentedOption<ApiKeySource>[] = [
  { value: 'manual', label: 'Manual key' },
  { value: 'secret', label: 'Saved secret' }
]

interface ProviderConnectionFieldsProps {
  providerId: ModelProvider
  customProvider?: CustomProvider
  displayedName?: string
  displayedBaseUrl: string
  displayedApiKey?: string
  endpointPreview: string | null
  apiKeyLink: { label: string; url: string } | null
  apiKeySecretId?: string
  keyMode: ApiKeySource
  isApiKeyVisible: boolean
  fieldErrors: ProviderFieldErrors
  secrets: readonly SecretEntry[]
  hasSecretsApi: boolean
  secretOptions: ReadonlyArray<{ value: string; label: string }>
  missingBoundSecret: boolean
  isCreatingSecret: boolean
  newSecretName: string
  newSecretValue: string
  newSecretError: string | null
  savingSecret: boolean
  headersText: string
  headerCustomizedCount: number
  activeSecretHeaders: readonly ProviderSecretHeader[]
  onNameChange: (nextName: string) => void
  onBaseUrlChange: (nextBaseUrl: string) => void
  onBaseUrlBlur: () => void
  onApiKeyChange: (nextKey: string) => void
  onToggleApiKeyVisible: () => void
  onSwitchKeyMode: (mode: ApiKeySource) => void
  onSaveCustomProvider: (updates?: Partial<Omit<CustomProvider, 'id'>>) => void
  onToggleCreateSecret: () => void
  onCloseCreateSecret: () => void
  onNewSecretNameChange: (value: string) => void
  onNewSecretValueChange: (value: string) => void
  onCreateInlineSecret: () => void
  onHeadersChange: (value: string) => void
  onHeadersBlur: () => void
  onSecretHeadersChange: (next: ProviderSecretHeader[]) => void
  onResetHeaders: () => void
  onManageSecrets?: () => void
}

function ProviderConnectionFields({
  providerId,
  customProvider,
  displayedName,
  displayedBaseUrl,
  displayedApiKey,
  endpointPreview,
  apiKeyLink,
  apiKeySecretId,
  keyMode,
  isApiKeyVisible,
  fieldErrors,
  secrets,
  hasSecretsApi,
  secretOptions,
  missingBoundSecret,
  isCreatingSecret,
  newSecretName,
  newSecretValue,
  newSecretError,
  savingSecret,
  headersText,
  headerCustomizedCount,
  activeSecretHeaders,
  onNameChange,
  onBaseUrlChange,
  onBaseUrlBlur,
  onApiKeyChange,
  onToggleApiKeyVisible,
  onSwitchKeyMode,
  onSaveCustomProvider,
  onToggleCreateSecret,
  onCloseCreateSecret,
  onNewSecretNameChange,
  onNewSecretValueChange,
  onCreateInlineSecret,
  onHeadersChange,
  onHeadersBlur,
  onSecretHeadersChange,
  onResetHeaders,
  onManageSecrets
}: ProviderConnectionFieldsProps): React.JSX.Element {
  return (
    <SettingsSectionCard
      anchorId="settings-providers-connection"
      aria-label="Connection"
      contentClassName="overflow-hidden rounded-xl"
      padded={false}
    >
      <div className="space-y-3 p-4">
        {customProvider ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
            <Field invalid={Boolean(fieldErrors.name)}>
              <FieldLabel htmlFor={`${providerId}-name`}>Provider name</FieldLabel>
              <Input
                aria-describedby={fieldErrors.name ? `${providerId}-name-error` : undefined}
                aria-invalid={fieldErrors.name ? true : undefined}
                id={`${providerId}-name`}
                ink={false}
                onBlur={() => onSaveCustomProvider()}
                onChange={(event) => onNameChange(event.target.value)}
                value={displayedName ?? customProvider.name}
              />
              <FieldError id={`${providerId}-name-error`} ink={false}>
                {fieldErrors.name}
              </FieldError>
            </Field>
            <fieldset aria-label="Provider icon" className="space-y-1.5">
              <legend className="text-sm font-medium text-foreground">Icon</legend>
              <ProviderIconPicker
                onValueChange={(icon) => onSaveCustomProvider({ icon })}
                value={customProvider.icon}
              />
            </fieldset>
          </div>
        ) : null}

        <Field invalid={Boolean(fieldErrors.baseUrl)}>
          <FieldLabel htmlFor={`${providerId}-base-url`}>Base URL</FieldLabel>
          <Input
            aria-describedby={fieldErrors.baseUrl ? `${providerId}-base-url-error` : undefined}
            aria-invalid={fieldErrors.baseUrl ? true : undefined}
            className="font-mono"
            data-settings-hit="providers-api-keys"
            id={`${providerId}-base-url`}
            ink={false}
            onBlur={onBaseUrlBlur}
            onChange={(event) => onBaseUrlChange(event.target.value)}
            value={displayedBaseUrl}
          />
          <FieldError id={`${providerId}-base-url-error`} ink={false}>
            {fieldErrors.baseUrl}
          </FieldError>
          {endpointPreview ? (
            <p
              className="truncate font-mono text-[11px] text-text-tertiary"
              title={endpointPreview}
            >
              Resolved endpoint: {endpointPreview}
            </p>
          ) : null}
        </Field>

        {customProvider ? (
          <>
            <Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLabel htmlFor={`${providerId}-api-key`}>API key (optional)</FieldLabel>
                <SettingsSegmentedControl
                  aria-label="API key source"
                  onValueChange={onSwitchKeyMode}
                  options={API_KEY_SOURCE_OPTIONS}
                  value={keyMode}
                />
              </div>
              {keyMode === 'manual' && apiKeySecretId ? (
                <p className="text-xs text-text-secondary">
                  Your saved secret remains active until you enter a manual key.
                </p>
              ) : keyMode === 'secret' && customProvider.apiKey ? (
                <p className="text-xs text-text-secondary">
                  Your manual key remains active until you select a saved secret.
                </p>
              ) : null}

              {keyMode === 'manual' ? (
                <InputGroup
                  className="border-border-subtle bg-surface-primary shadow-none"
                  ink={false}
                >
                  <InputGroupInput
                    className="font-mono"
                    id={`${providerId}-api-key`}
                    onBlur={() => onSaveCustomProvider()}
                    onChange={(event) => onApiKeyChange(event.target.value)}
                    type={isApiKeyVisible ? 'text' : 'password'}
                    value={displayedApiKey ?? customProvider.apiKey ?? ''}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      aria-label={isApiKeyVisible ? 'Hide API key' : 'Show API key'}
                      aria-pressed={isApiKeyVisible}
                      ink={false}
                      onClick={onToggleApiKeyVisible}
                      size="icon-xs"
                    >
                      {isApiKeyVisible ? (
                        <EyeOffIcon aria-hidden="true" />
                      ) : (
                        <EyeIcon aria-hidden="true" />
                      )}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <RadioSelect
                      aria-label="Saved API key secret"
                      className="min-w-0 flex-1 justify-between [&_span]:truncate"
                      disabled={secrets.length === 0 && !customProvider.apiKeySecretId}
                      ink={false}
                      onValueChange={(nextId) => {
                        onSaveCustomProvider({
                          apiKey: undefined,
                          apiKeySecretId: nextId || undefined
                        })
                      }}
                      options={secretOptions}
                      value={customProvider.apiKeySecretId ?? ''}
                    />
                    {hasSecretsApi ? (
                      <Button
                        ink={false}
                        onClick={onToggleCreateSecret}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <PlusIcon aria-hidden="true" className="size-3.5" />
                        New secret
                      </Button>
                    ) : null}
                    {onManageSecrets ? (
                      <Button
                        ink={false}
                        onClick={onManageSecrets}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        Manage secrets
                        <ArrowRightIcon className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                  {isCreatingSecret ? (
                    <div className="space-y-2.5 rounded-lg border border-border-subtle bg-surface-well p-3">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <Input
                          aria-label="New secret name"
                          className="h-8 font-mono text-xs"
                          disabled={savingSecret}
                          ink={false}
                          onChange={(event) => onNewSecretNameChange(event.target.value)}
                          placeholder="OPENAI_API_KEY"
                          value={newSecretName}
                        />
                        <Input
                          aria-label="New secret value"
                          autoComplete="off"
                          className="h-8 font-mono text-xs"
                          disabled={savingSecret}
                          ink={false}
                          onChange={(event) => onNewSecretValueChange(event.target.value)}
                          placeholder="Paste API key value"
                          type="password"
                          value={newSecretValue}
                        />
                      </div>
                      {newSecretError ? (
                        <p className="text-xs text-danger" role="alert">
                          {newSecretError}
                        </p>
                      ) : null}
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          disabled={savingSecret}
                          ink={false}
                          onClick={onCloseCreateSecret}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          Cancel
                        </Button>
                        <Button
                          disabled={savingSecret || !newSecretName.trim() || !newSecretValue}
                          ink={false}
                          onClick={onCreateInlineSecret}
                          size="xs"
                          type="button"
                          variant="default"
                        >
                          {savingSecret ? 'Saving…' : 'Save secret'}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  {missingBoundSecret ? (
                    <SettingsAlert role="note" variant="warning">
                      The previously bound secret was deleted. Choose another secret or switch back
                      to a manual key.
                    </SettingsAlert>
                  ) : null}
                </div>
              )}

              {apiKeyLink ? (
                <p className="text-xs text-text-tertiary">
                  Get API key from{' '}
                  <a
                    className="inline-flex items-center gap-1 font-medium text-brand hover:underline"
                    href={apiKeyLink.url}
                    rel="noreferrer"
                    target="_blank"
                  >
                    <span>{apiKeyLink.label}</span>
                    <ExternalLinkIcon aria-hidden="true" className="size-3" />
                  </a>
                </p>
              ) : null}
            </Field>

            <fieldset aria-label="API format" className="space-y-1.5">
              <legend className="text-sm font-medium text-foreground">API format</legend>
              <RadioSelect
                align="start"
                aria-label="API format"
                ink={false}
                onValueChange={(apiFormat) => onSaveCustomProvider({ apiFormat })}
                options={customProviderApiFormats}
                value={customProvider.apiFormat}
              />
              <p className="text-[12px] leading-[1.45] text-text-tertiary">
                {apiFormatHints[customProvider.apiFormat]}
              </p>
            </fieldset>
          </>
        ) : null}
      </div>

      <div className="border-t border-border-hairline">
        <SettingsAdvancedDisclosure
          revealFor={['providers-headers']}
          contentClassName="space-y-3 p-4"
          customizedCount={headerCustomizedCount}
          onReset={onResetHeaders}
          resetLabel="Clear headers"
          title="Custom headers & secrets"
        >
          <Field invalid={Boolean(fieldErrors.headers)}>
            <div className="flex items-center gap-1.5">
              <FieldLabel htmlFor={`${providerId}-headers`}>Custom headers</FieldLabel>
              <SettingsHelpTip
                content="Provide a JSON object mapping header names to string values."
                label="About custom headers"
              />
            </div>
            <Textarea
              aria-describedby={fieldErrors.headers ? `${providerId}-headers-error` : undefined}
              aria-invalid={Boolean(fieldErrors.headers) || undefined}
              className="min-h-24 font-mono text-xs"
              data-settings-hit="providers-headers"
              id={`${providerId}-headers`}
              ink={false}
              onBlur={onHeadersBlur}
              onChange={(event) => onHeadersChange(event.target.value)}
              placeholder={'{\n  "User-Agent": "Mico"\n}'}
              spellCheck={false}
              value={headersText}
            />
            <FieldError id={`${providerId}-headers-error`} ink={false}>
              {fieldErrors.headers}
            </FieldError>
          </Field>
          <SecretHeadersEditor
            onChange={onSecretHeadersChange}
            onManageSecrets={onManageSecrets}
            secretHeaders={activeSecretHeaders}
            secrets={secrets}
          />
        </SettingsAdvancedDisclosure>
      </div>
    </SettingsSectionCard>
  )
}

export { ProviderConnectionFields }
