---- MODULE DelegateResearch ----
EXTENDS Integers, TLC

CONSTANT MaxTasks

VARIABLES tasksLeft, started, running, settled, completed, failed, aborted
vars == <<tasksLeft, started, running, settled, completed, failed, aborted>>

Init ==
  /\ tasksLeft = MaxTasks
  /\ started = 0
  /\ running = 0
  /\ settled = 0
  /\ completed = 0
  /\ failed = 0
  /\ aborted = FALSE

StartWorker ==
  /\ ~aborted
  /\ tasksLeft > 0
  /\ tasksLeft' = tasksLeft - 1
  /\ started' = started + 1
  /\ running' = running + 1
  /\ UNCHANGED <<settled, completed, failed, aborted>>

CompleteWorker ==
  /\ ~aborted
  /\ running > 0
  /\ running' = running - 1
  /\ settled' = settled + 1
  /\ completed' = completed + 1
  /\ UNCHANGED <<tasksLeft, started, failed, aborted>>

FailWorker ==
  /\ ~aborted
  /\ running > 0
  /\ running' = running - 1
  /\ settled' = settled + 1
  /\ failed' = failed + 1
  /\ UNCHANGED <<tasksLeft, started, completed, aborted>>

AbortWorkers ==
  /\ ~aborted
  /\ aborted' = TRUE
  /\ settled' = settled + running
  /\ failed' = failed + running
  /\ running' = 0
  /\ UNCHANGED <<tasksLeft, started, completed>>

Noop == UNCHANGED vars
Next == StartWorker \/ CompleteWorker \/ FailWorker \/ AbortWorkers \/ Noop
Spec == Init /\ [][Next]_vars

BudgetInvariant ==
  /\ tasksLeft >= 0
  /\ tasksLeft <= MaxTasks
  /\ started + tasksLeft = MaxTasks

SettlementInvariant ==
  /\ settled = completed + failed
  /\ settled <= started

AbortInvariant == ~aborted \/ running = 0

Invariants ==
  /\ BudgetInvariant
  /\ SettlementInvariant
  /\ AbortInvariant
====
