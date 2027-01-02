---- MODULE SubagentLifecycle ----
\* Maps to: packages/coding-agent/src/agents/orchestration/coordinator.ts (SubagentCoordinator)
\*          packages/coding-agent/src/agents/orchestration/execution/runner.ts (runUnifiedSubagent)
\*          packages/coding-agent/src/agents/orchestration/policies/budget-guard.ts (SubagentBudgetGuard)
\*          packages/protocol/src/subagents/records.ts (MAX_DELEGATION_DEPTH)
\*          packages/protocol/src/permissions/permissions.ts (attenuateApprovalMode)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxDepth, MaxWorkers, MaxActive, MaxInvocations

Workers == 1..MaxWorkers
WorkerStates ==
  {"unused", "running_fg", "running_bg", "waiting_parent", "wrapping_up", "partial_budget", "completed", "failed", "aborted"}
ActiveStates == {"running_fg", "running_bg", "waiting_parent", "wrapping_up"}
SettledStates == {"partial_budget", "completed", "failed", "aborted"}
\* One permission axis for nesting. SubagentResumePermissions checks both axes during review.
PermLevels == {0, 1}

Min(a, b) == IF a <= b THEN a ELSE b

VARIABLES parentPerm, state, depth, perm, inheritedLimit, toolsEnabled, promoted,
          activeRuns, invocationsLeft, shutdownRequested, sessionDone
vars == <<parentPerm, state, depth, perm, inheritedLimit, toolsEnabled, promoted,
          activeRuns, invocationsLeft, shutdownRequested, sessionDone>>

ActiveWorkers == {w \in Workers : state[w] \in ActiveStates}

\* Canonical slot selection eliminates symmetric worker-ID permutations without losing any behavior.
FirstUnused(w) ==
  /\ state[w] = "unused"
  /\ \A u \in Workers : u < w => state[u] # "unused"

Init ==
  /\ parentPerm \in PermLevels
  /\ state = [w \in Workers |-> "unused"]
  /\ depth = [w \in Workers |-> 0]
  /\ perm = [w \in Workers |-> 0]
  /\ inheritedLimit = [w \in Workers |-> parentPerm]
  /\ toolsEnabled = [w \in Workers |-> FALSE]
  /\ promoted = [w \in Workers |-> FALSE]
  /\ activeRuns = [w \in Workers |-> 0]
  /\ invocationsLeft = MaxInvocations
  /\ shutdownRequested = FALSE
  /\ sessionDone = FALSE

\* Coordinator at depth 0 spawns a foreground or background worker at depth 1 under global active cap.
SpawnFromRoot(w, isBg, reqPerm) ==
  /\ ~sessionDone
  /\ ~shutdownRequested
  /\ invocationsLeft > 0
  /\ 1 <= MaxDepth
  /\ Cardinality(ActiveWorkers) < MaxActive
  /\ FirstUnused(w)
  /\ activeRuns[w] = 0
  /\ isBg \in BOOLEAN
  /\ reqPerm \in PermLevels
  /\ invocationsLeft' = invocationsLeft - 1
  /\ state' = [state EXCEPT ![w] = IF isBg THEN "running_bg" ELSE "running_fg"]
  /\ depth' = [depth EXCEPT ![w] = 1]
  /\ perm' = [perm EXCEPT ![w] = Min(parentPerm, reqPerm)]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![w] = TRUE]
  /\ promoted' = [promoted EXCEPT ![w] = FALSE]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 1]
  /\ UNCHANGED <<parentPerm, inheritedLimit, shutdownRequested, sessionDone>>

\* Running worker at depth < MaxDepth delegates to a nested child under the same global active cap.
SpawnNested(p, c, isBg, reqPerm) ==
  /\ ~sessionDone
  /\ ~shutdownRequested
  /\ invocationsLeft > 0
  /\ p # c
  /\ state[p] \in {"running_fg", "running_bg"}
  /\ depth[p] < MaxDepth
  /\ Cardinality(ActiveWorkers) < MaxActive
  /\ FirstUnused(c)
  /\ activeRuns[c] = 0
  /\ isBg \in BOOLEAN
  /\ reqPerm \in PermLevels
  /\ invocationsLeft' = invocationsLeft - 1
  /\ state' = [state EXCEPT ![c] = IF isBg THEN "running_bg" ELSE "running_fg"]
  /\ depth' = [depth EXCEPT ![c] = depth[p] + 1]
  /\ perm' = [perm EXCEPT ![c] = Min(perm[p], reqPerm)]
  /\ inheritedLimit' = [inheritedLimit EXCEPT ![c] = perm[p]]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![c] = TRUE]
  /\ promoted' = [promoted EXCEPT ![c] = FALSE]
  /\ activeRuns' = [activeRuns EXCEPT ![c] = 1]
  /\ UNCHANGED <<parentPerm, shutdownRequested, sessionDone>>

