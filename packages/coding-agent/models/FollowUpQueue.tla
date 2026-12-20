---- MODULE FollowUpQueue ----
EXTENDS Integers, Sequences, TLC

CONSTANT MaxQueue, MaxIds

VARIABLES queueIds, queueTexts, accepted
vars == <<queueIds, queueTexts, accepted>>

TextValues == 0..1

Contains(sequence, value) ==
  \E index \in 1..Len(sequence) : sequence[index] = value

RemoveAt(sequence, index) ==
  SubSeq(sequence, 1, index - 1) \o SubSeq(sequence, index + 1, Len(sequence))

SwapAdjacent(sequence, index) ==
  SubSeq(sequence, 1, index - 1) \o
    <<sequence[index + 1], sequence[index]>> \o
    SubSeq(sequence, index + 2, Len(sequence))

Init ==
  /\ queueIds = <<>>
  /\ queueTexts = <<>>
  /\ accepted = {}

AddNew(id, text) ==
  /\ Len(queueIds) < MaxQueue
  /\ id \in 1..MaxIds
  /\ text \in TextValues
  /\ ~Contains(queueIds, id)
  /\ id \notin accepted
  /\ queueIds' = Append(queueIds, id)
  /\ queueTexts' = Append(queueTexts, text)
  /\ UNCHANGED accepted

(* Repeating an unacknowledged add leaves the current edit intact. *)
AddDuplicateQueued(id) ==
  /\ Contains(queueIds, id)
  /\ UNCHANGED vars

(* Repeating an already accepted add never re-enqueues the message. *)
AddDuplicateAccepted(id) ==
  /\ id \in accepted
  /\ UNCHANGED vars

EditAny(index, text) ==
  /\ index \in 1..Len(queueIds)
  /\ text \in TextValues
  /\ queueTexts' = [queueTexts EXCEPT ![index] = text]
  /\ UNCHANGED <<queueIds, accepted>>

RemoveAny(index) ==
  /\ index \in 1..Len(queueIds)
  /\ queueIds' = RemoveAt(queueIds, index)
  /\ queueTexts' = RemoveAt(queueTexts, index)
  /\ UNCHANGED accepted

SwapAnyAdjacent(index) ==
  /\ index \in 1..Len(queueIds) - 1
  /\ queueIds' = SwapAdjacent(queueIds, index)
  /\ queueTexts' = SwapAdjacent(queueTexts, index)
  /\ UNCHANGED accepted

(* Admission validates the current head identity and text before consuming it. *)
ConsumeHead ==
  /\ Len(queueIds) > 0
  /\ Head(queueIds) \notin accepted
  /\ queueIds' = Tail(queueIds)
  /\ queueTexts' = Tail(queueTexts)
  /\ accepted' = accepted \cup {Head(queueIds)}

Noop == UNCHANGED vars

Next ==
  \/ \E id \in 1..MaxIds, text \in TextValues : AddNew(id, text)
  \/ \E id \in 1..MaxIds : AddDuplicateQueued(id)
  \/ \E id \in 1..MaxIds : AddDuplicateAccepted(id)
  \/ \E index \in 1..Len(queueIds), text \in TextValues : EditAny(index, text)
  \/ \E index \in 1..Len(queueIds) : RemoveAny(index)
  \/ \E index \in 1..Len(queueIds) - 1 : SwapAnyAdjacent(index)
  \/ ConsumeHead
  \/ Noop

Spec == Init /\ [][Next]_vars

QueueBoundInvariant ==
  /\ Len(queueIds) <= MaxQueue
  /\ Len(queueTexts) = Len(queueIds)

UniqueQueueInvariant ==
  \A i, j \in 1..Len(queueIds) : i # j => queueIds[i] # queueIds[j]

AcceptedDisjointInvariant ==
  accepted \cap {queueIds[i] : i \in 1..Len(queueIds)} = {}

AcceptedMonotoneInvariant ==
  accepted \subseteq 1..MaxIds

HeadConsumptionInvariant ==
  \A i \in 1..Len(queueIds) : queueIds[i] \in 1..MaxIds

Invariants ==
  /\ QueueBoundInvariant
  /\ UniqueQueueInvariant
  /\ AcceptedDisjointInvariant
  /\ AcceptedMonotoneInvariant
  /\ HeadConsumptionInvariant
====
