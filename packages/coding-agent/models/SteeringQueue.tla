---- MODULE SteeringQueue ----
\* Maps to: src/main/ai/session/journal/steering.ts (SessionSteering.receive, apply, list),
\*          packages/coding-agent/src/runtime/turn/executor.ts (TurnExecutor.steerTurn, getSteering)
EXTENDS Integers, Sequences, TLC

CONSTANT MaxUpdates

Ids == 1..MaxUpdates
TextValues == {0, 1}
NoText == -1

VARIABLES received, textOf, pending, snapshot, applied, expired, runActive,
          dupPreSeen, dupPostSeen, dupConflictSeen
vars == <<received, textOf, pending, snapshot, applied, expired, runActive,
          dupPreSeen, dupPostSeen, dupConflictSeen>>

Contains(sequence, value) ==
  \E index \in 1..Len(sequence) : sequence[index] = value

Init ==
  /\ received = <<>>
  /\ textOf = [id \in Ids |-> NoText]
  /\ pending = <<>>
  /\ snapshot = <<>>
  /\ applied = <<>>
  /\ expired = <<>>
  /\ runActive = TRUE
  /\ dupPreSeen = FALSE
  /\ dupPostSeen = FALSE
  /\ dupConflictSeen = FALSE

ReceiveNew(id, text) ==
  /\ runActive
  /\ Len(received) < MaxUpdates
  /\ id \in Ids
  /\ text \in TextValues
  /\ ~Contains(received, id)
  /\ received' = Append(received, id)
  /\ textOf' = [textOf EXCEPT ![id] = text]
  /\ pending' = Append(pending, id)
  /\ UNCHANGED <<snapshot, applied, expired, runActive,
                 dupPreSeen, dupPostSeen, dupConflictSeen>>

(* Repeating an accepted update with matching text is idempotent while pending. *)
ReceiveDuplicateSamePending(id) ==
  /\ runActive
  /\ ~dupPreSeen
  /\ id \in Ids
  /\ Contains(pending, id)
  /\ textOf[id] \in TextValues
  /\ dupPreSeen' = TRUE
  /\ UNCHANGED <<received, textOf, pending, snapshot, applied, expired, runActive,
                 dupPostSeen, dupConflictSeen>>

(* Repeating an already applied update with matching text is also idempotent. *)
ReceiveDuplicateSameApplied(id) ==
  /\ runActive
  /\ ~dupPostSeen
  /\ id \in Ids
  /\ Contains(applied, id)
  /\ textOf[id] \in TextValues
  /\ dupPostSeen' = TRUE
  /\ UNCHANGED <<received, textOf, pending, snapshot, applied, expired, runActive,
                 dupPreSeen, dupConflictSeen>>

(* Repeating an existing update ID with different text is rejected without mutation. *)
ReceiveDuplicateConflict(id, text) ==
  /\ runActive
  /\ ~dupConflictSeen
  /\ id \in Ids
  /\ text \in TextValues
  /\ Contains(received, id)
  /\ text # textOf[id]
  /\ dupConflictSeen' = TRUE
  /\ UNCHANGED <<received, textOf, pending, snapshot, applied, expired, runActive,
                 dupPreSeen, dupPostSeen>>

(* Phase 1: getSteering() snapshots current pending updates before async step prep. *)
SnapshotPending ==
  /\ runActive
  /\ Len(snapshot) = 0
  /\ Len(pending) > 0
  /\ snapshot' = pending
  /\ UNCHANGED <<received, textOf, pending, applied, expired, runActive,
                 dupPreSeen, dupPostSeen, dupConflictSeen>>

(*
  Phase 2: steering.apply() commits the snapshotted prefix batch.
  Interleaved ReceiveNew calls may have appended behind the prefix, so FIFO is
  verified by invariant rather than assumed in the guard.
*)
ApplySnapshot ==
  /\ runActive
  /\ Len(snapshot) > 0
  /\ Len(snapshot) <= Len(pending)
  /\ applied' = applied \o snapshot
  /\ pending' = SubSeq(pending, Len(snapshot) + 1, Len(pending))
  /\ snapshot' = <<>>
  /\ UNCHANGED <<received, textOf, expired, runActive,
                 dupPreSeen, dupPostSeen, dupConflictSeen>>

(* A terminal run expires all remaining pending updates, including any unapplied snapshot. *)
EndRun ==
  /\ runActive
  /\ runActive' = FALSE
  /\ expired' = expired \o pending
  /\ pending' = <<>>
  /\ snapshot' = <<>>
  /\ UNCHANGED <<received, textOf, applied, dupPreSeen, dupPostSeen, dupConflictSeen>>

NextNoStutter ==
  \/ (\E id \in Ids, text \in TextValues : ReceiveNew(id, text))
  \/ (\E id \in Ids : ReceiveDuplicateSamePending(id))
  \/ (\E id \in Ids : ReceiveDuplicateSameApplied(id))
  \/ (\E id \in Ids, text \in TextValues : ReceiveDuplicateConflict(id, text))
  \/ SnapshotPending
  \/ ApplySnapshot
  \/ EndRun

Terminated ==
  /\ ~runActive
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Spec == Init /\ [][Next]_vars /\ WF_vars(NextNoStutter)

LimitInvariant == Len(received) <= MaxUpdates

UniqueReceivedInvariant ==
  \A i, j \in 1..Len(received) : i # j => received[i] # received[j]

SnapshotPrefixInvariant ==
  /\ Len(snapshot) <= Len(pending)
  /\ \A i \in 1..Len(snapshot) : snapshot[i] = pending[i]

SequencePartitionInvariant ==
  received = applied \o pending \o expired

AppliedFifoInvariant ==
  \A i \in 1..Len(applied) : applied[i] = received[i]

TerminalInvariant ==
  ~runActive => (pending = <<>> /\ snapshot = <<>>)

TextIntegrityInvariant ==
  \A id \in Ids : Contains(received, id) <=> textOf[id] \in TextValues

Invariants ==
  /\ LimitInvariant
  /\ UniqueReceivedInvariant
  /\ SnapshotPrefixInvariant
  /\ SequencePartitionInvariant
  /\ AppliedFifoInvariant
  /\ TerminalInvariant
  /\ TextIntegrityInvariant

AppliedPrefixMonotone ==
  [][Len(applied') >= Len(applied) /\ (\A i \in 1..Len(applied) : applied'[i] = applied[i])]_vars

NoReceiveAfterEnd ==
  [][~runActive => (received' = received /\ applied' = applied /\ pending' = <<>> /\ expired' = expired)]_vars

SnapshotEventuallyResolves ==
  (Len(snapshot) > 0) ~> (Len(snapshot) = 0)
====
