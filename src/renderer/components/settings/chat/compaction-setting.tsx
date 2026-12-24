import { RadioSelect } from '@mico/ui'
import type { DesktopSettings } from '@shared/ipc/schemas/preferences'
import type * as React from 'react'
import { SettingsRow } from '../settings-row'

function CompactionSetting({
  value,
  saving,
  update
}: {
  value: DesktopSettings
  saving: boolean
  update: (next: DesktopSettings) => Promise<boolean>
}): React.JSX.Element {
  return (
    <SettingsRow
      title="Auto-compaction"
      tooltip={
        value.autoCompaction === 'off'
          ? 'Use /compact to summarize completed turns. Requests over budget will stop.'
          : value.autoCompaction === 'default'
            ? 'Summarizes older turns when estimated or reported input exceeds the budget.'
            : 'Summarizes older turns before a new reply when estimated input reaches this share of the budget.'
      }
    >
      <RadioSelect
        align="end"
        aria-label="Auto-compaction"
        disabled={saving}
        ink={false}
        onValueChange={(autoCompaction) => void update({ ...value, autoCompaction })}
        options={[
          { value: 'default', label: 'Default' },
          { value: '70', label: '70%' },
          { value: '80', label: '80%' },
          { value: '90', label: '90%' },
          { value: 'off', label: 'Off' }
        ]}
        value={value.autoCompaction}
      />
    </SettingsRow>
  )
}

export { CompactionSetting }
