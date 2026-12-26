---- MODULE ScheduledTaskClaim ----
\* TaskScheduler.tick: the timer and resume listener can both observe a due task.
\* Eligibility abstracts enabled, cadence and time for a stable task identity.
\* A slot is an ordered local minute. Manual starts, prompts and I/O are external.
EXTENDS Integers, FiniteSets

CONSTANT TaskCount, SlotCount
Tasks == 1..TaskCount
Slots == 1..SlotCount
Keys == Tasks \X Slots
Sources == {"timer", "resume"}
Empty == <<0, 0>>

VARIABLES minute, eligible, observed, lastSlot, claims, ready, running
vars == <<minute, eligible, observed, lastSlot, claims, ready, running>>

Init ==
  /\ minute = 1
  /\ eligible = Tasks
  /\ observed = [s \in Sources |-> Empty]
  /\ lastSlot = [t \in Tasks |-> 0]
  /\ claims = [k \in Keys |-> 0]
  /\ ready = {}
  /\ running = {}

Observe(s, t) ==
  /\ observed[s] = Empty
  /\ t \in eligible
  /\ lastSlot[t] < minute
  /\ observed' = [observed EXCEPT ![s] = <<t, minute>>]
  /\ UNCHANGED <<minute, eligible, lastSlot, claims, ready, running>>

ChangeEligibility(t) ==
  /\ eligible' = IF t \in eligible THEN eligible \ {t} ELSE eligible \cup {t}
  /\ UNCHANGED <<minute, observed, lastSlot, claims, ready, running>>

Advance ==
  /\ minute < SlotCount
  /\ minute' = minute + 1
  /\ UNCHANGED <<eligible, observed, lastSlot, claims, ready, running>>

\* The serialized document update admits or rejects the old observation.
\* claims is a history witness, never consulted when deciding admission.
TryClaim(s) ==
  /\ observed[s] # Empty
  /\ observed' = [observed EXCEPT ![s] = Empty]
  /\ LET k == observed[s]
         t == k[1]
         slot == k[2]
     IN IF t \in eligible /\ slot > lastSlot[t]
        THEN /\ lastSlot' = [lastSlot EXCEPT ![t] = slot]
             /\ claims' = [claims EXCEPT ![k] = @ + 1]
             /\ ready' = ready \cup {k}
        ELSE UNCHANGED <<lastSlot, claims, ready>>
  /\ UNCHANGED <<minute, eligible, running>>

\* A busy background runner skips a claimed task and consumes its slot.
Dispatch(k) ==
  /\ k \in ready
  /\ ready' = ready \ {k}
  /\ running' = IF running = {} THEN running \cup {k} ELSE running
  /\ UNCHANGED <<minute, eligible, observed, lastSlot, claims>>

Finish ==
  /\ running # {}
  /\ running' = {}
  /\ UNCHANGED <<minute, eligible, observed, lastSlot, claims, ready>>

\* A crash can lose work after a claim. Only at-most-once delivery is promised.
Restart ==
  /\ observed' = [s \in Sources |-> Empty]
  /\ ready' = {}
  /\ running' = {}
  /\ UNCHANGED <<minute, eligible, lastSlot, claims>>

Next ==
  \/ \E s \in Sources, t \in Tasks : Observe(s, t)
  \/ \E t \in Tasks : ChangeEligibility(t)
  \/ Advance
  \/ \E s \in Sources : TryClaim(s)
  \/ \E k \in Keys : Dispatch(k)
  \/ Finish
  \/ Restart

Spec == Init /\ [][Next]_vars

AtMostOneClaimPerSlot == \A k \in Keys : claims[k] \in 0..1
ReadOnlyMutualExclusion == Cardinality(running) <= 1
ClaimBeforeDispatch == \A k \in ready \cup running : claims[k] = 1
RecheckEligibility ==
  [][\A k \in Keys : claims'[k] > claims[k] => k[1] \in eligible]_vars
MonotoneSlot ==
  [][\A t \in Tasks : lastSlot'[t] >= lastSlot[t]]_vars
====
