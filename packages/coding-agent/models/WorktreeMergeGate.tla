---- MODULE WorktreeMergeGate ----
\* Maps to: packages/coding-agent/src/workspace/file-leases.ts (FileLeaseRegistry)
\*          packages/coding-agent/src/workspace/worktree-pool.ts (WorktreePool)
\*          packages/coding-agent/src/workspace/patch-transaction.ts (executePatchTransaction)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxWorkers

Workers == 1..MaxWorkers
Files == {"a", "b"}
Versions == {0, 1, 2}
WorktreeStates == {"idle", "active", "verifying", "committed", "rolled_back", "cleaned"}

VARIABLES mainTree, leases, wtState, wtBaseTree, wtTree, backupTree,
          mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed
vars == <<mainTree, leases, wtState, wtBaseTree, wtTree, backupTree,
          mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed>>

Touched(w) == {f \in Files : wtTree[w][f] # wtBaseTree[w][f]}
AnyWorkerLeased(f) == \E w \in Workers : f \in leases[w]
ZeroTree == [f \in Files |-> 0]

Init ==
  /\ mainTree = ZeroTree
  /\ leases = [w \in Workers |-> {}]
  /\ wtState = [w \in Workers |-> "idle"]
  /\ wtBaseTree = [w \in Workers |-> ZeroTree]
  /\ wtTree = [w \in Workers |-> ZeroTree]
  /\ backupTree = ZeroTree
  /\ mergeLock = 0
  /\ preMergeTree = ZeroTree
  /\ lastVerifyFailed = FALSE
  /\ externalDriftUsed = FALSE

\* Worker acquires an exclusive lease on one unleased file and snapshots mainTree into an isolated worktree.
AcquireWorktreeAndLease(w, f) ==
  /\ wtState[w] = "idle"
  /\ mergeLock = 0
  /\ ~AnyWorkerLeased(f)
  /\ wtState' = [wtState EXCEPT ![w] = "active"]
  /\ leases' = [leases EXCEPT ![w] = {f}]
  /\ wtBaseTree' = [wtBaseTree EXCEPT ![w] = mainTree]
  /\ wtTree' = [wtTree EXCEPT ![w] = mainTree]
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, backupTree, mergeLock, preMergeTree, externalDriftUsed>>

\* Worker mutates only a file covered by its exclusive file lease inside its isolated worktree.
WorkerEdit(w, f) ==
  /\ wtState[w] = "active"
  /\ f \in leases[w]
  /\ wtTree[w][f] = wtBaseTree[w][f]
  /\ wtTree' = [wtTree EXCEPT ![w][f] = 1]
  /\ UNCHANGED <<mainTree, leases, wtState, wtBaseTree, backupTree,
                 mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed>>

\* Simulates an external mutation in mainCwd causing base drift after worktree creation.
ExternalMainDrift(f) ==
  /\ ~externalDriftUsed
  /\ mergeLock = 0
  /\ \E w \in Workers : wtState[w] = "active"
  /\ mainTree[f] = 0
  /\ mainTree' = [mainTree EXCEPT ![f] = 2]
  /\ externalDriftUsed' = TRUE
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<leases, wtState, wtBaseTree, wtTree, backupTree, mergeLock, preMergeTree>>

\* Stages 1-4a: Lease gate + PlanFence base currency check + shadow-git backup + staged apply.
BeginPatchApply(w) ==
  /\ wtState[w] = "active"
  /\ mergeLock = 0
  /\ Touched(w) # {}
  /\ Touched(w) \subseteq leases[w]
  \* Stage 2 (PlanFence): every touched file in mainTree must still match wtBaseTree[w].
  /\ \A f \in Touched(w) : mainTree[f] = wtBaseTree[w][f]
  /\ backupTree' = mainTree
  /\ preMergeTree' = mainTree
  /\ mainTree' = [f \in Files |-> IF f \in Touched(w) THEN wtTree[w][f] ELSE mainTree[f]]
  /\ wtState' = [wtState EXCEPT ![w] = "verifying"]
  /\ mergeLock' = w
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<leases, wtBaseTree, wtTree, externalDriftUsed>>

\* Stage 2 (PlanFence) rejection: base drift detected; reject without touching mainTree.
RejectOnBaseDrift(w) ==
  /\ wtState[w] = "active"
  /\ mergeLock = 0
  /\ Touched(w) # {}
  /\ \E f \in Touched(w) : mainTree[f] # wtBaseTree[w][f]
  /\ wtState' = [wtState EXCEPT ![w] = "rolled_back"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, wtBaseTree, wtTree, backupTree, mergeLock, preMergeTree, externalDriftUsed>>

\* Stage 5a: Verification succeeded -> commit changes, release merge lock and file leases.
VerifyPass(w) ==
  /\ wtState[w] = "verifying"
  /\ mergeLock = w
  /\ wtState' = [wtState EXCEPT ![w] = "committed"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ mergeLock' = 0
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, wtBaseTree, wtTree, backupTree, preMergeTree, externalDriftUsed>>

\* Stage 5b: Verification failed -> atomic rollback restores mainTree byte-for-byte from backupTree.
VerifyFailRollback(w) ==
  /\ wtState[w] = "verifying"
  /\ mergeLock = w
  /\ mainTree' = backupTree
  /\ wtState' = [wtState EXCEPT ![w] = "rolled_back"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ mergeLock' = 0
  /\ lastVerifyFailed' = TRUE
  /\ UNCHANGED <<wtBaseTree, wtTree, backupTree, preMergeTree, externalDriftUsed>>

\* Cleanup or Orphan Janitor removes finished or abandoned worktrees and releases any held leases.
CleanupWorktree(w) ==
  /\ wtState[w] \in {"active", "committed", "rolled_back"}
  /\ mergeLock # w
  /\ wtState' = [wtState EXCEPT ![w] = "cleaned"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ UNCHANGED <<mainTree, wtBaseTree, wtTree, backupTree, mergeLock,
                 preMergeTree, lastVerifyFailed, externalDriftUsed>>

NextNoStutter ==
  \/ (\E w \in Workers, f \in Files : AcquireWorktreeAndLease(w, f))
  \/ (\E w \in Workers, f \in Files : WorkerEdit(w, f))
  \/ (\E f \in Files : ExternalMainDrift(f))
  \/ (\E w \in Workers : BeginPatchApply(w))
  \/ (\E w \in Workers : RejectOnBaseDrift(w))
  \/ (\E w \in Workers : VerifyPass(w))
  \/ (\E w \in Workers : VerifyFailRollback(w))
  \/ (\E w \in Workers : CleanupWorktree(w))

Terminated ==
  /\ \A w \in Workers : wtState[w] = "cleaned"
  /\ mergeLock = 0
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Fairness ==
  /\ \A w \in Workers : WF_vars(VerifyPass(w) \/ VerifyFailRollback(w))
  /\ \A w \in Workers : WF_vars(CleanupWorktree(w))
  /\ WF_vars(NextNoStutter)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeInvariant ==
  /\ mainTree \in [Files -> Versions]
  /\ backupTree \in [Files -> Versions]
  /\ preMergeTree \in [Files -> Versions]
  /\ mergeLock \in Workers \cup {0}
  /\ lastVerifyFailed \in BOOLEAN
  /\ externalDriftUsed \in BOOLEAN
  /\ \A w \in Workers :
       /\ leases[w] \subseteq Files
       /\ wtState[w] \in WorktreeStates
       /\ wtBaseTree[w] \in [Files -> Versions]
       /\ wtTree[w] \in [Files -> Versions]

DisjointFileLeases ==
  \A w1 \in Workers, w2 \in Workers :
    w1 # w2 => (leases[w1] \cap leases[w2] = {})

NoApplyOnBaseDriftState ==
  \A w \in Workers :
    wtState[w] = "verifying" => (\A f \in Touched(w) : preMergeTree[f] = wtBaseTree[w][f])

FailedVerifyRestoresOriginalTreeHash ==
  lastVerifyFailed => (mainTree = preMergeTree)

LeasesReleasedOnTerminal ==
  \A w \in Workers :
    wtState[w] \in {"idle", "committed", "rolled_back", "cleaned"} => leases[w] = {}

Invariants ==
  /\ TypeInvariant
  /\ DisjointFileLeases
  /\ NoApplyOnBaseDriftState
  /\ FailedVerifyRestoresOriginalTreeHash
  /\ LeasesReleasedOnTerminal

NoApplyOnBaseDrift ==
  [][\A w \in Workers :
      (wtState[w] = "active" /\ wtState'[w] = "verifying")
        => (\A f \in Touched(w) : mainTree[f] = wtBaseTree[w][f])]_vars

RollbackRestoresMainTree ==
  [][\A w \in Workers :
      (wtState[w] = "verifying" /\ wtState'[w] = "rolled_back")
        => (mainTree' = preMergeTree)]_vars

OrphanCleanupLiveness ==
  \A w \in Workers :
    (wtState[w] \in {"active", "committed", "rolled_back"}) ~> (wtState[w] = "cleaned")

MergeLockEventuallyReleased ==
  (mergeLock # 0) ~> (mergeLock = 0)
====
