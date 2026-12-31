type SessionSensitivityTier = 'none' | 'workspace_source' | 'sensitive_secret'

interface StoredSessionTaint {
  readonly privateDataRead: boolean
  readonly untrustedExternalIngested: boolean
  readonly sensitivityTier?: SessionSensitivityTier
  readonly taintedTurnId?: string | null
  readonly declassifiedAtTx?: number | null
}

interface StoredSessionTaintUpdate {
  readonly privateDataRead?: boolean
  readonly untrustedExternalIngested?: boolean
  readonly sensitivityTier?: SessionSensitivityTier
  readonly taintedTurnId?: string | null
  readonly declassifiedAtTx?: number | null
}

export type { SessionSensitivityTier, StoredSessionTaint, StoredSessionTaintUpdate }
