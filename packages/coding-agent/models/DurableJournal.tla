---- MODULE DurableJournal ----
EXTENDS Integers, TLC

CONSTANT MaxAttempts, MaxCalls

Phases == {"idle", "running", "completed", "failed", "cancelled", "interrupted"}
TerminalPhases == {"completed", "failed", "cancelled", "interrupted"}
CallIds == 1..MaxCalls

VARIABLES runPhase, attempt, accepted, started, settled, terminalWritten, eventSeq
vars == <<runPhase, attempt, accepted, started, settled, terminalWritten, eventSeq>>

Init ==
  /\ runPhase = "idle"
  /\ attempt = 0
  /\ accepted = {}
  /\ started = {}
  /\ settled = {}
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
  /\ terminalWritten' = FALSE
  /\ eventSeq' = eventSeq + 1

AcceptCall(call) ==
  /\ runPhase = "running"
  /\ call \in CallIds
  /\ call \notin accepted
  /\ accepted' = accepted \cup {call}
  /\ UNCHANGED <<runPhase, attempt, started, settled, terminalWritten>>
  /\ eventSeq' = eventSeq + 1

StartCall(call) ==
  /\ runPhase = "running"
  /\ call \in accepted
  /\ call \notin started
  /\ started' = started \cup {call}
  /\ UNCHANGED <<runPhase, attempt, accepted, settled, terminalWritten>>
  /\ eventSeq' = eventSeq + 1

RepeatStart(call) ==
  /\ runPhase = "running"
  /\ call \in started
  /\ UNCHANGED vars

SettleCall(call) ==
  /\ runPhase = "running"
  /\ call \in started
  /\ call \notin settled
  /\ settled' = settled \cup {call}
  /\ UNCHANGED <<runPhase, attempt, accepted, started, terminalWritten>>
  /\ eventSeq' = eventSeq + 1

RepeatSettlement(call) ==
  /\ runPhase = "running"
  /\ call \in settled
  /\ UNCHANGED vars

Complete ==
  /\ runPhase = "running"
  /\ accepted = started
  /\ started = settled
  /\ runPhase' = "completed"
  /\ terminalWritten' = TRUE
  /\ UNCHANGED <<attempt, accepted, started, settled>>
  /\ eventSeq' = eventSeq + 1

Fail ==
  /\ runPhase = "running"
  /\ runPhase' = "failed"
  /\ terminalWritten' = TRUE
  /\ UNCHANGED <<attempt, accepted, started, settled>>
  /\ eventSeq' = eventSeq + 1

Cancel ==
  /\ runPhase = "running"
  /\ runPhase' = "cancelled"
  /\ terminalWritten' = TRUE
  /\ UNCHANGED <<attempt, accepted, started, settled>>
  /\ eventSeq' = eventSeq + 1

RecoverInterrupted ==
  /\ runPhase = "running"
  /\ runPhase' = "interrupted"
  /\ terminalWritten' = TRUE
  /\ UNCHANGED <<attempt, accepted, started, settled>>
  /\ eventSeq' = eventSeq + 1

Retry ==
  /\ runPhase \in {"failed", "interrupted"}
  /\ started = settled
  /\ attempt < MaxAttempts
  /\ runPhase' = "running"
  /\ attempt' = attempt + 1
  /\ accepted' = {}
  /\ started' = {}
  /\ settled' = {}
  /\ terminalWritten' = FALSE
  /\ eventSeq' = eventSeq + 1

Noop == UNCHANGED vars

Next ==
  StartInitial
  \/ (\E call \in CallIds: AcceptCall(call))
  \/ (\E call \in CallIds: StartCall(call))
  \/ (\E call \in CallIds: RepeatStart(call))
  \/ (\E call \in CallIds: SettleCall(call))
  \/ (\E call \in CallIds: RepeatSettlement(call))
  \/ Complete
  \/ Fail
  \/ Cancel
  \/ RecoverInterrupted
  \/ Retry
  \/ Noop

Spec == Init /\ [][Next]_vars

PhaseInvariant == runPhase \in Phases
AttemptInvariant == attempt >= 0 /\ attempt <= MaxAttempts
CallOrderInvariant == settled \subseteq started /\ started \subseteq accepted
TerminalInvariant == terminalWritten <=> runPhase \in TerminalPhases
RunningInvariant == runPhase = "running" => ~terminalWritten
CanRetry == runPhase \in {"failed", "interrupted"} /\ started = settled /\ attempt < MaxAttempts
RetryGateInvariant == (started # settled) => ~CanRetry
SequenceInvariant == eventSeq >= 0

Invariants ==
  /\ PhaseInvariant
  /\ AttemptInvariant
  /\ CallOrderInvariant
  /\ TerminalInvariant
  /\ RunningInvariant
  /\ RetryGateInvariant
  /\ SequenceInvariant
====
