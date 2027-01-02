---- MODULE WorktreeMergeGate ----
\* Maps to: packages/coding-agent/src/agents/isolation/file-leases/registry.ts (FileLeaseRegistry)
\*          packages/coding-agent/src/agents/isolation/worktree-pool/pool.ts (WorktreePool)
\*          packages/coding-agent/src/agents/isolation/worktree-pool/diff.ts (inspectWorktreeDiff)
\*          packages/coding-agent/src/agents/isolation/patch-transaction/transaction.ts (executePatchTransaction)
\*          packages/coding-agent/src/agents/orchestration/state/worktree-review.ts,
\*          packages/coding-agent/src/agents/orchestration/execution/worktree-runner.ts
\*          src/main/ai/session/session-host.ts (manual merge and discard)
\* One live pool, one worktree generation per worker. A store failure returns
\* control to the patch transaction. Process death and restart are outside this model.
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxWorkers

Workers == 1..MaxWorkers
Files == {"a", "b"}
Versions == {0, 1, 2}
MergeModes == {"auto", "manual"}
ReviewStates == {"ready_for_merge", "conflict"}
PatchStates == {"verifying", "recording"}
MergeInFlight == {"preparing"} \cup PatchStates
TerminalStates == {"committed", "rolled_back", "discarded"}
WorktreeStates ==
  ReviewStates \cup MergeInFlight \cup TerminalStates \cup {"idle", "active", "cleaned"}

VARIABLES mainTree, leases, wtState, mergeMode, wtBaseTree, wtTree, backupTree,
          mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected,
          pendingDiscard
gate == <<mainTree, leases, wtState, mergeMode, wtBaseTree, wtTree, backupTree,
          mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>
vars == <<gate, pendingDiscard>>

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
  /\ pendingDiscard = 0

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
  /\ \E w \in Workers : wtState[w] \in {"active", "ready_for_merge", "preparing"}
  /\ mainTree[f] = 0
  /\ mainTree' = [mainTree EXCEPT ![f] = 2]
  /\ externalDriftUsed' = TRUE
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<leases, wtState, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, diffInspected>>

\* Reserve the worktree before asynchronous checks and before taking the workspace lock.
BeginManualMerge(w) ==
  /\ wtState[w] \in ReviewStates
  /\ mergeMode[w] = "manual"
  /\ wtState' = [wtState EXCEPT ![w] = "preparing"]
  /\ UNCHANGED <<mainTree, leases, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>

\* Automatic and manual merges share the same lease, base and backup checks.
BeginPatchApply(w) ==
  /\ wtState[w] = (IF mergeMode[w] = "auto" THEN "active" ELSE "preparing")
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

CanDiscard(w) ==
  /\ wtState[w] \in ReviewStates
  /\ mergeMode[w] = "manual"
  /\ leases[w] # {}

ManualDiscard(w) ==
  /\ CanDiscard(w)
  /\ wtState' = [wtState EXCEPT ![w] = "discarded"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, externalDriftUsed, diffInspected>>

\* One caller can read an eligible run and arrive later, even after another
\* caller has merged, discarded or cleaned this worktree. Recheck at admission.
PreviewDiscard(w) ==
  /\ pendingDiscard = 0
  /\ CanDiscard(w)
  /\ pendingDiscard' = w
  /\ UNCHANGED gate

ResolveDiscard(w) ==
  /\ pendingDiscard = w
  /\ pendingDiscard' = 0
  /\ IF CanDiscard(w) THEN ManualDiscard(w) ELSE UNCHANGED gate

FailedMerge(w, reviewState) ==
  IF mergeMode[w] = "manual"
  THEN /\ wtState' = [wtState EXCEPT ![w] = reviewState]
       /\ UNCHANGED leases
  ELSE /\ wtState' = [wtState EXCEPT ![w] = "rolled_back"]
       /\ leases' = [leases EXCEPT ![w] = {}]

