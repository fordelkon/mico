---- MODULE SteeringQueue ----
EXTENDS Integers, Sequences, TLC

CONSTANT MaxUpdates

VARIABLES received, pending, applied, expired, runActive
vars == <<received, pending, applied, expired, runActive>>

Contains(sequence, value) ==
  \E index \in 1..Len(sequence) : sequence[index] = value

Init ==
  /\ received = <<>>
  /\ pending = <<>>
  /\ applied = <<>>
  /\ expired = <<>>
  /\ runActive = TRUE

ReceiveNew(id) ==
  /\ runActive
  /\ Len(received) < MaxUpdates
  /\ ~Contains(received, id)
  /\ received' = Append(received, id)
  /\ pending' = Append(pending, id)
  /\ UNCHANGED <<applied, expired, runActive>>

(* Repeating an accepted update with the same identity is idempotent. *)
ReceiveDuplicate(id) ==
  /\ runActive
  /\ Contains(received, id)
  /\ UNCHANGED vars

ApplyPending ==
  /\ runActive
  /\ Len(pending) > 0
  /\ Head(pending) = received[Len(applied) + 1]
  /\ pending' = Tail(pending)
  /\ applied' = Append(applied, Head(pending))
  /\ UNCHANGED <<received, expired, runActive>>

(* A terminal run makes all remaining pending updates expired. *)
EndRun ==
  /\ runActive
  /\ runActive' = FALSE
  /\ expired' = expired \o pending
  /\ pending' = <<>>
  /\ UNCHANGED <<received, applied>>

Noop == UNCHANGED vars

Next ==
  \/ \E id \in 1..MaxUpdates : ReceiveNew(id)
  \/ \E id \in 1..MaxUpdates : ReceiveDuplicate(id)
  \/ ApplyPending
  \/ EndRun
  \/ Noop

Spec == Init /\ [][Next]_vars

LimitInvariant == Len(received) <= MaxUpdates

UniqueReceivedInvariant ==
  \A i, j \in 1..Len(received) : i # j => received[i] # received[j]

MembershipInvariant ==
  /\ {pending[i] : i \in 1..Len(pending)} \subseteq
       {received[i] : i \in 1..Len(received)}
  /\ {applied[i] : i \in 1..Len(applied)} \subseteq
       {received[i] : i \in 1..Len(received)}
  /\ {expired[i] : i \in 1..Len(expired)} \subseteq
       {received[i] : i \in 1..Len(received)}

PartitionInvariant ==
  /\ Len(received) = Len(pending) + Len(applied) + Len(expired)
  /\ {pending[i] : i \in 1..Len(pending)} \cap
       {applied[i] : i \in 1..Len(applied)} = {}
  /\ {pending[i] : i \in 1..Len(pending)} \cap
       {expired[i] : i \in 1..Len(expired)} = {}
  /\ {applied[i] : i \in 1..Len(applied)} \cap
       {expired[i] : i \in 1..Len(expired)} = {}

AppliedFifoInvariant ==
  \A i \in 1..Len(applied) : applied[i] = received[i]

TerminalInvariant == ~runActive => pending = <<>>

Invariants ==
  /\ LimitInvariant
  /\ UniqueReceivedInvariant
  /\ MembershipInvariant
  /\ PartitionInvariant
  /\ AppliedFifoInvariant
  /\ TerminalInvariant
====
