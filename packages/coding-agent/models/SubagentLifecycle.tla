---- MODULE SubagentLifecycle ----
\* Maps to: packages/coding-agent/src/tools/delegate-task-tool.ts (createDelegateTaskTool, SubagentWorkerStore)
\*          packages/coding-agent/src/contracts/subagent.ts (MAX_DELEGATION_DEPTH, attenuatePermissionMode, intersectAllowedTools)
\*          packages/coding-agent/src/tools/registry.ts (createAttenuatedChild, disableAutoClassifier)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxDepth, MaxWorkers, MaxInvocations

Workers == 1..MaxWorkers
WorkerStates == {"unused", "running", "cached", "evicted", "aborted"}
\* Permission levels: 0 = 'default', 1 = 'acceptEdits'
PermLevels == {0, 1}
\* Representative toolset (subset lattice for monotonic toolset attenuation)
Tools == {"Read", "Write"}

Min(a, b) == IF a <= b THEN a ELSE b

VARIABLES parentPerm, parentTools, parentAutoClassify, state, depth, perm, tools, autoClassify,
          activeRuns, invocationsLeft, parentAborted, sessionDone
vars == <<parentPerm, parentTools, parentAutoClassify, state, depth, perm, tools, autoClassify,
          activeRuns, invocationsLeft, parentAborted, sessionDone>>

RunningWorkers == {w \in Workers : state[w] = "running"}

Init ==
  /\ parentPerm \in PermLevels
  /\ parentTools \in { {"Read"}, {"Read", "Write"} }
  /\ parentAutoClassify \in BOOLEAN
  /\ state = [w \in Workers |-> "unused"]
  /\ depth = [w \in Workers |-> 0]
  /\ perm = [w \in Workers |-> 0]
  /\ tools = [w \in Workers |-> {}]
  /\ autoClassify = [w \in Workers |-> FALSE]
  /\ activeRuns = [w \in Workers |-> 0]
  /\ invocationsLeft = MaxInvocations
  /\ parentAborted = FALSE
  /\ sessionDone = FALSE

\* Coordinator at depth 0 spawns a child at depth 1 with monotonic permission/tool/auto-classifier attenuation.
SpawnFromRoot(w, reqPerm, reqTools, reqAuto) ==
  /\ ~sessionDone
  /\ ~parentAborted
  /\ invocationsLeft > 0
  /\ 1 <= MaxDepth
  /\ state[w] \in {"unused", "evicted"}
  /\ activeRuns[w] = 0
  /\ reqPerm \in PermLevels
  /\ reqTools \in { {"Read"}, {"Read", "Write"} }
  /\ reqAuto \in BOOLEAN
  /\ invocationsLeft' = invocationsLeft - 1
  /\ state' = [state EXCEPT ![w] = "running"]
  /\ depth' = [depth EXCEPT ![w] = 1]
  /\ perm' = [perm EXCEPT ![w] = Min(parentPerm, reqPerm)]
  /\ tools' = [tools EXCEPT ![w] = parentTools \cap reqTools]
  /\ autoClassify' = [autoClassify EXCEPT ![w] = (parentAutoClassify /\ reqAuto)]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 1]
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, parentAborted, sessionDone>>

\* A running worker at depth < MaxDepth delegates to a nested child with further monotonic attenuation.
SpawnNested(p, c, reqPerm, reqTools, reqAuto) ==
  /\ ~sessionDone
  /\ ~parentAborted
  /\ invocationsLeft > 0
  /\ p # c
  /\ state[p] = "running"
  /\ depth[p] < MaxDepth
  /\ state[c] \in {"unused", "evicted"}
  /\ activeRuns[c] = 0
  /\ reqPerm \in PermLevels
  /\ reqTools \in { {"Read"}, {"Read", "Write"} }
  /\ reqAuto \in BOOLEAN
  /\ invocationsLeft' = invocationsLeft - 1
  /\ state' = [state EXCEPT ![c] = "running"]
  /\ depth' = [depth EXCEPT ![c] = depth[p] + 1]
  /\ perm' = [perm EXCEPT ![c] = Min(perm[p], reqPerm)]
  /\ tools' = [tools EXCEPT ![c] = tools[p] \cap reqTools]
  /\ autoClassify' = [autoClassify EXCEPT ![c] = (autoClassify[p] /\ reqAuto)]
  /\ activeRuns' = [activeRuns EXCEPT ![c] = 1]
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, parentAborted, sessionDone>>

\* Resume a cached worker strictly when it is not currently in flight (mutual exclusion).
ResumeWorker(w) ==
  /\ ~sessionDone
  /\ ~parentAborted
  /\ invocationsLeft > 0
  /\ state[w] = "cached"
  /\ activeRuns[w] = 0
  /\ invocationsLeft' = invocationsLeft - 1
  /\ state' = [state EXCEPT ![w] = "running"]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 1]
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, depth, perm, tools, autoClassify, parentAborted, sessionDone>>

