---- MODULE CompactionTurnAdmission ----
\* Maps to: packages/coding-agent/src/runtime/compaction/compactor.ts (SessionCompactor),
\*          packages/coding-agent/src/runtime/compaction/automatic.ts (compactPendingContext),
\*          packages/coding-agent/src/runtime/turn/admission.ts (createTurnAdmission),
\*          packages/coding-agent/src/runtime/turn/executor.ts (TurnExecutor),
\*          packages/coding-agent/src/runtime/turn/mid-turn-compaction.ts (createMidTurnCompactionController),
\*          packages/coding-agent/src/runtime/coding-agent.ts (CodingAgent.beginShutdown),
\*          src/main/ai/session/sqlite-session-store.ts (SqliteSessionStore),
\*          src/main/ai/session/journal/checkpoints.ts (SessionCheckpoints)
EXTENDS Integers, TLC

CONSTANT MaxTurns, MaxCompactions, MaxAutoFailures

TurnIds == 1..MaxTurns
Profiles == {1, 2}
TurnPhases == {"idle", "admitting", "auto_compacting", "running", "mid_turn_compacting"}
CompPhases == {"idle", "running"}
CompTriggers == {"none", "manual", "auto", "mid_turn"}

VARIABLES sessionDeleted, shutdown,
          turnPhase, turnsAllocated, turnsCompleted, activeTurnId, failedTurnId,
          hasUnknownOutcome, turnPin,
          midTurnCompacted, midTurnCheckpointCommitted,
          compPhase, compTrigger, compGateHeld, compAborted,
          compCapturedSeq, compCapturedProfile, compAttempts,
          attemptAccepted, attemptNotice,
          latestCheckpointSeq, sessionProfile, autoFailures

vars == <<sessionDeleted, shutdown,
          turnPhase, turnsAllocated, turnsCompleted, activeTurnId, failedTurnId,
          hasUnknownOutcome, turnPin,
          midTurnCompacted, midTurnCheckpointCommitted,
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
  /\ midTurnCompacted = FALSE
  /\ midTurnCheckpointCommitted = FALSE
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
                 midTurnCompacted, midTurnCheckpointCommitted,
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
                 midTurnCompacted, midTurnCheckpointCommitted,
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
                 midTurnCompacted, midTurnCheckpointCommitted,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* Mid-turn compaction runs at most once per active running turn after all tool
   calls have settled (~hasUnknownOutcome), reusing the active run's ownership so manual
   compaction and session deletion remain strictly mutually exclusive. *)
StartMidTurnCompaction ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ turnPhase = "running"
  /\ activeTurnId > 0
  /\ ~hasUnknownOutcome
  /\ compPhase = "idle"
  /\ ~compGateHeld
  /\ ~midTurnCompacted
  /\ autoFailures < MaxAutoFailures
  /\ compAttempts < MaxCompactions
  /\ turnPhase' = "mid_turn_compacting"
  /\ compPhase' = "running"
  /\ compTrigger' = "mid_turn"
  /\ compGateHeld' = TRUE
  /\ compAborted' = FALSE
  /\ compCapturedSeq' = turnsCompleted
  /\ compCapturedProfile' = sessionProfile
  /\ compAttempts' = compAttempts + 1
  /\ midTurnCompacted' = TRUE
  /\ attemptAccepted' = FALSE
  /\ attemptNotice' = FALSE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 midTurnCheckpointCommitted,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* An outcome can become unsettled while the asynchronous summarizer is running.
   The commit guard must check again, even when only the working context would change. *)
ToolOutcomeBecomesUnknown ==
  /\ turnPhase = "mid_turn_compacting"
  /\ ~hasUnknownOutcome
  /\ hasUnknownOutcome' = TRUE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, turnPin, midTurnCompacted, midTurnCheckpointCommitted,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice, latestCheckpointSeq, sessionProfile, autoFailures>>

(* An accepted summary replaces working context. Only new completed history advances
   durable coverage, so the first turn can use a summary without writing a checkpoint. *)
