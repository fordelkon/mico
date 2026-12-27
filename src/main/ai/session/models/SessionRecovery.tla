---- MODULE SessionRecovery ----
\* SqliteSessionStore.recoverInterruptedRuns: SessionRuns commits the parent
\* first. SubagentRunsRepo settles all interrupted workers in a second transaction.
EXTENDS Integers, TLC

CONSTANT MaxWorkers, MaxRestarts
Workers == 1..MaxWorkers
Active == {"queued", "running", "waiting_approval", "waiting_parent", "wrapping_up"}
Preserved == {"waiting_merge", "completed"}

VARIABLES phase, restarts, initial, parent, failures, parentAudits,
          worker, workerAudits, approvals, pending, staged
durable == <<parent, failures, parentAudits, worker, workerAudits, approvals, pending>>
vars == <<phase, restarts, initial, durable, staged>>

Init ==
  /\ phase = "parent"
  /\ restarts = 0
  /\ initial \in [Workers -> Active \cup Preserved]
  /\ parent = "running"
  /\ failures = 0
  /\ parentAudits = 0
  /\ worker = initial
  /\ workerAudits = [w \in Workers |-> 0]
  /\ approvals = {w \in Workers : initial[w] = "waiting_approval"}
  /\ pending = {w \in Workers : initial[w] \in Active}
  /\ staged = {}

\* An empty parent scan on restart must still proceed to worker recovery.
RecoverParent ==
  /\ phase = "parent"
  /\ IF parent = "running"
     THEN /\ parent' = "interrupted"
          /\ failures' = failures + 1
          /\ parentAudits' = parentAudits + 1
     ELSE UNCHANGED <<parent, failures, parentAudits>>
  /\ phase' = "workers"
  /\ UNCHANGED <<initial, restarts, worker, workerAudits, approvals, pending, staged>>

Remaining == {w \in Workers : worker[w] \in Active} \ staged

StageWorker(w) ==
  /\ phase = "workers"
  /\ w \in Remaining
  /\ staged' = staged \cup {w}
  /\ UNCHANGED <<phase, restarts, initial, durable>>

CommitWorkers ==
  /\ phase = "workers"
  /\ Remaining = {}
  /\ worker' = [w \in Workers |-> IF w \in staged THEN "aborted" ELSE worker[w]]
  /\ workerAudits' = [w \in Workers |-> IF w \in staged THEN workerAudits[w] + 1 ELSE workerAudits[w]]
  /\ approvals' = approvals \ staged
  /\ pending' = pending \ staged
  /\ staged' = {}
  /\ phase' = "ready"
  /\ UNCHANGED <<initial, restarts, parent, failures, parentAudits>>

\* A crash or transaction failure rolls back staged work. Restarting from
\* ready checks that another startup without new runs leaves no extra records.
Restart ==
  /\ restarts < MaxRestarts
  /\ restarts' = restarts + 1
  /\ phase' = "parent"
  /\ staged' = {}
  /\ UNCHANGED <<initial, durable>>

Recover == RecoverParent \/ (\E w \in Workers : StageWorker(w)) \/ CommitWorkers
Next == Recover \/ Restart \/ (phase = "ready" /\ UNCHANGED vars)

\* Bounded restarts and fair storage progress exclude permanent outages.
Spec == Init /\ [][Next]_vars /\ WF_vars(Recover)

ParentSettlement ==
  /\ parent \in {"running", "interrupted"}
  /\ phase # "parent" => parent = "interrupted"
  /\ failures = (IF parent = "running" THEN 0 ELSE 1)
  /\ parentAudits = failures

WorkerSettlement ==
  /\ \A w \in Workers :
       /\ worker[w] \in (IF initial[w] \in Preserved THEN {initial[w]} ELSE {initial[w], "aborted"})
       /\ workerAudits[w] = (IF worker[w] = "aborted" THEN 1 ELSE 0)
  /\ approvals = {w \in Workers : worker[w] = "waiting_approval"}
  /\ pending = {w \in Workers : worker[w] \in Active}
  /\ phase = "ready" => pending = {}

WorkerAtomicity ==
  \/ worker = initial /\ phase # "ready"
  \/ parent = "interrupted" /\ pending = {}

CommittedRecoverySurvivesRestart ==
  [][ /\ (parent = "interrupted") => parent' = "interrupted"
      /\ (parent = "interrupted" /\ pending = {}) => UNCHANGED durable ]_vars
EventuallyReady == <>[](phase = "ready")
====
