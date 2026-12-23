import { ShieldCheck } from 'lucide-react'
import type * as React from 'react'

import { useReadingEditor } from '../appearances/reading-preferences'
import { SettingsSegmentedControl } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsCardAlert } from '../settings-shell'

function DefaultPermissionSetting(): React.JSX.Element {
  const { preferences, save, error } = useReadingEditor()
  return (
    <>
      <SettingsRow
        help="Ask before editing files or accept ordinary workspace edits automatically. Protected files and shell commands still require approval."
        icon={<ShieldCheck />}
        title="File edits in new chats"
      >
        <SettingsSegmentedControl
          aria-label="File edits in new chats"
          onValueChange={(defaultPermissionMode) => save({ defaultPermissionMode })}
          options={[
            { value: 'default', label: 'Ask' },
            { value: 'acceptEdits', label: 'Accept edits' }
          ]}
          value={preferences.defaultPermissionMode}
        />
      </SettingsRow>
      {error && <SettingsCardAlert>{error}</SettingsCardAlert>}
    </>
  )
}

export { DefaultPermissionSetting }
