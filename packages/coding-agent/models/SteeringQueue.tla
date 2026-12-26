---- MODULE SteeringQueue ----
\* Maps to: src/main/ai/session/journal/steering.ts (SessionSteering.receive, apply, list),
\*          packages/coding-agent/src/runtime/turn/executor.ts (TurnExecutor.steerTurn, getSteering),
\*          packages/coding-agent/src/session/memory-session-store.ts (applySteering).
\* HeadlessTurnAdmission checks the host's pre-admission buffer across successive turns.
EXTENDS Integers, Sequences, TLC

CONSTANT MaxUpdates

Ids == 1..(MaxUpdates + 1)
TextValues == {0, 1}
NoText == -1

VARIABLES received, textOf, pending, snapshot, applied, expired, runActive,
          dupPreSeen, dupPostSeen, dupConflictSeen, rejected
queue == <<received, textOf, pending, snapshot, applied, expired, runActive>>
attempts == <<dupPreSeen, dupPostSeen, dupConflictSeen, rejected>>
vars == <<queue, attempts>>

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
  /\ rejected = "none"

ReceiveNew(id, text) ==
  /\ runActive
  /\ id \in Ids
  /\ text \in TextValues
  /\ ~Contains(received, id)
  /\ IF Len(received) < MaxUpdates
     THEN /\ received' = Append(received, id)
          /\ textOf' = [textOf EXCEPT ![id] = text]
          /\ pending' = Append(pending, id)
          /\ UNCHANGED <<snapshot, applied, expired, runActive, attempts>>
     ELSE /\ rejected = "none"
          /\ rejected' = "full"
          /\ UNCHANGED <<queue, dupPreSeen, dupPostSeen, dupConflictSeen>>

(* Repeating an accepted update with matching text is idempotent while pending. *)
ReceiveDuplicateSamePending(id) ==
  /\ runActive
  /\ ~dupPreSeen
  /\ id \in Ids
  /\ Contains(pending, id)
  /\ textOf[id] \in TextValues
  /\ dupPreSeen' = TRUE
  /\ UNCHANGED <<queue, dupPostSeen, dupConflictSeen, rejected>>

(* Repeating an already applied update with matching text is also idempotent. *)
ReceiveDuplicateSameApplied(id) ==
  /\ runActive
  /\ ~dupPostSeen
  /\ id \in Ids
  /\ Contains(applied, id)
  /\ textOf[id] \in TextValues
  /\ dupPostSeen' = TRUE
  /\ UNCHANGED <<queue, dupPreSeen, dupConflictSeen, rejected>>

(* Repeating an existing update ID with different text is rejected without mutation. *)
ReceiveDuplicateConflict(id, text) ==
  /\ runActive
  /\ ~dupConflictSeen
  /\ id \in Ids
  /\ text \in TextValues
  /\ Contains(received, id)
  /\ text # textOf[id]
  /\ dupConflictSeen' = TRUE
  /\ UNCHANGED <<queue, dupPreSeen, dupPostSeen, rejected>>

(* Phase 1: getSteering() snapshots current pending updates before async step prep. *)
SnapshotPending ==
  /\ runActive
  /\ Len(snapshot) = 0
  /\ Len(pending) > 0
  /\ snapshot' = pending
  /\ UNCHANGED <<received, textOf, pending, applied, expired, runActive, attempts>>

(*
  Phase 2: steering.apply() validates the full submitted batch before mutating
  the pending queue. More updates can arrive after the snapshot was taken.
*)
ApplyBatch(batch) ==
  /\ runActive
  /\ Len(batch) > 0
  /\ IF \A i \in 1..Len(batch) : i <= Len(pending) /\ batch[i] = pending[i]
     THEN /\ applied' = applied \o batch
          /\ pending' = SubSeq(pending, Len(batch) + 1, Len(pending))
          /\ snapshot' = <<>>
     ELSE /\ UNCHANGED <<pending, snapshot, applied>>
  /\ UNCHANGED <<received, textOf, expired, runActive>>

ApplySnapshot ==
  /\ ApplyBatch(snapshot)
  /\ UNCHANGED attempts

(* A batch [first, third] skips the second pending item. A failed validation
   must leave the first item pending as well, even with a live snapshot. *)
RejectSkippedItem ==
  /\ runActive
  /\ Len(pending) >= 3
  /\ rejected = "none"
  /\ rejected' = "invalidPrefix"
  /\ ApplyBatch(<<pending[1], pending[3]>>)
  /\ UNCHANGED <<dupPreSeen, dupPostSeen, dupConflictSeen>>

(* A terminal run expires all remaining pending updates, including any unapplied snapshot. *)
EndRun ==
  /\ runActive
  /\ runActive' = FALSE
  /\ expired' = expired \o pending
  /\ pending' = <<>>
  /\ snapshot' = <<>>
  /\ UNCHANGED <<received, textOf, applied, attempts>>

NextNoStutter ==
  \* Fresh IDs are interchangeable. Name them by arrival order, retaining one excess ID.
  \/ (\E text \in TextValues : ReceiveNew(Len(received) + 1, text))
  \/ (\E id \in Ids : ReceiveDuplicateSamePending(id))
  \/ (\E id \in Ids : ReceiveDuplicateSameApplied(id))
  \/ (\E id \in Ids, text \in TextValues : ReceiveDuplicateConflict(id, text))
  \/ SnapshotPending
  \/ ApplySnapshot
  \/ RejectSkippedItem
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

TerminalInvariant ==
  ~runActive => (pending = <<>> /\ snapshot = <<>>)

TextIntegrityInvariant ==
  \A id \in Ids : Contains(received, id) <=> textOf[id] \in TextValues

Invariants ==
  /\ LimitInvariant
  /\ UniqueReceivedInvariant
  /\ SnapshotPrefixInvariant
  /\ SequencePartitionInvariant
  /\ TerminalInvariant
  /\ TextIntegrityInvariant

AppliedPrefixMonotone ==
  [][Len(applied') >= Len(applied) /\ (\A i \in 1..Len(applied) : applied'[i] = applied[i])]_vars

AcceptedTextImmutable ==
  [][\A id \in Ids : Contains(received, id) => textOf'[id] = textOf[id]]_vars

DuplicateOrRejectionIsAtomic ==
  [][(attempts' # attempts) => UNCHANGED queue]_vars

NoReceiveAfterEnd ==
  [][~runActive => (received' = received /\ applied' = applied /\ pending' = <<>> /\ expired' = expired)]_vars

SnapshotEventuallyResolves ==
  (Len(snapshot) > 0) ~> (Len(snapshot) = 0)
====