\* Foreground-to-background promotion resolves parent await while keeping worker active in background.
PromoteToBackground(w) ==
  /\ ~sessionDone
  /\ ~shutdownRequested
  /\ state[w] = "running_fg"
  /\ state' = [state EXCEPT ![w] = "running_bg"]
  /\ promoted' = [promoted EXCEPT ![w] = TRUE]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, perm, toolsEnabled, activeRuns,
                 invocationsLeft, shutdownRequested, sessionDone>>

\* Questions keep the worker's slot and assignment. A foreground batch promotes before yielding.
ExchangeWithParent(w) ==
  /\ ~sessionDone
  /\ ~shutdownRequested
  /\ depth[w] = 1
  /\ state[w] \in {"running_bg", "waiting_parent"}
  /\ state' = [state EXCEPT ![w] = IF @ = "running_bg" THEN "waiting_parent" ELSE "running_bg"]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, perm, toolsEnabled, promoted, activeRuns,
                 invocationsLeft, shutdownRequested, sessionDone>>

\* Layer-3 soft wrap-up (100% budget or StopAgent({ mode: 'wrap_up' })): disables tools for 1 final synthesis turn.
EnterWrapUp(w) ==
  /\ ~sessionDone
  /\ ~shutdownRequested
  /\ state[w] \in {"running_fg", "running_bg", "waiting_parent"}
  /\ state' = [state EXCEPT ![w] = "wrapping_up"]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, perm, promoted, activeRuns,
                 invocationsLeft, shutdownRequested, sessionDone>>

\* Final tool-free synthesis turn settles cleanly as partial_budget with full history persisted.
SettleWrapUp(w) ==
  /\ ~shutdownRequested
  /\ state[w] = "wrapping_up"
  /\ state' = [state EXCEPT ![w] = "partial_budget"]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 0]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, perm, promoted, invocationsLeft, shutdownRequested, sessionDone>>

\* Worker finishes normally within budget.
CompleteWorker(w) ==
  /\ ~shutdownRequested
  /\ state[w] \in {"running_fg", "running_bg"}
  /\ state' = [state EXCEPT ![w] = "completed"]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 0]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, perm, promoted, invocationsLeft, shutdownRequested, sessionDone>>

\* Worker fails cleanly (persisting full history for potential SendAgent resume).
FailWorker(w) ==
  /\ ~shutdownRequested
  /\ state[w] \in ActiveStates
  /\ state' = [state EXCEPT ![w] = "failed"]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 0]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, perm, promoted, invocationsLeft, shutdownRequested, sessionDone>>

\* SendAgent resumes any settled worker strictly when not in flight and under global active cap.
ResumeWorker(w, isBg, limit) ==
  /\ ~sessionDone
  /\ ~shutdownRequested
  /\ invocationsLeft > 0
  /\ state[w] \in SettledStates
  /\ activeRuns[w] = 0
  /\ Cardinality(ActiveWorkers) < MaxActive
  /\ isBg \in BOOLEAN
  /\ limit \in PermLevels
  /\ perm' = [perm EXCEPT ![w] = Min(@, limit)]
  /\ invocationsLeft' = invocationsLeft - 1
  /\ state' = [state EXCEPT ![w] = IF isBg THEN "running_bg" ELSE "running_fg"]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![w] = TRUE]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 1]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, promoted, shutdownRequested, sessionDone>>

\* Host shutdown / drain(): stops new spawns immediately; all fg & bg active workers must drain.
RequestShutdown ==
  /\ ~sessionDone
  /\ ~shutdownRequested
  /\ shutdownRequested' = TRUE
  /\ UNCHANGED <<parentPerm, inheritedLimit, state, depth, perm, toolsEnabled, promoted,
                 activeRuns, invocationsLeft, sessionDone>>

\* Aborted running foreground, background, or wrapping-up worker drains cleanly and releases its slot.
DrainOnShutdown(w) ==
  /\ shutdownRequested
  /\ state[w] \in ActiveStates
  /\ state' = [state EXCEPT ![w] = "aborted"]
  /\ activeRuns' = [activeRuns EXCEPT ![w] = 0]
  /\ toolsEnabled' = [toolsEnabled EXCEPT ![w] = FALSE]
  /\ UNCHANGED <<parentPerm, inheritedLimit, depth, perm, promoted, invocationsLeft, shutdownRequested, sessionDone>>

