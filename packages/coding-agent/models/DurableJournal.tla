---- MODULE DurableJournal ----
\* Maps to: src/main/ai/session/journal/tool-journal.ts (SessionToolJournal),
\*          src/main/ai/session/runs.ts (SessionRuns),
\*          packages/coding-agent/src/tools/registry.ts (ToolRegistry)
EXTENDS Integers, TLC

CONSTANT MaxAttempts, MaxCalls

Phases == {"idle", "running", "completed", "failed", "cancelled", "interrupted"}
TerminalPhases == {"completed", "failed", "cancelled", "interrupted"}
CallIds == 1..MaxCalls

VARIABLES runPhase, attempt, accepted, started, settled, unknown,
          terminalWritten, eventSeq
vars == <<runPhase, attempt, accepted, started, settled, unknown,
          terminalWritten, eventSeq>>

CanRetry ==
  /\ runPhase \in {"failed", "interrupted"}
  /\ unknown = {}
  /\ attempt < MaxAttempts

Init ==
  /\ runPhase = "idle"
  /\ attempt = 0
  /\ accepted = {}
  /\ started = {}
  /\ settled = {}
  /\ unknown = {}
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

(* Retry is permitted only when turn-wide unknown outcomes are empty. *)
Retry ==
  /\ CanRetry
  /\ runPhase' = "running"
  /\ attempt' = attempt + 1
  /\ accepted' = {}
  /\ started' = {}
  /\ settled' = {}
  /\ terminalWritten' = FALSE
  /\ eventSeq' = eventSeq + 1
  /\ UNCHANGED unknown

Terminated ==
  /\ runPhase \in TerminalPhases
  /\ ~CanRetry
  /\ UNCHANGED vars

Next ==
  \/ StartInitial
  \/ (\E call \in CallIds : AcceptCall(call))
  \/ (\E call \in CallIds : StartCall(call))
  \/ (\E call \in CallIds : SettleStartedCall(call))
  \/ (\E call \in CallIds : SettleUnstartedCall(call))
  \/ Complete
  \/ Fail
  \/ Cancel
  \/ RecoverInterrupted
  \/ Retry
  \/ Terminated

Spec == Init /\ [][Next]_vars

PhaseInvariant == runPhase \in Phases
AttemptInvariant == attempt \in 0..MaxAttempts
CallOrderInvariant == started \subseteq accepted /\ settled \subseteq accepted
UnknownInvariant == unknown = started \ settled
TerminalInvariant == terminalWritten <=> (runPhase \in TerminalPhases)
RunningInvariant == runPhase = "running" => ~terminalWritten

Invariants ==
  /\ PhaseInvariant
  /\ AttemptInvariant
  /\ CallOrderInvariant
  /\ UnknownInvariant
  /\ TerminalInvariant
  /\ RunningInvariant

NoRetryWithUnknown ==
  [][unknown # {} => attempt' = attempt]_vars

NoWriteAfterTerminal ==
  [][(runPhase \in TerminalPhases /\ runPhase' = runPhase) =>
      (eventSeq' = eventSeq /\ accepted' = accepted /\ started' = started /\ settled' = settled)]_vars

EventSeqMonotone ==
  [][eventSeq' >= eventSeq]_vars

CompleteOnlyWhenSettled ==
  [][(runPhase' = "completed") => (accepted = settled /\ started \subseteq settled)]_vars
====
