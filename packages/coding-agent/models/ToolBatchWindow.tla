---- MODULE ToolBatchWindow ----
\* Maps to AsyncRwLock (src/tools/registry/async-rw-lock.ts) and ToolBatchScheduler.runLockedWindow (src/tools/registry/batch.ts).
\* One window of effective calls after hook review. IDs are submission positions.
\* A write represents any exclusive call. A tool error returned as data still resolves.
EXTENDS Integers, Sequences, FiniteSets

CONSTANT Calls, ReadLimit
Ids == 1..Calls
Terminal == {"resolved", "rejected", "skipped"}

VARIABLES writes, queue, readers, writer, phase, cancelled, failed, result
vars == <<writes, queue, readers, writer, phase, cancelled, failed, result>>

Init ==
  /\ writes \in SUBSET Ids
  /\ queue = [i \in Ids |-> i]
  /\ readers = 0
  /\ writer = FALSE
  /\ phase = [i \in Ids |-> "queued"]
  /\ cancelled = FALSE
  /\ failed = FALSE
  /\ result = "pending"

(* Lock acquisition and drainQueue grant the eligible FIFO prefix synchronously.
   The awaiting continuations can observe a stop after grant, before execute. *)
CanGrant ==
  IF queue = <<>> THEN FALSE
  ELSE ~writer /\ (IF Head(queue) \in writes THEN readers = 0 ELSE readers < ReadLimit)

Grant ==
  LET i == Head(queue) IN
    /\ queue' = Tail(queue)
    /\ writer' = (i \in writes)
    /\ readers' = IF i \in writes THEN readers ELSE readers + 1
    /\ phase' = [phase EXCEPT ![i] = "granted"]
    /\ UNCHANGED <<writes, cancelled, failed, result>>

(* The catch and finally blocks run together. Even skipped calls release their lock. *)
Release(i, outcome) ==
  /\ readers' = IF i \in writes THEN readers ELSE readers - 1
  /\ writer' = IF i \in writes THEN FALSE ELSE writer
  /\ phase' = [phase EXCEPT ![i] = outcome]
  /\ failed' = (failed \/ outcome # "resolved")
  /\ UNCHANGED <<writes, queue, cancelled, result>>

Dispatch(i) ==
  /\ phase[i] = "granted"
  /\ IF failed \/ cancelled
     THEN Release(i, "skipped")
     ELSE /\ phase' = [phase EXCEPT ![i] = "running"]
          /\ UNCHANGED <<writes, queue, readers, writer, cancelled, failed, result>>

Settle(i) ==
  /\ phase[i] = "running"
  /\ (Release(i, "resolved") \/ Release(i, "rejected"))

(* A late abort need not reject a window if every call already started and resolves. *)
Cancel ==
  /\ ~cancelled
  /\ cancelled' = TRUE
  /\ UNCHANGED <<writes, queue, readers, writer, phase, failed, result>>

Return ==
  /\ \A i \in Ids : phase[i] \in Terminal
  /\ result' = IF failed THEN "failure" ELSE "success"
  /\ UNCHANGED <<writes, queue, readers, writer, phase, cancelled, failed>>

Progress ==
  /\ result = "pending"
  /\ IF CanGrant THEN Grant
     ELSE Cancel \/ Return \/ (\E i \in Ids : Dispatch(i) \/ Settle(i))

Next == Progress \/ (result # "pending" /\ UNCHANGED vars)
\* Finite window, one optional cancellation. Weak fairness assumes running calls settle.
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

Holders == {i \in Ids : phase[i] \in {"granted", "running"}}
Admitted == {i \in Ids : phase[i] # "queued"}
Started == {i \in Ids : phase[i] \in {"running", "resolved", "rejected"}}
HasRejection == \E i \in Ids : phase[i] = "rejected"

LockAccounting ==
  /\ readers = Cardinality(Holders \ writes)
  /\ readers <= ReadLimit
  /\ writer = ((Holders \cap writes) # {})
  /\ (writer => Cardinality(Holders) = 1)

FifoBarriers ==
  /\ Admitted = 1..Cardinality(Admitted)
  /\ \A i \in Admitted, j \in Ids :
       (j < i /\ (i \in writes \/ j \in writes)) => phase[j] \in Terminal

DrainBeforeReturn ==
  result # "pending" =>
    /\ queue = <<>>
    /\ Holders = {}
    /\ ((result = "success") <=> (\A i \in Ids : phase[i] = "resolved"))

Invariants ==
  /\ LockAccounting
  /\ FifoBarriers
  /\ DrainBeforeReturn
  /\ ((\E i \in Ids : phase[i] = "skipped") => (cancelled \/ HasRejection))

NoStartsAfterStop == [][(cancelled \/ HasRejection) => Started' = Started]_vars
EventuallyReturns == <>(result # "pending")
====
