---- MODULE DelegateResearch ----
\* Maps to: packages/coding-agent/src/tools/delegate-research-tool.ts (createDelegateResearchTool)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxTasks, MaxBatchSize

Workers == 1..MaxBatchSize
WorkerStates == {"idle", "running", "completed", "failed"}

VARIABLES tasksLeft, batchActive, state, completedTotal, failedTotal,
          parentAborted, progressEmitted, turnDone
vars == <<tasksLeft, batchActive, state, completedTotal, failedTotal,
          parentAborted, progressEmitted, turnDone>>

ActiveWorkers == {w \in Workers : state[w] # "idle"}
RunningWorkers == {w \in Workers : state[w] = "running"}
BatchCompleted == {w \in Workers : state[w] = "completed"}
BatchFailed == {w \in Workers : state[w] = "failed"}

Init ==
  /\ tasksLeft = MaxTasks
  /\ batchActive = FALSE
  /\ state = [w \in Workers |-> "idle"]
  /\ completedTotal = 0
  /\ failedTotal = 0
  /\ parentAborted = FALSE
  /\ progressEmitted = FALSE
  /\ turnDone = FALSE

StartBatch(k) ==
  /\ ~turnDone
  /\ ~parentAborted
  /\ ~batchActive
  /\ k \in 1..MaxBatchSize
  /\ k <= tasksLeft
  /\ tasksLeft' = tasksLeft - k
  /\ batchActive' = TRUE
  /\ state' = [w \in Workers |-> IF w <= k THEN "running" ELSE "idle"]
  /\ progressEmitted' = TRUE
  /\ UNCHANGED <<completedTotal, failedTotal, parentAborted, turnDone>>

WorkerComplete(w) ==
  /\ batchActive
  /\ ~parentAborted
  /\ state[w] = "running"
  /\ state' = [state EXCEPT ![w] = "completed"]
  /\ progressEmitted' = TRUE
  /\ UNCHANGED <<tasksLeft, batchActive, completedTotal, failedTotal,
                 parentAborted, turnDone>>

WorkerFail(w) ==
  /\ batchActive
  /\ state[w] = "running"
  /\ state' = [state EXCEPT ![w] = "failed"]
  /\ progressEmitted' = ~parentAborted
  /\ UNCHANGED <<tasksLeft, batchActive, completedTotal, failedTotal,
                 parentAborted, turnDone>>

WorkerTimeout(w) ==
  /\ batchActive
  /\ state[w] = "running"
  /\ state' = [state EXCEPT ![w] = "failed"]
  /\ progressEmitted' = ~parentAborted
  /\ UNCHANGED <<tasksLeft, batchActive, completedTotal, failedTotal,
                 parentAborted, turnDone>>

WorkerAbortDrain(w) ==
  /\ batchActive
  /\ parentAborted
  /\ state[w] = "running"
  /\ state' = [state EXCEPT ![w] = "failed"]
  /\ progressEmitted' = FALSE
  /\ UNCHANGED <<tasksLeft, batchActive, completedTotal, failedTotal,
                 parentAborted, turnDone>>

ParentAbort ==
  /\ ~turnDone
  /\ ~parentAborted
  /\ parentAborted' = TRUE
  /\ progressEmitted' = FALSE
  /\ turnDone' = IF batchActive THEN FALSE ELSE TRUE
  /\ UNCHANGED <<tasksLeft, batchActive, state, completedTotal, failedTotal>>

(* Promise.all waits for every worker to settle before returning or throwing abort. *)
BatchReturn ==
  /\ batchActive
  /\ RunningWorkers = {}
  /\ completedTotal' = completedTotal + Cardinality(BatchCompleted)
  /\ failedTotal' = failedTotal + Cardinality(BatchFailed)
  /\ batchActive' = FALSE
  /\ state' = [w \in Workers |-> "idle"]
  /\ progressEmitted' = FALSE
  /\ turnDone' = IF parentAborted \/ tasksLeft = 0 THEN TRUE ELSE FALSE
  /\ UNCHANGED <<tasksLeft, parentAborted>>

FinishTurn ==
  /\ ~turnDone
  /\ ~batchActive
  /\ turnDone' = TRUE
  /\ progressEmitted' = FALSE
  /\ UNCHANGED <<tasksLeft, batchActive, state, completedTotal, failedTotal, parentAborted>>

NextNoStutter ==
  \/ (\E k \in 1..MaxBatchSize : StartBatch(k))
  \/ (\E w \in Workers : WorkerComplete(w))
  \/ (\E w \in Workers : WorkerFail(w))
  \/ (\E w \in Workers : WorkerTimeout(w))
  \/ (\E w \in Workers : WorkerAbortDrain(w))
  \/ ParentAbort
  \/ BatchReturn
  \/ FinishTurn

Terminated ==
  /\ turnDone
  /\ ~batchActive
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Spec == Init /\ [][Next]_vars /\ WF_vars(NextNoStutter)

BudgetInvariant ==
  /\ tasksLeft \in 0..MaxTasks
  /\ completedTotal >= 0
  /\ failedTotal >= 0
  /\ completedTotal + failedTotal + Cardinality(ActiveWorkers) + tasksLeft = MaxTasks

BatchBoundaryInvariant ==
  /\ \A w \in Workers : state[w] \in WorkerStates
  /\ ~batchActive => ActiveWorkers = {}
  /\ batchActive => Cardinality(ActiveWorkers) >= 1

NoProgressAfterAbort ==
  parentAborted => ~progressEmitted

TerminalInvariant ==
  turnDone => ~batchActive

Invariants ==
  /\ BudgetInvariant
  /\ BatchBoundaryInvariant
  /\ NoProgressAfterAbort
  /\ TerminalInvariant

NoStartAfterAbort == [][parentAborted => tasksLeft' = tasksLeft]_vars
DrainBeforeReturn == [][(batchActive /\ ~batchActive') => RunningWorkers = {}]_vars
DrainAfterAbort == parentAborted ~> (RunningWorkers = {})
BatchEventuallyReturns == batchActive ~> ~batchActive
====