CommitMidTurnCompaction ==
  /\ turnPhase = "mid_turn_compacting"
  /\ compPhase = "running"
  /\ compTrigger = "mid_turn"
  /\ ~compAborted
  /\ ~hasUnknownOutcome
  /\ compCapturedSeq = turnsCompleted
  /\ compCapturedProfile = sessionProfile
  /\ latestCheckpointSeq' =
       IF compCapturedSeq > latestCheckpointSeq THEN compCapturedSeq ELSE latestCheckpointSeq
  /\ midTurnCheckpointCommitted' = (compCapturedSeq > latestCheckpointSeq)
  /\ attemptAccepted' = TRUE
  /\ autoFailures' = 0
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ turnPhase' = "running"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 midTurnCompacted,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptNotice, sessionProfile>>

(* Aborts or fails mid-turn compaction, recording a durable notice, releasing the compaction
   gate, and returning control to the active turn so it can continue or settle cleanly.
   Cancellations do not trip the auto-compaction failure circuit breaker. *)
AbortMidTurnCompaction ==
  /\ turnPhase = "mid_turn_compacting"
  /\ compPhase = "running"
  /\ compTrigger = "mid_turn"
  /\ attemptNotice' = TRUE
  /\ autoFailures' =
       IF compAborted
       THEN autoFailures
       ELSE IF autoFailures < MaxAutoFailures THEN autoFailures + 1 ELSE MaxAutoFailures
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ turnPhase' = "running"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 midTurnCompacted, midTurnCheckpointCommitted,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, latestCheckpointSeq, sessionProfile>>

(* User switches session model profile while a compaction is generating a summary. *)
SwitchProfile ==
  /\ ~sessionDeleted
  /\ ~shutdown
  /\ compPhase = "running"
  /\ sessionProfile = compCapturedProfile
  /\ sessionProfile' = IF sessionProfile = 1 THEN 2 ELSE 1
  /\ UNCHANGED <<sessionDeleted, shutdown, turnPhase, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 midTurnCompacted, midTurnCheckpointCommitted,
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
                 midTurnCompacted, midTurnCheckpointCommitted,
                 compPhase, compTrigger, compGateHeld,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

(* Accepts manual/auto checkpoint only if not aborted, no unknown tool outcomes, and source/profile unchanged. *)
CompactionAccept ==
  /\ compPhase = "running"
  /\ compTrigger \in {"manual", "auto"}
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
                 midTurnCompacted, midTurnCheckpointCommitted,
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
                 midTurnCompacted, midTurnCheckpointCommitted,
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
                 midTurnCompacted, midTurnCheckpointCommitted,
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
                 midTurnCompacted, midTurnCheckpointCommitted,
                 compAborted, compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, latestCheckpointSeq, sessionProfile>>

(* Cancelled manual/auto compaction records a durable cancel notice without tripping the auto breaker. *)
CompactionSettleCancel ==
  /\ compPhase = "running"
  /\ compTrigger \in {"manual", "auto"}
  /\ compAborted
  /\ attemptNotice' = TRUE
  /\ compPhase' = "idle"
  /\ compTrigger' = "none"
  /\ compGateHeld' = FALSE
  /\ turnPhase' = IF turnPhase = "auto_compacting" THEN "idle" ELSE turnPhase
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 activeTurnId, failedTurnId, hasUnknownOutcome, turnPin,
                 midTurnCompacted, midTurnCheckpointCommitted,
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
       /\ midTurnCompacted' = FALSE
       /\ midTurnCheckpointCommitted' = FALSE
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
                 midTurnCompacted, midTurnCheckpointCommitted,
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
  /\ midTurnCompacted' = FALSE
  /\ midTurnCheckpointCommitted' = FALSE
  /\ turnPhase' = "running"
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnsCompleted,
                 failedTurnId, hasUnknownOutcome, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

CompleteTurn ==
  /\ turnPhase = "running"
  /\ ~hasUnknownOutcome
  /\ turnPhase' = "idle"
  /\ turnsCompleted' = IF activeTurnId > turnsCompleted THEN activeTurnId ELSE turnsCompleted
  /\ activeTurnId' = 0
  /\ failedTurnId' = 0
  /\ hasUnknownOutcome' = FALSE
  /\ midTurnCompacted' = FALSE
  /\ midTurnCheckpointCommitted' = FALSE
  /\ UNCHANGED <<sessionDeleted, shutdown, turnsAllocated, turnPin,
                 compPhase, compTrigger, compGateHeld, compAborted,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

