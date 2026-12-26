---- MODULE CodeModeReplyOrder ----
\* Maps to the replay bridge in src/governance/sandbox/code-mode/replay-runner.ts.
\* After a pause, request IDs identify calls and deliverySeq orders their replies.
\* Each call can depend on replies the program already observed when issuing it.
EXTENDS Integers, Sequences

CONSTANT Calls
Ids == 1..Calls
VARIABLES phase, issued, required, deliverySeq, live, replayed
vars == <<phase, issued, required, deliverySeq, live, replayed>>

Init ==
  /\ phase = "live"
  /\ issued = 0
  /\ required = [i \in Ids |-> 0]
  /\ deliverySeq = [i \in Ids |-> 0]
  /\ live = <<>>
  /\ replayed = <<>>

Issue ==
  /\ phase = "live"
  /\ issued < Calls
  /\ issued' = issued + 1
  /\ required' = [required EXCEPT ![issued + 1] = Len(live)]
  /\ UNCHANGED <<phase, deliverySeq, live, replayed>>

(* Concurrent calls can resolve or reject in any order. *)
Settle(i) ==
  /\ phase = "live"
  /\ i \in 1..issued
  /\ deliverySeq[i] = 0
  /\ deliverySeq' = [deliverySeq EXCEPT ![i] = Len(live) + 1]
  /\ live' = Append(live, i)
  /\ UNCHANGED <<phase, issued, required, replayed>>

(* The bridge drains in-flight operations before starting a new epoch. *)
Restart ==
  /\ phase = "live"
  /\ Len(live) = Calls
  /\ phase' = "replay"
  /\ issued' = 0
  /\ UNCHANGED <<required, deliverySeq, live, replayed>>

Reissue ==
  /\ phase = "replay"
  /\ issued < Calls
  /\ required[issued + 1] <= Len(replayed)
  /\ issued' = issued + 1
  /\ UNCHANGED <<phase, required, deliverySeq, live, replayed>>

Deliver(i) ==
  /\ phase = "replay"
  /\ i \in 1..issued
  /\ deliverySeq[i] = Len(replayed) + 1
  /\ replayed' = Append(replayed, i)
  /\ UNCHANGED <<phase, issued, required, deliverySeq, live>>

Progress == Issue \/ Restart \/ Reissue \/ (\E i \in Ids : Settle(i) \/ Deliver(i))
Done == Len(replayed) = Calls
Next == Progress \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)
SamePrefix == replayed = SubSeq(live, 1, Len(replayed))
ReplayFinishes == <>Done
====
