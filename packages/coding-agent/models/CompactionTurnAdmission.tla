---- MODULE CompactionTurnAdmission ----
\* Maps to: packages/coding-agent/src/runtime/compaction/compactor.ts (SessionCompactor),
\*          packages/coding-agent/src/runtime/compaction/automatic.ts (compactPendingContext),
\*          packages/coding-agent/src/runtime/turn/admission.ts (createTurnAdmission),
\*          packages/coding-agent/src/runtime/turn/executor.ts (TurnExecutor),
\*          packages/coding-agent/src/runtime/coding-agent.ts (CodingAgent.beginShutdown),
\*          src/main/ai/session/sqlite-session-store.ts (SqliteSessionStore),
\*          src/main/ai/session/journal/checkpoints.ts (SessionCheckpoints)
EXTENDS Integers, TLC

CONSTANT MaxTurns, MaxCompactions, MaxAutoFailures

TurnIds == 1..MaxTurns
Profiles == {1, 2}
TurnPhases == {"idle", "admitting", "auto_compacting", "running"}
CompPhases == {"idle", "running"}
CompTriggers == {"none", "manual", "auto"}

VARIABLES sessionDeleted, shutdown,
          turnPhase, turnsAllocated, turnsCompleted, activeTurnId, failedTurnId,
          hasUnknownOutcome, turnPin,
          compPhase, compTrigger, compGateHeld, compAborted,
          compCapturedSeq, compCapturedProfile, compAttempts,
          attemptAccepted, attemptNotice,
          latestCheckpointSeq, sessionProfile, autoFailures

vars == <<sessionDeleted, shutdown,
          turnPhase, turnsAllocated, turnsCompleted, activeTurnId, failedTurnId,
          hasUnknownOutcome, turnPin,
          compPhase, compTrigger, compGateHeld, compAborted,
          compCapturedSeq, compCapturedProfile, compAttempts,
          attemptAccepted, attemptNotice,
          latestCheckpointSeq, sessionProfile, autoFailures>>

Init ==
  /\ sessionDeleted = FALSE
  /\ shutdown = FALSE
  /\ turnPhase = "idle"
  /\ turnsAllocated = 0
  /\ turnsCompleted = 0
  /\ activeTurnId = 0
  /\ failedTurnId = 0
  /\ hasUnknownOutcome = FALSE
  /\ turnPin = [t \in TurnIds |-> 0]
  /\ compPhase = "idle"
  /\ compTrigger = "none"
  /\ compGateHeld = FALSE
  /\ compAborted = FALSE
  /\ compCapturedSeq = 0
  /\ compCapturedProfile = 1
  /\ compAttempts = 0
  /\ attemptAccepted = FALSE
  /\ attemptNotice = FALSE
  /\ latestCheckpointSeq = 0
  /\ sessionProfile = 1
  /\ autoFailures = 0

(* Manual compaction acquires the per-session gate only when the session is idle. *)
StartManualCompaction ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ turnPhase = "idle"
  /\ compPhase = "idle"
  /\ ~compGateHeld
  /\ turnsCompleted > latestCheckpointSeq
  /\ compAttempts < MaxCompactions
  /\ compPhase' = "running"
  /\ compTrigger' = "manual"
  /\ compGateHeld' = TRUE
  /\ compAborted' = FALSE
  /\ compCapturedSeq' = turnsCompleted
  /\ compCapturedProfile' = sessionProfile
  /\ compAttempts' = compAttempts + 1
  /\ attemptAccepted' = FALSE
  /\ attemptNotice' = FALSE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* Turn admission begins before a SQLite run row exists; manual compaction & delete are blocked. *)
BeginTurnAdmission ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ turnPhase = "idle"
  /\ compPhase = "idle"
  /\ ~compGateHeld
  /\ turnsAllocated < MaxTurns
  /\ turnPhase' = "admitting"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* Automatic compaction runs inside turn admission when the 3-failure circuit breaker is closed. *)
StartAutoCompaction ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ turnPhase = "admitting"
  /\ compPhase = "idle"
  /\ ~compGateHeld
  /\ turnsCompleted > latestCheckpointSeq
  /\ autoFailures < MaxAutoFailures
  /\ compAttempts < MaxCompactions
  /\ turnPhase' = "auto_compacting"
  /\ compPhase' = "running"
  /\ compTrigger' = "auto"
  /\ compGateHeld' = TRUE
  /\ compAborted' = FALSE
  /\ compCapturedSeq' = turnsCompleted
  /\ compCapturedProfile' = sessionProfile
  /\ compAttempts' = compAttempts + 1
  /\ attemptAccepted' = FALSE
  /\ attemptNotice' = FALSE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* User switches session model profile while a compaction is generating a summary. *)
SwitchProfile ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ compPhase = "running"
  /\ sessionProfile = compCapturedProfile
  /\ sessionProfile' = IF sessionProfile = 1 THEN 2 ELSE 1
  /\ UNCHANGED <<sessionDeleted, shutdown, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, autoFailures>>

