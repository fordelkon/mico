---- MODULE FollowUpQueue ----
\* Maps to: src/main/ai/session/follow-ups.ts (SessionFollowUps.update, checkHead, consume),
\*          packages/coding-agent/src/runtime/turn/admission.ts (createTurnAdmission),
\*          src/main/ai/session/runs.ts (SessionRuns.start)
EXTENDS Integers, Sequences, TLC

CONSTANT MaxQueue, MaxIds

Ids == 1..MaxIds
TextValues == {0, 1}
NoText == -1

VARIABLES queueIds, queueTexts, accepted, acceptedText,
          admitting, previewId, previewText
vars == <<queueIds, queueTexts, accepted, acceptedText,
          admitting, previewId, previewText>>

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
  /\ acceptedText = [id \in Ids |-> NoText]
  /\ admitting = FALSE
  /\ previewId = 0
  /\ previewText = NoText

AddNew(id, text) ==
  /\ Len(queueIds) < MaxQueue
  /\ id \in Ids
  /\ text \in TextValues
  /\ ~Contains(queueIds, id)
  /\ id \notin accepted
  /\ queueIds' = Append(queueIds, id)
  /\ queueTexts' = Append(queueTexts, text)
  /\ UNCHANGED <<accepted, acceptedText, admitting, previewId, previewText>>

EditAny(index, text) ==
  /\ index \in 1..Len(queueIds)
  /\ text \in TextValues
  /\ queueTexts[index] # text
  /\ queueTexts' = [queueTexts EXCEPT ![index] = text]
  /\ UNCHANGED <<queueIds, accepted, acceptedText, admitting, previewId, previewText>>

RemoveAny(index) ==
  /\ index \in 1..Len(queueIds)
  /\ queueIds' = RemoveAt(queueIds, index)
  /\ queueTexts' = RemoveAt(queueTexts, index)
  /\ UNCHANGED <<accepted, acceptedText, admitting, previewId, previewText>>

SwapAnyAdjacent(index) ==
  /\ index \in 1..Len(queueIds) - 1
  /\ queueIds' = SwapAdjacent(queueIds, index)
  /\ queueTexts' = SwapAdjacent(queueTexts, index)
  /\ UNCHANGED <<accepted, acceptedText, admitting, previewId, previewText>>

(* Phase 1: previewTurn() captures the head (id, text) before async admission setup. *)
PreviewHead ==
  /\ ~admitting
  /\ Len(queueIds) > 0
  /\ admitting' = TRUE
  /\ previewId' = Head(queueIds)
  /\ previewText' = Head(queueTexts)
  /\ UNCHANGED <<queueIds, queueTexts, accepted, acceptedText>>

(* Phase 2a: startTurn() re-validates head identity and text inside the SQLite transaction. *)
CommitConsume ==
  /\ admitting
  /\ Len(queueIds) > 0
  /\ Head(queueIds) = previewId
  /\ Head(queueTexts) = previewText
  /\ previewId \notin accepted
  /\ queueIds' = Tail(queueIds)
  /\ queueTexts' = Tail(queueTexts)
  /\ accepted' = accepted \cup {previewId}
  /\ acceptedText' = [acceptedText EXCEPT ![previewId] = previewText]
  /\ admitting' = FALSE
  /\ previewId' = 0
  /\ previewText' = NoText

(* Phase 2b: interleaved Edit/Remove/Swap invalidated the snapshotted head. *)
RejectStaleHead ==
  /\ admitting
  /\ IF Len(queueIds) = 0
     THEN TRUE
     ELSE Head(queueIds) # previewId \/ Head(queueTexts) # previewText
  /\ admitting' = FALSE
  /\ previewId' = 0
  /\ previewText' = NoText
  /\ UNCHANGED <<queueIds, queueTexts, accepted, acceptedText>>

(* Phase 2c: replay validation inside startTurn() threw and rolled back the transaction. *)
RollbackTx ==
  /\ admitting
  /\ Len(queueIds) > 0
  /\ Head(queueIds) = previewId
  /\ Head(queueTexts) = previewText
  /\ admitting' = FALSE
  /\ previewId' = 0
  /\ previewText' = NoText
  /\ UNCHANGED <<queueIds, queueTexts, accepted, acceptedText>>

Terminated ==
  /\ accepted = Ids
  /\ queueIds = <<>>
  /\ ~admitting
  /\ UNCHANGED vars

SettleAdmission == CommitConsume \/ RejectStaleHead \/ RollbackTx

Next ==
  \/ (\E id \in Ids, text \in TextValues : AddNew(id, text))
  \/ (\E index \in 1..Len(queueIds), text \in TextValues : EditAny(index, text))
  \/ (\E index \in 1..Len(queueIds) : RemoveAny(index))
  \/ (\E index \in 1..Len(queueIds) - 1 : SwapAnyAdjacent(index))
  \/ PreviewHead
  \/ SettleAdmission
  \/ Terminated

(* Admission setup and storage eventually respond. Edits may continue indefinitely,
   so fairness applies to settlement as a whole, never to successful consumption. *)
Spec == Init /\ [][Next]_vars /\ WF_vars(SettleAdmission)

TypeInvariant ==
  /\ Len(queueIds) <= MaxQueue
  /\ Len(queueTexts) = Len(queueIds)
  /\ \A i \in 1..Len(queueIds) : queueIds[i] \in Ids /\ queueTexts[i] \in TextValues
  /\ accepted \subseteq Ids
  /\ \A id \in Ids : (id \in accepted) <=> (acceptedText[id] \in TextValues)
  /\ admitting \in BOOLEAN
  /\ (~admitting) => (previewId = 0 /\ previewText = NoText)
  /\ admitting => (previewId \in Ids /\ previewText \in TextValues)

UniqueQueueInvariant ==
  \A i, j \in 1..Len(queueIds) : i # j => queueIds[i] # queueIds[j]

AcceptedDisjointInvariant ==
  accepted \cap {queueIds[i] : i \in 1..Len(queueIds)} = {}

Invariants ==
  /\ TypeInvariant
  /\ UniqueQueueInvariant
  /\ AcceptedDisjointInvariant

AcceptedMonotone ==
  [][accepted \subseteq accepted']_vars

ConsumedMatchesSnapshot ==
  [][(accepted' # accepted) =>
      /\ admitting
      /\ Len(queueIds) > 0
      /\ Head(queueIds) = previewId
      /\ Head(queueTexts) = previewText
      /\ accepted' = accepted \cup {previewId}
      /\ acceptedText'[previewId] = previewText
      /\ queueIds' = Tail(queueIds)
      /\ queueTexts' = Tail(queueTexts)]_vars

AcceptedTextImmutable ==
  [][\A id \in Ids : id \in accepted => acceptedText'[id] = acceptedText[id]]_vars

(* Preserve the queue at settlement, including edits made since preview. *)
RejectedAdmissionPreservesQueue ==
  [][(admitting /\ ~admitting' /\ accepted' = accepted) =>
      UNCHANGED <<queueIds, queueTexts, acceptedText>>]_vars

AdmissionEventuallySettles == admitting ~> ~admitting
====
