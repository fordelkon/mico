import { ShieldCheck } from 'lucide-react'
import type * as React from 'react'
import { usePreferences } from '@renderer/hooks/use-preferences'

import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert } from '../settings-shell'

function DefaultPermissionSetting(): React.JSX.Element {
  const { value, saving, error, patch } = usePreferences('agents')
  return (
    <>
      <SettingsRow
        help="Ask before editing files or accept ordinary workspace edits automatically. Protected files and shell commands still require approval."
        icon={<ShieldCheck />}
        title="File edits in new chats"
      >
        <SettingsSegmentedControl
          aria-label="File edits in new chats"
          disabled={saving || !value}
          onValueChange={(defaultPermissionMode) => {
            void patch({ defaultPermissionMode })
          }}
          options={[
            { value: 'default', label: 'Ask' },
            { value: 'acceptEdits', label: 'Accept edits' }
          ]}
          value={value?.defaultPermissionMode ?? 'default'}
        />
      </SettingsRow>
      {error && <SettingsCardAlert>{error}</SettingsCardAlert>}
    </>
  )
}

export { DefaultPermissionSetting }