(* Cancellation signal arrives while compaction is running. *)
CompactionAbortSignal ==
  /\ compPhase = "running"
  /\ ~compAborted
  /\ compAborted' = TRUE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* Accepts checkpoint only if not aborted, no unknown tool outcomes, and source/profile unchanged. *)
CompactionAccept ==
  /\ compPhase = "running"
  /\ ~compAborted
  /\ ~hasUnknownOutcome
  /\ compCapturedSeq = turnsCompleted
  /\ compCapturedProfile = sessionProfile
  /\ compCapturedSeq > latestCheckpointSeq
  /\ latestCheckpointSeq' = compCapturedSeq
  /\ attemptAccepted' = TRUE
  /\ autoFailures' = 0
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ turnPhase' = IF turnPhase = "auto_compacting" THEN "admitting" ELSE turnPhase
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptNotice, sessionProfile>>

(* Manual compaction fails (provider error, profile drift, or unknown outcome) -> durable notice. *)
CompactionFailManual ==
  /\ compPhase = "running"
  /\ compTrigger = "manual"
  /\ ~compAborted
  /\ attemptNotice' = TRUE
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, latestCheckpointSeq, sessionProfile, autoFailures>>

(* Auto compaction fails, increments breaker, and lets within-budget admission proceed. *)
CompactionFailAutoContinue ==
  /\ compPhase = "running"
  /\ compTrigger = "auto"
  /\ ~compAborted
  /\ attemptNotice' = TRUE
  /\ autoFailures' = IF autoFailures < MaxAutoFailures THEN autoFailures + 1 ELSE MaxAutoFailures
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ turnPhase' = "admitting"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, latestCheckpointSeq, sessionProfile>>

(* Auto compaction fails over budget, increments breaker, and rejects admission. *)
CompactionFailAutoReject ==
  /\ compPhase = "running"
  /\ compTrigger = "auto"
  /\ ~compAborted
  /\ attemptNotice' = TRUE
  /\ autoFailures' = IF autoFailures < MaxAutoFailures THEN autoFailures + 1 ELSE MaxAutoFailures
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ turnPhase' = "idle"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, latestCheckpointSeq, sessionProfile>>

(* Cancelled compaction records a durable cancel notice without tripping the auto breaker. *)
CompactionSettleCancel ==
  /\ compPhase = "running"
  /\ compAborted
  /\ attemptNotice' = TRUE
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ turnPhase' = IF turnPhase = "auto_compacting" THEN "idle" ELSE turnPhase
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, latestCheckpointSeq, sessionProfile, autoFailures>>

(* Admission commits a new turn and permanently pins the current latest checkpoint. *)
CommitTurnStart ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ turnPhase = "admitting"
  /\ ~compGateHeld
  /\ turnsAllocated < MaxTurns
  /\ LET nextTurn == turnsAllocated + 1
     IN
       /\ turnsAllocated' = nextTurn
       /\ activeTurnId' = nextTurn
       /\ failedTurnId' = 0
       /\ hasUnknownOutcome' = FALSE
       /\ turnPin' = [turnPin EXCEPT ![nextTurn] = latestCheckpointSeq]
       /\ turnPhase' = "running"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsCompleted,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

CancelTurnAdmission ==
  /\ turnPhase = "admitting"
  /\ turnPhase' = "idle"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* Retrying the latest failed turn preserves its original checkpoint pin. *)
BeginRetryTurn ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ turnPhase = "idle"
  /\ compPhase = "idle"
  /\ ~compGateHeld
  /\ failedTurnId > 0
  /\ ~hasUnknownOutcome
  /\ activeTurnId' = failedTurnId
  /\ turnPhase' = "running"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

CompleteTurn ==
  /\ turnPhase = "running"
  /\ turnPhase' = "idle"
  /\ turnsCompleted' = IF activeTurnId > turnsCompleted THEN activeTurnId ELSE turnsCompleted
  /\ activeTurnId' = 0
  /\ failedTurnId' = 0
  /\ hasUnknownOutcome' = FALSE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

FailTurnClean ==
  /\ turnPhase = "running"
  /\ turnPhase' = "idle"
  /\ failedTurnId' = activeTurnId
  /\ activeTurnId' = 0
  /\ hasUnknownOutcome' = FALSE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

FailTurnUnknown ==
  /\ turnPhase = "running"
  /\ turnPhase' = "idle"
  /\ failedTurnId' = activeTurnId
  /\ activeTurnId' = 0
  /\ hasUnknownOutcome' = TRUE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