FailTurnClean ==
  /\ turnPhase = "running"
  /\ ~hasUnknownOutcome
  /\ turnPhase' = "idle"
  /\ failedTurnId' = activeTurnId
  /\ activeTurnId' = 0
  /\ hasUnknownOutcome' = FALSE
  /\ midTurnCompacted' = FALSE
  /\ midTurnCheckpointCommitted' = FALSE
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
  /\ midTurnCompacted' = FALSE
  /\ midTurnCheckpointCommitted' = FALSE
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
  /\ midTurnCompacted' = FALSE
  /\ midTurnCheckpointCommitted' = FALSE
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
                 midTurnCompacted, midTurnCheckpointCommitted,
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
                 midTurnCompacted, midTurnCheckpointCommitted,
                 compPhase, compTrigger, compGateHeld,
                 compCapturedSeq, compCapturedProfile, compAttempts,
                 attemptAccepted, attemptNotice,
                 latestCheckpointSeq, sessionProfile, autoFailures>>

CompactionSettle ==
  \/ CompactionAccept
  \/ CommitMidTurnCompaction
  \/ AbortMidTurnCompaction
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
  \/ StartMidTurnCompaction
  \/ ToolOutcomeBecomesUnknown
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
  /\ midTurnCompacted \in BOOLEAN
  /\ midTurnCheckpointCommitted \in BOOLEAN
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
  /\ (compTrigger = "mid_turn") <=> (turnPhase = "mid_turn_compacting")
  /\ (turnPhase = "mid_turn_compacting") => (activeTurnId > 0 /\ midTurnCompacted)
  /\ (midTurnCheckpointCommitted => midTurnCompacted)
  /\ compGateHeld <=> (compPhase = "running")
  /\ sessionDeleted => (turnPhase = "idle" /\ compPhase = "idle" /\ ~compGateHeld)

NoContradictoryOutcome ==
  ~(attemptAccepted /\ attemptNotice)

CheckpointIntegrity ==
  /\ latestCheckpointSeq <= turnsCompleted
  /\ \A t \in TurnIds : t <= turnsAllocated => turnPin[t] <= latestCheckpointSeq

Invariants ==
  /\ TypeInvariant
  /\ MutualExclusion
  /\ NoContradictoryOutcome
  /\ CheckpointIntegrity

PinImmutability ==
  [][\A t \in TurnIds : t <= turnsAllocated => turnPin'[t] = turnPin[t]]_vars

NoNewSummary ==
  /\ attemptAccepted' => attemptAccepted
  /\ latestCheckpointSeq' = latestCheckpointSeq
  /\ midTurnCheckpointCommitted' => midTurnCheckpointCommitted

NoAcceptWithUnknown ==
  [][hasUnknownOutcome => NoNewSummary]_vars

NoAcceptAfterAbort ==
  [][compAborted => NoNewSummary]_vars

NoAcceptOnProfileDrift ==
  [][(compPhase = "running" /\ sessionProfile # compCapturedProfile) => NoNewSummary]_vars

MidTurnCheckpointMatchesCoverage ==
  [][(turnPhase = "mid_turn_compacting" /\ turnPhase' = "running") =>
      /\ (midTurnCheckpointCommitted' <=> (attemptAccepted' /\ turnsCompleted > latestCheckpointSeq))
      /\ latestCheckpointSeq' = IF midTurnCheckpointCommitted' THEN turnsCompleted ELSE latestCheckpointSeq]_vars

CircuitBlocksAutoCompaction ==
  [][autoFailures >= MaxAutoFailures =>
      ~(compPhase = "idle" /\ compPhase' = "running" /\ compTrigger' \in {"auto", "mid_turn"})]_vars

MidTurnCompactionAtMostOncePerTurn ==
  [][(midTurnCompacted /\ activeTurnId > 0 /\ activeTurnId' = activeTurnId) =>
      ~(compPhase = "idle" /\ compPhase' = "running" /\ compTrigger' = "mid_turn")]_vars

CompactionGateEventuallyReleases ==
  compGateHeld ~> ~compGateHeld

MidTurnCompactionEventuallySettles ==
  (turnPhase = "mid_turn_compacting") ~> (turnPhase = "running")

RunningTurnEventuallySettles ==
  (turnPhase = "running") ~> (turnPhase = "idle")
====
