import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  IconTooltipButton,
  Toggle
} from '@mico/ui'
import { ProviderIcon } from '@renderer/components/providers/provider-icon'
import type { CatalogModel } from '@renderer/components/providers/provider-library'
import type { CustomProvider, ModelProvider } from '@shared/data/schemas/provider'
import { CheckCircle2Icon, Trash2Icon } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert } from '../settings-shell'
import { ProviderTestMenu, type ProviderTestState } from './provider-test-menu'
import type { ProviderStatus } from './use-providers-section'

function formatDuration(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(2)} s` : `${Math.round(ms)} ms`
}

interface ProviderDetailHeaderProps {
  providerId: ModelProvider
  providerLabel: string
  customProvider?: CustomProvider
  enabled: boolean
  canTest: boolean
  hasModels: boolean
  isTestingModel: boolean
  testState: ProviderTestState
  models: CatalogModel[]
  isDeleteDialogOpen: boolean
  status: ProviderStatus
  saveError: string | null
  onDeleteDialogOpenChange: (open: boolean) => void
  onDeleteCustomProvider: () => void
  onTestModel: (modelId: string) => void
  onToggleEnabled: (enabled: boolean) => void
  onRetrySave: () => void
}

const ProviderDetailPanel = React.memo(function ProviderDetailPanel({
  providerId,
  providerLabel,
  customProvider,
  enabled,
  canTest,
  hasModels,
  isTestingModel,
  testState,
  models,
  isDeleteDialogOpen,
  status,
  saveError,
  onDeleteDialogOpenChange,
  onDeleteCustomProvider,
  onTestModel,
  onToggleEnabled,
  onRetrySave
}: ProviderDetailHeaderProps): React.JSX.Element {
  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-[1_1_10rem] items-center gap-3">
          <ProviderIcon
            className="size-6 shrink-0 rounded-md"
            customIcon={customProvider?.icon}
            providerId={providerId}
          />
          <h2
            className="min-w-0 truncate font-serif text-xl leading-tight font-semibold tracking-heading text-text-primary"
            title={providerLabel}
          >
            {providerLabel}
          </h2>
        </div>
        <div className="flex min-h-9 max-w-full flex-wrap items-center gap-2.5">
          {customProvider ? (
            <>
              <IconTooltipButton
                className="rounded-lg text-text-tertiary transition-[background-color,color,transform] duration-150 ease-out hover:bg-danger-surface hover:text-danger active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
                icon={<Trash2Icon aria-hidden="true" />}
                ink={false}
                label={`Delete ${providerLabel}`}
                onClick={() => onDeleteDialogOpenChange(true)}
                size="icon-sm"
                type="button"
                variant="ghost"
              />
              <AlertDialog onOpenChange={onDeleteDialogOpenChange} open={isDeleteDialogOpen}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete {providerLabel}?</AlertDialogTitle>
                    <AlertDialogDescription>
                      This removes the provider and its fetched models from Mico.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel ink={false}>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      ink={false}
                      onClick={onDeleteCustomProvider}
                      variant="destructive"
                    >
                      Delete provider
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          ) : null}
          <ProviderTestMenu
            disabled={!canTest}
            hasModels={hasModels}
            isTesting={isTestingModel}
            models={models}
            onTestModel={onTestModel}
            providerLabel={providerLabel}
            testState={testState}
          />
          <Toggle
            aria-label={`Enable ${providerLabel}`}
            checked={enabled}
            ink={false}
            onCheckedChange={onToggleEnabled}
          />
        </div>
      </header>
      {status?.kind === 'success' ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums"
          role="status"
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-success">
            <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
            {status.message}
          </span>
          {status.metrics ? (
            <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-0.5 text-text-tertiary">
              <span>{formatDuration(status.metrics.durationMs)}</span>
              {status.metrics.timeToFirstTokenMs !== undefined ? (
                <span>{formatDuration(status.metrics.timeToFirstTokenMs)} first token</span>
              ) : null}
              {status.metrics.tokensPerSecond !== undefined ? (
                <span>{status.metrics.tokensPerSecond.toFixed(1)} tokens/sec</span>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : status?.kind === 'error' ? (
        <SettingsAlert className="mt-4" variant="destructive">
          {status.message}
        </SettingsAlert>
      ) : null}
      {saveError ? (
        <SettingsAlert
          action={
            <Button ink={false} onClick={onRetrySave} size="sm" type="button" variant="outline">
              Retry saving
            </Button>
          }
          className="mt-5"
          variant="destructive"
        >
          {saveError}
        </SettingsAlert>
      ) : null}
    </>
  )
})

export { ProviderDetailPanel }
