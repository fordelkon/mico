---- MODULE WorktreeMergeGate ----
\* Maps to: packages/coding-agent/src/agents/isolation/file-leases/registry.ts (FileLeaseRegistry)
\*          packages/coding-agent/src/agents/isolation/worktree-pool/pool.ts (WorktreePool)
\*          packages/coding-agent/src/agents/isolation/worktree-pool/diff.ts (inspectWorktreeDiff)
\*          packages/coding-agent/src/agents/isolation/patch-transaction/transaction.ts (executePatchTransaction)
\*          packages/coding-agent/src/agents/orchestration/{coordinator,writable-runner}.ts
\* One live pool with serialized merge decisions and default automatic cleanup.
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxWorkers

Workers == 1..MaxWorkers
Files == {"a", "b"}
Versions == {0, 1, 2}
MergeModes == {"auto", "manual"}
ReviewStates == {"ready_for_merge", "conflict"}
WorktreeStates ==
  ReviewStates \cup {"idle", "active", "verifying", "committed", "rolled_back", "discarded", "cleaned"}

VARIABLES mainTree, leases, wtState, mergeMode, wtBaseTree, wtTree, backupTree,
          mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected
vars == <<mainTree, leases, wtState, mergeMode, wtBaseTree, wtTree, backupTree,
          mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>

