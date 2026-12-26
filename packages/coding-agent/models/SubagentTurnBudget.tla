---- MODULE SubagentTurnBudget ----
\* Models SubagentTurnBudget.reserve/cancelReservation and SubagentCoordinator.spawn/send/drain.
\* Calls 1+2 form a batch, 3 competes during review, 4 belongs to the next root turn.
\* A prior turn's background workers can still occupy slots and post usage.
EXTENDS Integers, FiniteSets

CONSTANT MaxTasks, MaxSlots
Calls == 1..4
Turns == {1, 2}
Batches == {{1, 2}, {3}, {4}}
Owner(i) == IF i = 4 THEN 2 ELSE 1
VARIABLES ids, phase, charges, slots, stopped, turn, closing, drained
vars == <<ids, phase, charges, slots, stopped, turn, closing, drained>>

Init ==
  \* Distinct runs, an in-batch collision, or a concurrent resume of run 3.
  /\ ids \in {<<1, 2, 3, 4>>, <<1, 1, 3, 4>>, <<1, 2, 3, 3>>}
  /\ phase = [i \in Calls |-> "new"]
  /\ charges = [t \in Turns |-> 0]
  /\ slots = {}
  /\ stopped = {}
  /\ turn = 1
  /\ closing = FALSE
  /\ drained = FALSE

Room(b, t) ==
  /\ t \notin stopped
  /\ charges[t] + Cardinality(b) <= MaxTasks
  /\ Cardinality(slots) + Cardinality(b) <= MaxSlots

Review(b) ==
  /\ ~closing
  /\ \A i \in b : phase[i] = "new" /\ Owner(i) = turn
  /\ Room(b, turn)
  /\ phase' = [i \in Calls |-> IF i \in b THEN "review" ELSE phase[i]]
  /\ UNCHANGED <<ids, charges, slots, stopped, turn, closing, drained>>

(* No yield within reserve. The second acquisition can fail after the first succeeds. *)
Reserve(b) ==
  LET first == CHOOSE i \in b : \A j \in b : i <= j
      t == Owner(first)
      firstId == ids[first]
      acquired == slots \cup {firstId}
      secondBusy == 2 \in b /\ ids[2] \in acquired
      eligible == ~closing /\ Room(b, t) /\ firstId \notin slots
      commit == eligible /\ ~secondBusy
  IN
    /\ \A i \in b : phase[i] = "review"
    /\ slots' = IF ~eligible THEN slots
                ELSE IF secondBusy THEN acquired \ {firstId}
                ELSE acquired \cup {ids[i] : i \in b \ {first}}
    /\ charges' = IF commit THEN [charges EXCEPT ![t] = @ + Cardinality(b)] ELSE charges
    /\ phase' = [i \in Calls |-> IF i \notin b THEN phase[i]
                                  ELSE IF commit THEN "reserved" ELSE "rejected"]
    /\ UNCHANGED <<ids, stopped, turn, closing, drained>>

(* Creation can fail per member. Only a pre-launch failure refunds the turn charge. *)
Refund(i) ==
  /\ phase[i] = "reserved"
  /\ phase' = [phase EXCEPT ![i] = "refunded"]
  /\ charges' = [charges EXCEPT ![Owner(i)] = @ - 1]
  /\ slots' = slots \ {ids[i]}
  /\ UNCHANGED <<ids, stopped, turn, closing, drained>>

Register(i) ==
  /\ phase[i] = "reserved"
  /\ phase' = [phase EXCEPT ![i] = "live"]
  /\ UNCHANGED <<ids, charges, slots, stopped, turn, closing, drained>>

(* A token threshold or a failure streak stops further admission in the owning turn.
   A late successful or aborted sibling can release a slot but cannot reopen the turn. *)
StopTurn(i) ==
  /\ phase[i] = "live"
  /\ Owner(i) \notin stopped
  /\ stopped' = stopped \cup {Owner(i)}
  /\ UNCHANGED <<ids, phase, charges, slots, turn, closing, drained>>

Settle(i) ==
  /\ phase[i] = "live"
  /\ phase' = [phase EXCEPT ![i] = "settled"]
  /\ slots' = slots \ {ids[i]}
  /\ UNCHANGED <<ids, charges, stopped, turn, closing, drained>>

NextTurn ==
  /\ ~closing
  /\ turn = 1
  /\ turn' = 2
  /\ UNCHANGED <<ids, phase, charges, slots, stopped, closing, drained>>

Close ==
  /\ ~closing
  /\ closing' = TRUE
  /\ UNCHANGED <<ids, phase, charges, slots, stopped, turn, drained>>

Drain ==
  /\ closing
  /\ ~drained
  /\ slots = {}
  /\ drained' = TRUE
  /\ UNCHANGED <<ids, phase, charges, slots, stopped, turn, closing>>

Progress ==
  \/ (\E b \in Batches : Review(b) \/ Reserve(b))
  \/ (\E i \in Calls : Refund(i) \/ Register(i) \/ StopTurn(i) \/ Settle(i))
  \/ NextTurn \/ Close \/ Drain

Next == Progress \/ (drained /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

Held == {i \in Calls : phase[i] \in {"reserved", "live"}}
Charged(t) == {i \in Calls : Owner(i) = t /\ phase[i] \in {"reserved", "live", "settled"}}
Invariants ==
  /\ slots = {ids[i] : i \in Held}
  /\ Cardinality(Held) = Cardinality(slots)
  /\ Cardinality(Held) <= MaxSlots
  /\ \A t \in Turns : charges[t] = Cardinality(Charged(t)) /\ charges[t] <= MaxTasks
  /\ (drained => Held = {})
  /\ (phase[1] = "rejected" <=> phase[2] = "rejected")

AdmissionRules ==
  [][ /\ stopped \subseteq stopped'
      /\ \A t \in Turns : (closing \/ t \in stopped) => Charged(t)' \subseteq Charged(t)
    ]_vars
ShutdownCompletes == closing ~> drained
====
