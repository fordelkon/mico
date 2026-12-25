import { Button } from '@mico/ui'
import { type Appearance, type CodeThemeId, getCodeThemeLabel } from '@shared/theme/theme-registry'
import { ChevronDownIcon } from 'lucide-react'
import type * as React from 'react'

import { SearchableSelectListbox } from '../searchable-select-listbox'

type CodeThemeMenuProps = {
  appearance: Appearance
  codeThemes: readonly CodeThemeId[]
  id?: string
  labelledBy?: string
  onValueChange: (value: CodeThemeId) => void
  value: CodeThemeId
}

function CodeThemeMenu({
  appearance,
  codeThemes,
  id,
  labelledBy,
  onValueChange,
  value
}: CodeThemeMenuProps): React.JSX.Element {
  return (
    <SearchableSelectListbox
      align="end"
      contentClassName="w-64"
      emptyMessage="No code themes found."
      getItemKey={(item) => item}
      getItemText={(item) => getCodeThemeLabel(item)}
      items={codeThemes}
      listboxLabel={`${appearance} code themes`}
      onSelect={onValueChange}
      searchLabel={`Search ${appearance} code themes`}
      searchPlaceholder="Search code themes"
      selectedKey={value}
      trigger={
        <Button
          aria-label={id || labelledBy ? undefined : `${appearance} code theme`}
          aria-labelledby={labelledBy}
          className="group/code-theme h-9 min-w-36 justify-between rounded-lg border-border-subtle bg-surface-primary px-2.5 text-[13px] hover:bg-surface-hover"
          id={id}
          ink={false}
          type="button"
          variant="outline"
        >
          <span className="truncate">{getCodeThemeLabel(value)}</span>
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 ease-ll-out group-data-[state=open]/code-theme:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      }
    />
  )
}

export { CodeThemeMenu }