Touched(w) == {f \in Files : wtTree[w][f] # wtBaseTree[w][f]}
AnyWorkerLeased(f) == \E w \in Workers : f \in leases[w]
ZeroTree == [f \in Files |-> 0]

Init ==
  /\ mainTree = ZeroTree
  /\ leases = [w \in Workers |-> {}]
  /\ wtState = [w \in Workers |-> "idle"]
  /\ mergeMode = [w \in Workers |-> "auto"]
  /\ wtBaseTree = [w \in Workers |-> ZeroTree]
  /\ wtTree = [w \in Workers |-> ZeroTree]
  /\ backupTree = ZeroTree
  /\ mergeLock = 0
  /\ preMergeTree = ZeroTree
  /\ lastVerifyFailed = FALSE
  /\ externalDriftUsed = FALSE
  /\ diffInspected = [w \in Workers |-> FALSE]

\* Worker acquires an exclusive lease on one unleased file and snapshots mainTree into an isolated worktree.
AcquireWorktreeAndLease(w, f, mode) ==
  /\ wtState[w] = "idle"
  /\ mergeLock = 0
  /\ ~AnyWorkerLeased(f)
  /\ mode \in MergeModes
  /\ wtState' = [wtState EXCEPT ![w] = "active"]
  /\ mergeMode' = [mergeMode EXCEPT ![w] = mode]
  /\ leases' = [leases EXCEPT ![w] = {f}]
  /\ wtBaseTree' = [wtBaseTree EXCEPT ![w] = mainTree]
  /\ wtTree' = [wtTree EXCEPT ![w] = mainTree]
  /\ diffInspected' = [diffInspected EXCEPT ![w] = FALSE]
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, backupTree, mergeLock, preMergeTree, externalDriftUsed>>

\* Worker mutates only a file covered by its exclusive file lease inside its isolated worktree.
WorkerEdit(w, f) ==
  /\ wtState[w] = "active"
  /\ f \in leases[w]
  /\ wtTree[w][f] = wtBaseTree[w][f]
  /\ wtTree' = [wtTree EXCEPT ![w][f] = 1]
  /\ UNCHANGED <<mainTree, leases, wtState, mergeMode, wtBaseTree, backupTree,
                 mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>

\* Manual-merge worker finishes execution and retains worktree + file leases in ready_for_merge.
MarkReadyForMerge(w) ==
  /\ wtState[w] = "active"
  /\ mergeMode[w] = "manual"
  /\ Touched(w) # {}
  /\ wtState' = [wtState EXCEPT ![w] = "ready_for_merge"]
  /\ UNCHANGED <<mainTree, leases, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>

\* Non-mutating diff inspection reads worktree against wtBaseTree without touching mainTree, wtTree, or leases.
InspectDiff(w) ==
  /\ wtState[w] \in (ReviewStates \cup {"active"})
  /\ ~diffInspected[w]
  /\ diffInspected' = [diffInspected EXCEPT ![w] = TRUE]
  /\ UNCHANGED <<mainTree, leases, wtState, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed>>

\* Simulates an external mutation in mainCwd causing base drift after worktree creation.
ExternalMainDrift(f) ==
  /\ ~externalDriftUsed
  /\ mergeLock = 0
  /\ \E w \in Workers : wtState[w] \in {"active", "ready_for_merge"}
  /\ mainTree[f] = 0
  /\ mainTree' = [mainTree EXCEPT ![f] = 2]
  /\ externalDriftUsed' = TRUE
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<leases, wtState, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, diffInspected>>

\* Automatic and manual merges share the same lease, base and backup checks.
BeginPatchApply(w) ==
  /\ wtState[w] = (IF mergeMode[w] = "auto" THEN "active" ELSE "ready_for_merge")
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
  /\ UNCHANGED <<leases, mergeMode, wtBaseTree, wtTree, externalDriftUsed, diffInspected>>

\* A conflict still permits inspection and discard.
ManualDiscard(w) ==
  /\ wtState[w] \in ReviewStates
  /\ mergeMode[w] = "manual"
  /\ mergeLock # w
  /\ wtState' = [wtState EXCEPT ![w] = "discarded"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, externalDriftUsed, diffInspected>>

FailedMerge(w, reviewState) ==
  IF mergeMode[w] = "manual"
  THEN /\ wtState' = [wtState EXCEPT ![w] = reviewState]
       /\ UNCHANGED leases
  ELSE /\ wtState' = [wtState EXCEPT ![w] = "rolled_back"]
       /\ leases' = [leases EXCEPT ![w] = {}]

RejectOnBaseDrift(w) ==
  /\ wtState[w] = (IF mergeMode[w] = "auto" THEN "active" ELSE "ready_for_merge")
  /\ mergeLock = 0
  /\ Touched(w) # {}
  /\ \E f \in Touched(w) : mainTree[f] # wtBaseTree[w][f]
  /\ FailedMerge(w, "conflict")
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, externalDriftUsed, diffInspected>>

\* Stage 5a: Verification succeeded -> commit changes, release merge lock and file leases.
VerifyPass(w) ==
  /\ wtState[w] = "verifying"
  /\ mergeLock = w
  /\ wtState' = [wtState EXCEPT ![w] = "committed"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ mergeLock' = 0
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree,
                 preMergeTree, externalDriftUsed, diffInspected>>

\* Stage 5b: Verification failed -> atomic rollback restores mainTree byte-for-byte from backupTree.
VerifyFailRollback(w) ==
  /\ wtState[w] = "verifying"
  /\ mergeLock = w
  /\ mainTree' = backupTree
  /\ FailedMerge(w, "ready_for_merge")
  /\ mergeLock' = 0
  /\ lastVerifyFailed' = TRUE
  /\ UNCHANGED <<mergeMode, wtBaseTree, wtTree, backupTree, preMergeTree,
                 externalDriftUsed, diffInspected>>

\* Cleanup or Orphan Janitor removes finished, discarded, or abandoned worktrees and releases held leases.
CleanupWorktree(w) ==
  /\ wtState[w] \in {"active", "committed", "rolled_back", "discarded"}
  /\ mergeLock # w
  /\ wtState' = [wtState EXCEPT ![w] = "cleaned"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree, mergeLock,
                 preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>

NextNoStutter ==
  \/ (\E w \in Workers, f \in Files, mode \in MergeModes : AcquireWorktreeAndLease(w, f, mode))
  \/ (\E w \in Workers, f \in Files : WorkerEdit(w, f))
  \/ (\E w \in Workers : MarkReadyForMerge(w))
  \/ (\E w \in Workers : InspectDiff(w))
  \/ (\E f \in Files : ExternalMainDrift(f))
  \/ (\E w \in Workers : BeginPatchApply(w))
  \/ (\E w \in Workers : ManualDiscard(w))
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
       /\ mergeMode[w] \in MergeModes
       /\ wtBaseTree[w] \in [Files -> Versions]
       /\ wtTree[w] \in [Files -> Versions]
       /\ diffInspected[w] \in BOOLEAN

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
    wtState[w] \in {"idle", "committed", "rolled_back", "discarded", "cleaned"} => leases[w] = {}

ReviewRetainsPatch ==
  \A w \in Workers :
    wtState[w] \in ReviewStates =>
      (mergeMode[w] = "manual" /\ Touched(w) # {} /\ Touched(w) \subseteq leases[w])

Invariants ==
  /\ TypeInvariant
  /\ DisjointFileLeases
  /\ NoApplyOnBaseDriftState
  /\ FailedVerifyRestoresOriginalTreeHash
  /\ LeasesReleasedOnTerminal
  /\ ReviewRetainsPatch

InspectDiffIsNonMutating ==
  [][\A w \in Workers :
      (diffInspected[w] = FALSE /\ diffInspected'[w] = TRUE)
        => (mainTree' = mainTree /\ wtTree' = wtTree /\ leases' = leases /\ wtState' = wtState)]_vars

ManualDiscardPreservesMainTree ==
  [][\A w \in Workers :
      (wtState[w] \in ReviewStates /\ wtState'[w] = "discarded")
        => (mainTree' = mainTree /\ leases'[w] = {})]_vars

NoApplyOnBaseDrift ==
  [][\A w \in Workers :
      (wtState[w] \in {"active", "ready_for_merge"} /\ wtState'[w] = "verifying")
        => (\A f \in Touched(w) : mainTree[f] = wtBaseTree[w][f])]_vars

RollbackRestoresMainTree ==
  [][\A w \in Workers :
      (wtState[w] = "verifying" /\ wtState'[w] \notin {"verifying", "committed"})
        => (mainTree' = preMergeTree /\ mergeLock' = 0 /\
            (mergeMode[w] = "manual" => wtState'[w] = "ready_for_merge"))]_vars

ManualFailurePreservesReview ==
  [][\A w \in Workers :
      /\ (mergeMode[w] = "manual" /\ RejectOnBaseDrift(w)) =>
           (wtState'[w] = "conflict" /\ mainTree' = mainTree)
      /\ (wtState[w] \in (ReviewStates \cup {"verifying"}) /\ mergeMode[w] = "manual" /\
          wtState'[w] \notin {"committed", "discarded"}) =>
           (wtState'[w] \in (ReviewStates \cup {"verifying"}) /\
            leases'[w] = leases[w] /\ wtTree'[w] = wtTree[w])]_vars

\* A reviewer can keep a patch open or retry verification indefinitely.
OrphanCleanupLiveness ==
  \A w \in Workers :
    /\ (wtState[w] = "active") ~> (wtState[w] \in (ReviewStates \cup {"cleaned"}))
    /\ (wtState[w] \in {"committed", "rolled_back", "discarded"}) ~> (wtState[w] = "cleaned")

MergeLockEventuallyReleased ==
  (mergeLock # 0) ~> (mergeLock = 0)
====
