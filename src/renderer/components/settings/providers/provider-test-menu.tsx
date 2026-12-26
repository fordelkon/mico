import { Button, Spinner } from '@mico/ui'
import type { CatalogModel } from '@renderer/components/providers/provider-library'
import { CheckCircle2Icon, ChevronDownIcon, CircleXIcon } from 'lucide-react'
import type * as React from 'react'

import { SearchableSelectListbox } from '../searchable-select-listbox'

type ProviderTestState = 'error' | 'idle' | 'success' | 'testing'

function ProviderTestMenu({
  disabled,
  hasModels,
  isTesting,
  models,
  onTestModel,
  providerLabel,
  testState
}: {
  disabled?: boolean
  hasModels: boolean
  isTesting: boolean
  models: CatalogModel[]
  onTestModel: (modelId: string) => void
  providerLabel: string
  testState: ProviderTestState
}): React.JSX.Element {
  return (
    <SearchableSelectListbox
      align="end"
      contentClassName="w-72"
      disabled={disabled || isTesting}
      emptyMessage="No models found."
      getItemKey={(model) => model.id}
      getItemText={(model) => model.name}
      items={models}
      listboxLabel={`${providerLabel} models`}
      onSelect={(model) => onTestModel(model.modelId)}
      searchLabel={`Search ${providerLabel} models`}
      searchPlaceholder="Search models"
      trigger={
        <Button
          aria-label={`Test ${providerLabel} model`}
          className="group/test-menu h-8 gap-1.5 rounded-lg border-border-subtle bg-surface-primary px-2.5 text-xs font-medium hover:bg-surface-hover"
          disabled={disabled || !hasModels}
          ink={false}
          type="button"
          variant="outline"
        >
          {testState === 'testing' ? (
            <Spinner aria-label={`Testing ${providerLabel} model`} className="size-3.5" />
          ) : testState === 'success' ? (
            <CheckCircle2Icon
              aria-label={`${providerLabel} model test succeeded`}
              className="size-3.5 text-success"
            />
          ) : testState === 'error' ? (
            <CircleXIcon
              aria-label={`${providerLabel} model test failed`}
              className="size-3.5 text-destructive"
            />
          ) : null}
          <span>Test</span>
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3 text-text-tertiary transition-transform duration-150 ease-out group-data-[state=open]/test-menu:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      }
    />
  )
}

export { ProviderTestMenu, type ProviderTestState }