CancelRunningTurn ==
  /\ turnPhase = "running"
  /\ turnPhase' = "idle"
  /\ activeTurnId' = 0
  /\ failedTurnId' = 0
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* deleteSession requires both executor idle and no active compaction gate. *)
DeleteSession ==
  /\ ~sessionDeleted
  /\ turnPhase = "idle"
  /\ compPhase = "idle"
  /\ ~compGateHeld
  /\ sessionDeleted' = TRUE
  /\ UNCHANGED <<shutdown, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* CodingAgent.beginShutdown closes turn admission and aborts running compactions. *)
BeginShutdown ==
  /\ ~shutdown
  /\ shutdown' = TRUE
  /\ compAborted' = IF compPhase = "running" THEN TRUE ELSE compAborted
  /\ UNCHANGED <<sessionDeleted, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

CompactionSettle ==
  \/ CompactionAccept
  \/ CompactionFailManual
  \/ CompactionFailAutoContinue
  \/ CompactionFailAutoReject
  \/ CompactionSettleCancel

TurnSettle ==
  \/ CompleteTurn
  \/ FailTurnClean
  \/ FailTurnUnknown
  \/ CancelRunningTurn

Terminated ==
  /\ (sessionDeleted \/ (shutdown /\ turnPhase = "idle" /\ compPhase = "idle" /\ ~compGateHeld))
  /\ UNCHANGED vars

Next ==
  \/ StartManualCompaction
  \/ BeginTurnAdmission
  \/ StartAutoCompaction
  \/ SwitchProfile
  \/ CompactionAbortSignal
  \/ CompactionSettle
  \/ CommitTurnStart
  \/ CancelTurnAdmission
  \/ BeginRetryTurn
  \/ TurnSettle
  \/ DeleteSession
  \/ BeginShutdown
  \/ Terminated

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(CompactionSettle)
  /\ WF_vars(TurnSettle)

TypeInvariant ==
  /\ sessionDeleted \in BOOLEAN
  /\ shutdown \in BOOLEAN
  /\ turnPhase \in TurnPhases
  /\ turnsAllocated \in 0..MaxTurns
  /\ turnsCompleted \in 0..turnsAllocated
  /\ activeTurnId \in 0..turnsAllocated
  /\ failedTurnId \in 0..turnsAllocated
  /\ hasUnknownOutcome \in BOOLEAN
  /\ \A t \in TurnIds : turnPin[t] \in 0..MaxTurns
  /\ compPhase \in CompPhases
  /\ compTrigger \in CompTriggers
  /\ compGateHeld \in BOOLEAN
  /\ compAborted \in BOOLEAN
  /\ compCapturedSeq \in 0..MaxTurns
  /\ compCapturedProfile \in Profiles
  /\ compAttempts \in 0..MaxCompactions
  /\ attemptAccepted \in BOOLEAN
  /\ attemptNotice \in BOOLEAN
  /\ latestCheckpointSeq \in 0..MaxTurns
  /\ sessionProfile \in Profiles
  /\ autoFailures \in 0..MaxAutoFailures

MutualExclusion ==
  /\ ~(compTrigger = "manual" /\ turnPhase # "idle")
  /\ ~(compPhase = "running" /\ turnPhase = "running")
  /\ (compTrigger = "auto") <=> (turnPhase = "auto_compacting")
  /\ compGateHeld <=> (compPhase = "running")
  /\ sessionDeleted => (turnPhase = "idle" /\ compPhase = "idle" /\ ~compGateHeld)

NoContradictoryOutcome ==
  ~(attemptAccepted /\ attemptNotice)

CheckpointIntegrity ==
  /\ latestCheckpointSeq <= turnsCompleted
  /\ \A t \in TurnIds : t <= turnsAllocated => turnPin[t] <= latestCheckpointSeq

CircuitBreakerSoundness ==
  autoFailures \in 0..MaxAutoFailures

Invariants ==
  /\ TypeInvariant
  /\ MutualExclusion
  /\ NoContradictoryOutcome
  /\ CheckpointIntegrity
  /\ CircuitBreakerSoundness

PinImmutability ==
  [][\A t \in TurnIds : t <= turnsAllocated => turnPin'[t] = turnPin[t]]_vars

NoAcceptWithUnknown ==
  [][hasUnknownOutcome => latestCheckpointSeq' = latestCheckpointSeq]_vars

NoAcceptAfterAbort ==
  [][compAborted => latestCheckpointSeq' = latestCheckpointSeq]_vars

NoAcceptOnProfileDrift ==
  [][(compPhase = "running" /\ sessionProfile # compCapturedProfile) =>
      latestCheckpointSeq' = latestCheckpointSeq]_vars

CircuitBlocksAutoCompaction ==
  [][autoFailures >= MaxAutoFailures =>
      ~(compPhase = "idle" /\ compPhase' = "running" /\ compTrigger' = "auto")]_vars

CompactionGateEventuallyReleases ==
  compGateHeld ~> ~compGateHeld

RunningTurnEventuallySettles ==
  (turnPhase = "running") ~> (turnPhase = "idle")
====
