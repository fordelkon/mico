---- MODULE FileMutationQueue ----
\* Maps to: packages/coding-agent/src/tools/filesystem/file-mutation-queue.ts (withFileMutationQueue)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANT MaxTasks

Tasks == 1..MaxTasks
Keys == {"a", "b"}
NoKey == "<none>"
TaskStates == {"init", "queued", "running", "resolved", "done"}

VARIABLES state, taskKey, waitsOn, tail, enqueuedOrder, startedOrder
vars == <<state, taskKey, waitsOn, tail, enqueuedOrder, startedOrder>>

Init ==
  /\ state = [t \in Tasks |-> "init"]
  /\ taskKey = [t \in Tasks |-> NoKey]
  /\ waitsOn = [t \in Tasks |-> 0]
  /\ tail = [k \in Keys |-> 0]
  /\ enqueuedOrder = [k \in Keys |-> <<>>]
  /\ startedOrder = [k \in Keys |-> <<>>]

Enqueue(t, k) ==
  /\ state[t] = "init"
  /\ k \in Keys
  /\ state' = [state EXCEPT ![t] = "queued"]
  /\ taskKey' = [taskKey EXCEPT ![t] = k]
  /\ waitsOn' = [waitsOn EXCEPT ![t] = tail[k]]
  /\ tail' = [tail EXCEPT ![k] = t]
  /\ enqueuedOrder' = [enqueuedOrder EXCEPT ![k] = Append(@, t)]
  /\ UNCHANGED startedOrder

(* Guard comes strictly from the awaited predecessor promise, never a circular running check. *)
Start(t) ==
  /\ state[t] = "queued"
  /\ IF waitsOn[t] = 0
     THEN TRUE
     ELSE state[waitsOn[t]] \in {"resolved", "done"}
  /\ state' = [state EXCEPT ![t] = "running"]
  /\ startedOrder' = [startedOrder EXCEPT ![taskKey[t]] = Append(@, t)]
  /\ UNCHANGED <<taskKey, waitsOn, tail, enqueuedOrder>>

(* Abstracts both return and thrown error: finally always resolves current.promise. *)
Resolve(t) ==
  /\ state[t] = "running"
  /\ state' = [state EXCEPT ![t] = "resolved"]
  /\ UNCHANGED <<taskKey, waitsOn, tail, enqueuedOrder, startedOrder>>

(* Tail cleanup deletes the map entry only when it still points to this task. *)
Cleanup(t) ==
  /\ state[t] = "resolved"
  /\ state' = [state EXCEPT ![t] = "done"]
  /\ tail' =
       IF tail[taskKey[t]] = t
       THEN [tail EXCEPT ![taskKey[t]] = 0]
       ELSE tail
  /\ UNCHANGED <<taskKey, waitsOn, enqueuedOrder, startedOrder>>

NextNoStutter ==
  \/ (\E t \in Tasks, k \in Keys : Enqueue(t, k))
  \/ (\E t \in Tasks : Start(t))
  \/ (\E t \in Tasks : Resolve(t))
  \/ (\E t \in Tasks : Cleanup(t))

Terminated ==
  /\ \A t \in Tasks : state[t] = "done"
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Spec == Init /\ [][Next]_vars /\ WF_vars(NextNoStutter)

TypeInvariant ==
  /\ \A t \in Tasks : state[t] \in TaskStates
  /\ \A t \in Tasks : taskKey[t] \in Keys \cup {NoKey}
  /\ \A t \in Tasks : waitsOn[t] \in Tasks \cup {0}
  /\ \A k \in Keys : tail[k] \in Tasks \cup {0}

MutualExclusion ==
  \A k \in Keys :
    Cardinality({t \in Tasks : state[t] = "running" /\ taskKey[t] = k}) <= 1

FifoPerKey ==
  \A k \in Keys :
    /\ Len(startedOrder[k]) <= Len(enqueuedOrder[k])
    /\ \A i \in 1..Len(startedOrder[k]) : startedOrder[k][i] = enqueuedOrder[k][i]

NoMapLeakWhenQuiescent ==
  \A k \in Keys :
    (\A t \in Tasks : taskKey[t] = k => state[t] \in {"init", "done"}) => tail[k] = 0

Invariants ==
  /\ TypeInvariant
  /\ MutualExclusion
  /\ FifoPerKey
  /\ NoMapLeakWhenQuiescent

AllQueuedComplete ==
  \A t \in Tasks : state[t] = "queued" ~> state[t] = "done"
====
