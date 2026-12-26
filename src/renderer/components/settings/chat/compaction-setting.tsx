import { RadioSelect } from '@mico/ui'
import { getDesktopApi } from '@renderer/api'
import { usePreferences } from '@renderer/hooks/use-preferences'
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
  update?: (next: DesktopSettings) => Promise<boolean>
}): React.JSX.Element {
  const { patch } = usePreferences('desktop')

  const handleChange = (autoCompaction: DesktopSettings['autoCompaction']): void => {
    if (getDesktopApi()?.preferences) {
      void patch({ autoCompaction })
      return
    }
    void update?.({ ...value, autoCompaction })
  }

  return (
    <SettingsRow
      help={
        value.autoCompaction === 'off'
          ? 'Use /compact to summarize completed turns. Requests over budget will stop.'
          : value.autoCompaction === 'default'
            ? 'Summarizes older turns when estimated or reported input exceeds the budget.'
            : 'Summarizes older turns before a new reply when estimated input reaches this share of the budget.'
      }
      searchHit="chat-compaction"
      title="Auto-compaction"
    >
      <RadioSelect
        align="end"
        aria-label="Auto-compaction"
        disabled={saving}
        ink={false}
        onValueChange={handleChange}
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
