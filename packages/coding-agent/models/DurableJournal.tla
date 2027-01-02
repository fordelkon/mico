---- MODULE DurableJournal ----
\* Maps to: src/main/ai/session/journal/{tool-journal,tool-journal-reconcile}.ts,
\*          src/main/ai/session/runs.ts (SessionRuns),
\*          packages/coding-agent/src/tools/registry/registry.ts (ToolRegistry),
\*          packages/coding-agent/src/tools/registry/settlement.ts (executePrepared, settleExecution)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxAttempts, MaxCalls

Phases == {"idle", "running", "completed", "failed", "cancelled", "interrupted"}
TerminalPhases == {"completed", "failed", "cancelled", "interrupted"}
CallIds == 1..MaxCalls

VARIABLES runPhase, attempt, accepted, started, settled, unknown, reconciled, goalOwned,
          terminalWritten, eventSeq
vars == <<runPhase, attempt, accepted, started, settled, unknown, reconciled, goalOwned,
          terminalWritten, eventSeq>>

CanRetry ==
  /\ runPhase \in {"failed", "interrupted"}
  /\ unknown = {}
  /\ ~goalOwned
  /\ attempt < MaxAttempts

Init ==
  /\ runPhase = "idle"
  /\ attempt = 0
  /\ accepted = {}
  /\ started = {}
  /\ settled = {}
  /\ unknown = {}
  /\ reconciled = {}
  /\ goalOwned \in BOOLEAN
  /\ terminalWritten = FALSE
  /\ eventSeq = 0

StartInitial ==
  /\ runPhase = "idle"
  /\ attempt < MaxAttempts
  /\ runPhase' = "running"
  /\ attempt' = 1
  /\ accepted' = {}
  /\ started' = {}
  /\ settled' = {}
  /\ unknown' = {}
  /\ terminalWritten' = FALSE
  /\ eventSeq' = eventSeq + 1

AcceptCall(call) ==
  /\ runPhase = "running"
  /\ call \in CallIds
  /\ call \notin accepted
  /\ accepted' = accepted \cup {call}
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<runPhase, attempt, started, settled, unknown, terminalWritten>>

StartCall(call) ==
  /\ runPhase = "running"
  /\ call \in accepted
  /\ call \notin started
  /\ call \notin settled
  /\ started' = started \cup {call}
  /\ unknown' = unknown \cup {call}
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<runPhase, attempt, accepted, settled, terminalWritten>>

(* Normal settlement of an executed tool call clears its unknown status. *)
SettleStartedCall(call) ==
  /\ runPhase = "running"
  /\ call \in started
  /\ call \notin settled
  /\ settled' = settled \cup {call}
  /\ unknown' = unknown \ {call}
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<runPhase, attempt, accepted, started, terminalWritten>>

(* Validation-failed, blocked, or denied calls settle without recording tool_execution_started. *)
SettleUnstartedCall(call) ==
  /\ runPhase = "running"
  /\ call \in accepted
  /\ call \notin started
  /\ call \notin settled
  /\ settled' = settled \cup {call}
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<runPhase, attempt, accepted, started, unknown, terminalWritten>>

Complete ==
  /\ runPhase = "running"
  /\ accepted = settled
  /\ started \subseteq settled
  /\ runPhase' = "completed"
  /\ terminalWritten' = TRUE
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<attempt, accepted, started, settled, unknown>>

Fail ==
  /\ runPhase = "running"
  /\ runPhase' = "failed"
  /\ terminalWritten' = TRUE
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<attempt, accepted, started, settled, unknown>>

Cancel ==
  /\ runPhase = "running"
  /\ runPhase' = "cancelled"
  /\ terminalWritten' = TRUE
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<attempt, accepted, started, settled, unknown>>

RecoverInterrupted ==
  /\ runPhase = "running"
  /\ runPhase' = "interrupted"
  /\ terminalWritten' = TRUE
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<attempt, accepted, started, settled, unknown>>

(* An idle session can record evidence for one interrupted call at a time.
   All three human verdicts resolve the same barrier. None dispatches a tool. *)
Reconcile(call) ==
  /\ runPhase \in TerminalPhases
  /\ call \in unknown
  /\ unknown' = unknown \ {call}
  /\ reconciled' = reconciled \cup {call}
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<runPhase, attempt, accepted, started, settled, terminalWritten>>

(* Call slots are local to an attempt. Goal-owned work must return through Goals. *)
Retry ==
  /\ CanRetry
  /\ runPhase' = "running"
  /\ attempt' = attempt + 1
  /\ accepted' = {}
  /\ started' = {}
  /\ settled' = {}
  /\ reconciled' = {}
  /\ terminalWritten' = FALSE
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED <<unknown, goalOwned>>

Terminated ==
  /\ runPhase \in TerminalPhases
  /\ ~CanRetry
  /\ UNCHANGED vars

RunAction ==
  \/ StartInitial
  \/ (\E call \in CallIds : AcceptCall(call))
  \/ (\E call \in CallIds : StartCall(call))
  \/ (\E call \in CallIds : SettleStartedCall(call))
  \/ (\E call \in CallIds : SettleUnstartedCall(call))
  \/ Complete
  \/ Fail
  \/ Cancel
  \/ RecoverInterrupted
  \/ Terminated

Next ==
  /\ UNCHANGED goalOwned
  /\ \/ (RunAction /\ UNCHANGED reconciled)
     \/ (\E call \in CallIds : Reconcile(call))
     \/ Retry

Spec == Init /\ [][Next]_vars

PhaseInvariant == runPhase \in Phases
AttemptInvariant == attempt \in 0..MaxAttempts
CallOrderInvariant == started \subseteq accepted /\ settled \subseteq accepted
UnknownInvariant ==
  /\ reconciled \subseteq (started \ settled)
  /\ unknown = started \ (settled \cup reconciled)
TerminalInvariant == terminalWritten <=> (runPhase \in TerminalPhases)

Invariants ==
  /\ PhaseInvariant
  /\ AttemptInvariant
  /\ CallOrderInvariant
  /\ UnknownInvariant
  /\ TerminalInvariant

NoRetryWithUnknown ==
  [][unknown # {} => attempt' = attempt]_vars

(* Each post-terminal append accounts for exactly one previously unknown call.
   The original attempt's execution history remains sealed. *)
TerminalHistorySealed ==
  [][(runPhase \in TerminalPhases /\ runPhase' = runPhase) =>
      (/\ UNCHANGED <<attempt, accepted, started, settled>>
       /\ unknown' \subseteq unknown
       /\ Cardinality(unknown \ unknown') = 1
       /\ eventSeq' = eventSeq + 1)]_vars

RetryEligibility ==
  []((ENABLED Retry) <=> (runPhase \in {"failed", "interrupted"} /\ ~goalOwned /\
                          started \subseteq (settled \cup reconciled) /\ attempt < MaxAttempts))

EventSeqMonotone ==
  [][eventSeq' >= eventSeq]_vars

CompleteOnlyWhenSettled ==
  [][(runPhase' = "completed") => (accepted = settled /\ started \subseteq settled)]_vars
====