\* Session terminates once all foreground and background active workers have settled or drained.
FinishSession ==
  /\ ~sessionDone
  /\ ActiveWorkers = {}
  /\ (shutdownRequested \/ invocationsLeft = 0)
  /\ sessionDone' = TRUE
  /\ UNCHANGED <<parentPerm, inheritedLimit, state, depth, perm, toolsEnabled, promoted,
                 activeRuns, invocationsLeft, shutdownRequested>>

NextNoStutter ==
  \/ (\E w \in Workers, bg \in BOOLEAN, rp \in PermLevels : SpawnFromRoot(w, bg, rp))
  \/ (\E p \in Workers, c \in Workers, bg \in BOOLEAN, rp \in PermLevels : SpawnNested(p, c, bg, rp))
  \/ (\E w \in Workers : PromoteToBackground(w))
  \/ (\E w \in Workers : ExchangeWithParent(w))
  \/ (\E w \in Workers : EnterWrapUp(w))
  \/ (\E w \in Workers : SettleWrapUp(w))
  \/ (\E w \in Workers : CompleteWorker(w))
  \/ (\E w \in Workers : FailWorker(w))
  \/ (\E w \in Workers, bg \in BOOLEAN, limit \in PermLevels : ResumeWorker(w, bg, limit))
  \/ RequestShutdown
  \/ (\E w \in Workers : DrainOnShutdown(w))
  \/ FinishSession


Terminated ==
  /\ sessionDone
  /\ ActiveWorkers = {}
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Fairness ==
  /\ \A w \in Workers : WF_vars(CompleteWorker(w) \/ FailWorker(w) \/ SettleWrapUp(w))
  /\ \A w \in Workers : WF_vars(DrainOnShutdown(w))
  /\ WF_vars(FinishSession)
  /\ WF_vars(NextNoStutter)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeInvariant ==
  /\ parentPerm \in PermLevels
  /\ inheritedLimit \in [Workers -> PermLevels]
  /\ invocationsLeft \in 0..MaxInvocations
  /\ shutdownRequested \in BOOLEAN
  /\ sessionDone \in BOOLEAN
  /\ \A w \in Workers :
       /\ state[w] \in WorkerStates
       /\ depth[w] \in 0..MaxDepth
       /\ perm[w] \in PermLevels
       /\ toolsEnabled[w] \in BOOLEAN
       /\ promoted[w] \in BOOLEAN
       /\ activeRuns[w] \in {0, 1}

GlobalActiveWorkerCap ==
  Cardinality(ActiveWorkers) <= MaxActive

DepthBounded ==
  \A w \in Workers :
    /\ depth[w] <= MaxDepth
    /\ (state[w] # "unused" => depth[w] >= 1)

WrapUpDisablesTools ==
  \A w \in Workers :
    state[w] = "wrapping_up" => ~toolsEnabled[w]

MonotonicPermissionNarrowing ==
  \A w \in Workers :
    state[w] # "unused" => (perm[w] <= inheritedLimit[w] /\ inheritedLimit[w] <= parentPerm)

\* A resumed worker must also respect its own earlier, possibly narrower, grant.
NoPermissionIncrease ==
  [][\A w \in Workers : state[w] # "unused" => perm'[w] <= perm[w]]_vars

ResumeMutualExclusion ==
  \A w \in Workers :
    /\ activeRuns[w] <= 1
    /\ (activeRuns[w] = 1 <=> state[w] \in ActiveStates)

TerminalInvariant ==
  sessionDone => ActiveWorkers = {}

Invariants ==
  /\ TypeInvariant
  /\ GlobalActiveWorkerCap
  /\ DepthBounded
  /\ WrapUpDisablesTools
  /\ MonotonicPermissionNarrowing
  /\ ResumeMutualExclusion
  /\ TerminalInvariant

ForegroundPromotionKeepsWorkerRunning ==
  [][\A w \in Workers :
      (state[w] = "running_fg" /\ state'[w] = "running_bg")
        => (activeRuns'[w] = 1 /\ promoted'[w])]_vars

NoSpawnAfterShutdown ==
  [][shutdownRequested => invocationsLeft' = invocationsLeft]_vars

ReplyKeepsAssignment ==
  [][\A w \in Workers :
      (state[w] = "waiting_parent" /\ state'[w] = "running_bg")
        => (activeRuns'[w] = 1 /\ invocationsLeft' = invocationsLeft
            /\ perm'[w] = perm[w] /\ depth'[w] = depth[w])]_vars

ShutdownDrainsFgAndBg ==
  shutdownRequested ~> (ActiveWorkers = {})

WorkersEventuallySettle ==
  \A w \in Workers : (state[w] \in ActiveStates) ~> (state[w] \notin ActiveStates)

SessionEventuallyFinishes ==
  <>(sessionDone)
====