RejectOnBaseDrift(w) ==
  /\ wtState[w] = (IF mergeMode[w] = "auto" THEN "active" ELSE "preparing")
  /\ mergeLock = 0
  /\ Touched(w) # {}
  /\ \E f \in Touched(w) : mainTree[f] # wtBaseTree[w][f]
  /\ FailedMerge(w, "conflict")
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, externalDriftUsed, diffInspected>>

\* A valid receipt starts the manual store write while the backup, lock and leases remain held.
BeginRecording(w) ==
  /\ wtState[w] = "verifying"
  /\ mergeMode[w] = "manual"
  /\ mergeLock = w
  /\ wtState' = [wtState EXCEPT ![w] = "recording"]
  /\ UNCHANGED <<mainTree, leases, mergeMode, wtBaseTree, wtTree, backupTree,
                 mergeLock, preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>

CommitPatch(w) ==
  /\ wtState[w] = (IF mergeMode[w] = "manual" THEN "recording" ELSE "verifying")
  /\ mergeLock = w
  /\ wtState' = [wtState EXCEPT ![w] = "committed"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ mergeLock' = 0
  /\ lastVerifyFailed' = FALSE
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree,
                 preMergeTree, externalDriftUsed, diffInspected>>

\* A verification failure or a rejected store write restores the parent from the same snapshot.
RollbackPatch(w) ==
  /\ wtState[w] \in PatchStates
  /\ mergeLock = w
  /\ mainTree' = backupTree
  /\ FailedMerge(w, "ready_for_merge")
  /\ mergeLock' = 0
  /\ lastVerifyFailed' = TRUE
  /\ UNCHANGED <<mergeMode, wtBaseTree, wtTree, backupTree, preMergeTree,
                 externalDriftUsed, diffInspected>>

\* Cleanup or Orphan Janitor removes finished, discarded, or abandoned worktrees and releases held leases.
CleanupWorktree(w) ==
  /\ wtState[w] \in (TerminalStates \cup {"active"})
  /\ mergeLock # w
  /\ wtState' = [wtState EXCEPT ![w] = "cleaned"]
  /\ leases' = [leases EXCEPT ![w] = {}]
  /\ UNCHANGED <<mainTree, mergeMode, wtBaseTree, wtTree, backupTree, mergeLock,
                 preMergeTree, lastVerifyFailed, externalDriftUsed, diffInspected>>

AdvancePatch(w) == BeginRecording(w) \/ CommitPatch(w) \/ RollbackPatch(w)

GateStep ==
  \/ (\E w \in Workers, f \in Files, mode \in MergeModes : AcquireWorktreeAndLease(w, f, mode))
  \/ (\E w \in Workers, f \in Files : WorkerEdit(w, f))
  \/ (\E w \in Workers : MarkReadyForMerge(w))
  \/ (\E w \in Workers : InspectDiff(w))
  \/ (\E f \in Files : ExternalMainDrift(f))
  \/ (\E w \in Workers : BeginManualMerge(w))
  \/ (\E w \in Workers : BeginPatchApply(w))
  \/ (\E w \in Workers : ManualDiscard(w))
  \/ (\E w \in Workers : RejectOnBaseDrift(w))
  \/ (\E w \in Workers : AdvancePatch(w))
  \/ (\E w \in Workers : CleanupWorktree(w))

Terminated ==
  /\ \A w \in Workers : wtState[w] = "cleaned"
  /\ mergeLock = 0
  /\ pendingDiscard = 0
  /\ UNCHANGED vars

Next ==
  \/ (GateStep /\ UNCHANGED pendingDiscard)
  \/ (\E w \in Workers : PreviewDiscard(w) \/ ResolveDiscard(w))
  \/ Terminated

Fairness ==
  /\ \A w \in Workers : WF_gate(AdvancePatch(w))
  /\ \A w \in Workers : WF_gate(CleanupWorktree(w))
  /\ \A w \in Workers : WF_vars(ResolveDiscard(w))

Spec == Init /\ [][Next]_vars /\ Fairness