\* Worker finishes normally and is retained in the bounded resumable worker LRU.
CompleteWorker(w) ==
  /\ ~parentAborted
  /\ state[w] = "running"
  /\ state' = [state EXCEPT ![w] = "cached"]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 0]
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, depth, perm, tools, autoClassify, invocationsLeft, parentAborted, sessionDone>>

\* Bounded LRU eviction removes only idle cached workers, never an in-flight worker.
EvictCached(w) ==
  /\ ~sessionDone
  /\ state[w] = "cached"
  /\ activeRuns[w] = 0
  /\ state' = [state EXCEPT ![w] = "evicted"]
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, depth, perm, tools, autoClassify, activeRuns, invocationsLeft, parentAborted, sessionDone>>

\* Parent turn aborts: stops new spawns immediately; running workers must drain before finish.
ParentAbort ==
  /\ ~sessionDone
  /\ ~parentAborted
  /\ parentAborted' = TRUE
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, state, depth, perm, tools, autoClassify, activeRuns, invocationsLeft, sessionDone>>

\* Aborted running worker drains cleanly and releases its in-flight lock.
DrainOnAbort(w) ==
  /\ parentAborted
  /\ state[w] = "running"
  /\ state' = [state EXCEPT ![w] = "aborted"]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 0]
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, depth, perm, tools, autoClassify, invocationsLeft, parentAborted, sessionDone>>

\* Session terminates once all running workers have settled or drained.
FinishSession ==
  /\ ~sessionDone
  /\ RunningWorkers = {}
  /\ (parentAborted \/ invocationsLeft = 0)
  /\ sessionDone' = TRUE
  /\ UNCHANGED <<parentPerm, parentTools, parentAutoClassify, state, depth, perm, tools, autoClassify, activeRuns, invocationsLeft, parentAborted>>

NextNoStutter ==
  \/ (\E w \in Workers, rp \in PermLevels, rt \in { {"Read"}, {"Read", "Write"} }, ra \in BOOLEAN : SpawnFromRoot(w, rp, rt, ra))
  \/ (\E p \in Workers, c \in Workers, rp \in PermLevels, rt \in { {"Read"}, {"Read", "Write"} }, ra \in BOOLEAN : SpawnNested(p, c, rp, rt, ra))
  \/ (\E w \in Workers : ResumeWorker(w))
  \/ (\E w \in Workers : CompleteWorker(w))
  \/ (\E w \in Workers : EvictCached(w))
  \/ ParentAbort
  \/ (\E w \in Workers : DrainOnAbort(w))
  \/ FinishSession

Terminated ==
  /\ sessionDone
  /\ RunningWorkers = {}
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Fairness ==
  /\ \A w \in Workers : WF_vars(CompleteWorker(w))
  /\ \A w \in Workers : WF_vars(DrainOnAbort(w))
  /\ WF_vars(FinishSession)
  /\ WF_vars(NextNoStutter)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeInvariant ==
  /\ parentPerm \in PermLevels
  /\ parentTools \subseteq Tools
  /\ parentAutoClassify \in BOOLEAN
  /\ invocationsLeft \in 0..MaxInvocations
  /\ parentAborted \in BOOLEAN
  /\ sessionDone \in BOOLEAN
  /\ \A w \in Workers :
       /\ state[w] \in WorkerStates
       /\ depth[w] \in 0..MaxDepth
       /\ perm[w] \in PermLevels
       /\ tools[w] \subseteq Tools
       /\ autoClassify[w] \in BOOLEAN
       /\ activeRuns[w] \in {0, 1}

DelegationDepthBounded ==
  \A w \in Workers :
    /\ depth[w] <= MaxDepth
    /\ (state[w] # "unused" => depth[w] >= 1)

MonotonicPermissionNarrowing ==
  \A w \in Workers :
    state[w] # "unused" =>
      (perm[w] <= parentPerm /\ tools[w] \subseteq parentTools /\ (autoClassify[w] => parentAutoClassify))

ResumeMutualExclusion ==
  \A w \in Workers :
    /\ activeRuns[w] <= 1
    /\ (activeRuns[w] = 1 <=> state[w] = "running")

TerminalInvariant ==
  sessionDone => RunningWorkers = {}

Invariants ==
  /\ TypeInvariant
  /\ DelegationDepthBounded
  /\ MonotonicPermissionNarrowing
  /\ ResumeMutualExclusion
  /\ TerminalInvariant

NoSpawnAfterAbort ==
  [][parentAborted => invocationsLeft' = invocationsLeft]_vars

AbortDrainsAllWorkers ==
  parentAborted ~> (RunningWorkers = {})

WorkersEventuallySettle ==
  \A w \in Workers : (state[w] = "running") ~> (state[w] # "running")

SessionEventuallyFinishes ==
  <>(sessionDone)
====
