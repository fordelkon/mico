---- MODULE ToolResultSettlement ----
\* Maps to assistant-stream.ts, tool-call-ids.ts, and tool-batch.ts in packages/agent-core/src/loop.
\* A successful port returns one result for each valid call in submission order
\* within each ID. It can report any subset early, in any order. Invalid calls
\* settle locally before dispatch. A slot represents a distinguishable outcome.
EXTENDS Integers, Sequences, FiniteSets

CONSTANT BatchSize
Slots == 1..BatchSize

VARIABLES ids, valid, collecting, credits, publications, remaining, replay
vars == <<ids, valid, collecting, credits, publications, remaining, replay>>

Init ==
  /\ ids \in [Slots -> {1, 2}]
  /\ valid \in SUBSET Slots
  /\ collecting = TRUE
  /\ credits = {}
  /\ publications = [s \in Slots |-> IF s \in valid THEN 0 ELSE 1]
  /\ remaining = valid
  /\ replay = <<>>

Callback(s) ==
  /\ collecting
  /\ s \in valid \ credits
  /\ credits' = credits \cup {s}
  /\ publications' = [publications EXCEPT ![s] = @ + 1]
  /\ UNCHANGED <<ids, valid, collecting, remaining, replay>>

BatchReturned ==
  /\ collecting
  /\ collecting' = FALSE
  /\ UNCHANGED <<ids, valid, credits, publications, remaining, replay>>

\* Reconcile callbacks by execution outcome, even when the port copied it.
Outcome(s) == <<ids[s], s>>

MergeNext ==
  /\ ~collecting
  /\ Len(replay) < BatchSize
  /\ LET slot == Len(replay) + 1
         queue == {s \in remaining : ids[s] = ids[slot]}
         result == IF slot \in valid
                   THEN CHOOSE s \in queue : \A t \in queue : s <= t
                   ELSE slot
         matches == {s \in credits : Outcome(s) = Outcome(result)}
     IN /\ replay' = Append(replay, result)
        /\ remaining' = remaining \ {result}
        /\ IF matches # {}
           THEN /\ credits' = credits \ {CHOOSE s \in matches : TRUE}
                /\ UNCHANGED publications
           ELSE /\ UNCHANGED credits
                /\ publications' = IF result \in valid
                                   THEN [publications EXCEPT ![result] = @ + 1]
                                   ELSE publications
  /\ UNCHANGED <<ids, valid, collecting>>

Done == Len(replay) = BatchSize
Progress == (\E s \in Slots : Callback(s)) \/ BatchReturned \/ MergeNext
Next == Progress \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

PublishAtMostOnce == \A s \in Slots : publications[s] <= 1
ReplayInOrder == \A i \in 1..Len(replay) : replay[i] = i
CompleteSettlement ==
  Done => /\ credits = {}
          /\ remaining = {}
          /\ \A s \in Slots : publications[s] = 1
EventuallyDone == <>Done
====