TypeInvariant ==
  /\ mainTree \in [Files -> Versions]
  /\ backupTree \in [Files -> Versions]
  /\ preMergeTree \in [Files -> Versions]
  /\ mergeLock \in Workers \cup {0}
  /\ pendingDiscard \in Workers \cup {0}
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
    wtState[w] \in PatchStates => (\A f \in Touched(w) : preMergeTree[f] = wtBaseTree[w][f])

FailedVerifyRestoresOriginalTreeHash ==
  lastVerifyFailed => (mainTree = preMergeTree)

LeasesReleasedOnTerminal ==
  \A w \in Workers :
    wtState[w] \in (TerminalStates \cup {"idle", "cleaned"}) => leases[w] = {}

ReviewRetainsPatch ==
  \A w \in Workers :
    wtState[w] \in ReviewStates =>
      (mergeMode[w] = "manual" /\ Touched(w) # {} /\ Touched(w) \subseteq leases[w])

PatchOwnsLockAndLeases ==
  \A w \in Workers :
    /\ (wtState[w] \in PatchStates <=> mergeLock = w)
    /\ wtState[w] \in MergeInFlight => (Touched(w) # {} /\ Touched(w) \subseteq leases[w])

Invariants ==
  /\ TypeInvariant
  /\ DisjointFileLeases
  /\ NoApplyOnBaseDriftState
  /\ FailedVerifyRestoresOriginalTreeHash
  /\ LeasesReleasedOnTerminal
  /\ ReviewRetainsPatch
  /\ PatchOwnsLockAndLeases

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
      (wtState[w] \in {"active", "preparing"} /\ wtState'[w] = "verifying")
        => (\A f \in Touched(w) : mainTree[f] = wtBaseTree[w][f])]_vars

RollbackRestoresMainTree ==
  [][\A w \in Workers :
      (wtState[w] \in PatchStates /\ wtState'[w] \notin (PatchStates \cup {"committed"}))
        => (mainTree' = preMergeTree /\ mergeLock' = 0 /\
            (mergeMode[w] = "manual" => wtState'[w] = "ready_for_merge"))]_vars

ManualFailurePreservesReview ==
  [][\A w \in Workers :
      /\ (mergeMode[w] = "manual" /\ RejectOnBaseDrift(w)) =>
           (wtState'[w] = "conflict" /\ mainTree' = mainTree)
      /\ (wtState[w] \in (ReviewStates \cup MergeInFlight) /\ mergeMode[w] = "manual" /\
          wtState'[w] \notin {"committed", "discarded"}) =>
           (wtState'[w] \in (ReviewStates \cup MergeInFlight) /\
            leases'[w] = leases[w] /\ wtTree'[w] = wtTree[w])]_vars

StaleDiscardHasNoEffect ==
  [][\A w \in Workers :
      (pendingDiscard = w /\ pendingDiscard' = 0 /\ wtState[w] \notin ReviewStates)
        => UNCHANGED gate]_vars

ManualDecisionOrder ==
  [][\A w \in Workers :
      /\ (mergeMode[w] = "manual" /\ wtState[w] # "committed" /\ wtState'[w] = "committed")
           => wtState[w] = "recording"
      /\ (wtState[w] # "discarded" /\ wtState'[w] = "discarded") => wtState[w] \in ReviewStates
      /\ wtState[w] \in TerminalStates => wtState'[w] \in {wtState[w], "cleaned"}
      /\ wtState[w] = "cleaned" => wtState'[w] = "cleaned"]_vars

\* A reviewer can keep a patch open or retry verification indefinitely.
OrphanCleanupLiveness ==
  \A w \in Workers :
    /\ (wtState[w] = "active") ~> (wtState[w] \in (ReviewStates \cup {"cleaned"}))
    /\ (wtState[w] \in TerminalStates) ~> (wtState[w] = "cleaned")

MergeLockEventuallyReleased ==
  (mergeLock # 0) ~> (mergeLock = 0)

DiscardEventuallyResolved ==
  (pendingDiscard # 0) ~> (pendingDiscard = 0)
====
