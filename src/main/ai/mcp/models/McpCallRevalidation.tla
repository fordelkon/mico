---- MODULE McpCallRevalidation ----
\* Maps to: src/main/ai/mcp/servers.ts (McpServers.#withPooledConnection, #evictPooled,
\*          discover, save, remove, snapshot, close),
\*          packages/coding-agent/src/tools/mcp-tools.ts (createMcpTools),
\*          packages/coding-agent/src/tools/registry.ts (ToolRegistry.executeCall)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxCallers, MaxRevisions, MaxEpochs, MaxEvictions

Callers == 1..MaxCallers
Epochs == 1..MaxEpochs
Targets == {1, 2}
CallerPhases == {"init", "approved", "queued", "preparing", "dispatching", "done"}

VARIABLES shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
          liveCatalog, testedTarget, testedCatalog,
          poolEpoch, poolOpen, poolWarm, poolRev, poolTail, evictions,
          cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
          cWasWarm, cDispatched, cRetried, cSideEffects

vars == <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
          liveCatalog, testedTarget, testedCatalog,
          poolEpoch, poolOpen, poolWarm, poolRev, poolTail, evictions,
          cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
          cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Models activeEntry.queue = previous.then(() => selfDone): cancelling a queued caller
   releases selfDone, while downstream waiters still wait on its predecessors in the epoch. *)
RECURSIVE ChainSettled(_, _, _)
ChainSettled(p, e, seen) ==
  IF p = 0 THEN TRUE
  ELSE IF p \in seen THEN TRUE
  ELSE IF cEpoch[p] # e THEN TRUE
  ELSE cSelfReleased[p] /\ ChainSettled(cPrev[p], e, seen \cup {p})

IsEpochOpen(e) == poolOpen /\ e = poolEpoch

(* When a caller becomes done, its chained promise previous.then(() => selfDone) is
   resolved iff its predecessor chain already settled; otherwise (CancelQueued while a
   predecessor is still active) it must retain its (cEpoch, cPrev) link for future waiters. *)
ClearDoneCaller(c) ==
  /\ cSnapRev' = [cSnapRev EXCEPT ![c] = 0]
  /\ cSnapCat' = [cSnapCat EXCEPT ![c] = 0]
  /\ cWasWarm' = [cWasWarm EXCEPT ![c] = FALSE]
  /\ cApproved' = [cApproved EXCEPT ![c] = FALSE]
  /\ cRetried' = [cRetried EXCEPT ![c] = FALSE]
  /\ IF cEpoch[c] > 0 /\ ~ChainSettled(cPrev[c], cEpoch[c], {})
     THEN
       /\ cEpoch' = cEpoch
       /\ cPrev' = cPrev
       /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = TRUE]
     ELSE
       /\ cEpoch' = [cEpoch EXCEPT ![c] = 0]
       /\ cPrev' = [cPrev EXCEPT ![c] = 0]
       /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = FALSE]

Init ==
  /\ shutdown = FALSE
  /\ serverPresent = TRUE
  /\ currentRevision = 1
  /\ serverTarget = 1
  /\ savedCatalog = 1
  /\ liveCatalog = 1
  /\ testedTarget = 0
  /\ testedCatalog = 0
  /\ poolEpoch = 0
  /\ poolOpen = FALSE
  /\ poolWarm = FALSE
  /\ poolRev = 0
  /\ poolTail = 0
  /\ evictions = 0
  /\ cPhase = [c \in Callers |-> "init"]
  /\ cSnapRev = [c \in Callers |-> 0]
  /\ cSnapCat = [c \in Callers |-> 0]
  /\ cApproved = [c \in Callers |-> FALSE]
  /\ cEpoch = [c \in Callers |-> 0]
  /\ cPrev = [c \in Callers |-> 0]
  /\ cSelfReleased = [c \in Callers |-> FALSE]
  /\ cWasWarm = [c \in Callers |-> FALSE]
  /\ cDispatched = [c \in Callers |-> FALSE]
  /\ cRetried = [c \in Callers |-> FALSE]
  /\ cSideEffects = [c \in Callers |-> 0]

(* Explicit discovery tests a new target t and caches its matching catalog. *)
Discover(t) ==
  /\ ~shutdown
  /\ currentRevision < MaxRevisions
  /\ t \in Targets
  /\ t # serverTarget
  /\ testedTarget = 0
  /\ testedTarget' = t
  /\ testedCatalog' = t
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, poolEpoch, poolOpen, poolWarm, poolRev, poolTail, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* save() requires either a matching discovery for target t or an existing saved entry for t,
   advances revision, and evicts the pooled connection. *)
SaveServer(t) ==
  /\ ~shutdown
  /\ t \in Targets
  /\ currentRevision < MaxRevisions
  /\ (testedTarget = t \/ (serverPresent /\ serverTarget = t))
  /\ LET nextCatalog == IF testedTarget = t THEN testedCatalog ELSE savedCatalog
     IN
       /\ serverPresent' = TRUE
       /\ serverTarget' = t
       /\ savedCatalog' = nextCatalog
       /\ liveCatalog' = nextCatalog
       /\ currentRevision' = currentRevision + 1
       /\ testedTarget' = 0
       /\ testedCatalog' = 0
       /\ poolOpen' = FALSE
       /\ poolWarm' = FALSE
       /\ poolRev' = 0
       /\ poolTail' = 0
  /\ UNCHANGED <<shutdown, poolEpoch, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

RemoveServer ==
  /\ ~shutdown
  /\ serverPresent
  /\ serverPresent' = FALSE
  /\ testedTarget' = 0
  /\ testedCatalog' = 0
  /\ poolOpen' = FALSE
  /\ poolWarm' = FALSE
  /\ poolRev' = 0
  /\ poolTail' = 0
  /\ UNCHANGED <<shutdown, currentRevision, serverTarget, savedCatalog, liveCatalog,
                 poolEpoch, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Remote MCP server mutates its exposed schema/catalog before prepare completes. *)
RemoteCatalogDrift ==
  /\ ~shutdown
  /\ \E c \in Callers : cPhase[c] = "preparing"
  /\ liveCatalog = savedCatalog
  /\ liveCatalog' = IF liveCatalog = 1 THEN 2 ELSE 1
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm, poolRev,
                 poolTail, evictions, cPhase, cSnapRev, cSnapCat, cApproved, cEpoch,
                 cPrev, cSelfReleased, cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Idle sweep or server-initiated transport close evicts the active pooled entry. *)
EvictIdle ==
  /\ ~shutdown
  /\ poolOpen
  /\ evictions < MaxEvictions
  /\ evictions' = evictions + 1
  /\ poolOpen' = FALSE
  /\ poolWarm' = FALSE
  /\ poolRev' = 0
  /\ poolTail' = 0
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Caller snapshots enabled MCP tool metadata and obtains user approval.
   Callers enter sequentially to break identical-caller permutation symmetry. *)
ApproveCall(c) ==
  /\ ~shutdown
  /\ serverPresent
  /\ cPhase[c] = "init"
  /\ IF c = 1 THEN TRUE ELSE cPhase[c - 1] # "init"
  /\ cPhase' = [cPhase EXCEPT ![c] = "approved"]
  /\ cSnapRev' = [cSnapRev EXCEPT ![c] = currentRevision]
  /\ cSnapCat' = [cSnapCat EXCEPT ![c] = savedCatalog]
  /\ cApproved' = [cApproved EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolRev, poolTail, evictions, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Caller enters #withPooledConnection: rechecks assertCurrent(), reuses or creates pool slot,
   and chains onto entry.queue. Breaks symmetry among identical fresh approved callers. *)
EnqueueOnPool(c) ==
  /\ cPhase[c] = "approved"
  /\ IF c > 1 /\ ~cRetried[c] /\ cPhase[c - 1] = "approved" /\ ~cRetried[c - 1]
        /\ cSnapRev[c] = cSnapRev[c - 1] /\ cSnapCat[c] = cSnapCat[c - 1]
     THEN FALSE
     ELSE TRUE
  /\ IF shutdown \/ ~serverPresent \/ currentRevision # cSnapRev[c]
     THEN
       /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
       /\ ClearDoneCaller(c)
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolRev, poolTail, evictions, cDispatched, cSideEffects>>
     ELSE IF poolOpen /\ poolRev = cSnapRev[c]
     THEN
       /\ cPhase' = [cPhase EXCEPT ![c] = "queued"]
       /\ cEpoch' = [cEpoch EXCEPT ![c] = poolEpoch]
       /\ cPrev' = [cPrev EXCEPT ![c] = poolTail]
       /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = FALSE]
       /\ poolTail' = c
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolRev, evictions, cSnapRev, cSnapCat, cApproved, cWasWarm,
                      cDispatched, cRetried, cSideEffects>>
     ELSE IF poolEpoch < MaxEpochs
     THEN
       LET nextEpoch == poolEpoch + 1
       IN
         /\ poolEpoch' = nextEpoch
         /\ poolOpen' = TRUE
         /\ poolWarm' = FALSE
         /\ poolRev' = cSnapRev[c]
         /\ poolTail' = c
         /\ cPhase' = [cPhase EXCEPT ![c] = "queued"]
         /\ cEpoch' = [cEpoch EXCEPT ![c] = nextEpoch]
         /\ cPrev' = [cPrev EXCEPT ![c] = 0]
         /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = FALSE]
         /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                        liveCatalog, testedTarget, testedCatalog, evictions, cSnapRev, cSnapCat,
                        cApproved, cWasWarm, cDispatched, cRetried, cSideEffects>>
     ELSE
       /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
       /\ ClearDoneCaller(c)
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolRev, poolTail, evictions, cDispatched, cSideEffects>>

(* Cancelling a queued waiter resolves selfDone without unblocking waiters behind an active head. *)
CancelQueued(c) ==
  /\ cPhase[c] = "queued"
  /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
  /\ ClearDoneCaller(c)
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolRev, poolTail, evictions, cDispatched, cSideEffects>>

(* Queued caller wakes once its entire predecessor chain in the epoch has settled. *)
AcquireAndPrepare(c) ==
  /\ cPhase[c] = "queued"
  /\ ChainSettled(cPrev[c], cEpoch[c], {})
  /\ IF shutdown \/ ~serverPresent \/ currentRevision # cSnapRev[c]
     THEN
       /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
       /\ ClearDoneCaller(c)
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolRev, poolTail, evictions, cDispatched, cSideEffects>>
     ELSE IF ~IsEpochOpen(cEpoch[c])
     THEN
       (* Evicted while queued: release this epoch slot and re-loop to attach to current slot. *)
       /\ cPhase' = [cPhase EXCEPT ![c] = "approved"]
       /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = TRUE]
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolRev, poolTail, evictions, cSnapRev, cSnapCat, cApproved,
                      cEpoch, cPrev, cWasWarm, cDispatched, cRetried, cSideEffects>>
     ELSE
       /\ cPhase' = [cPhase EXCEPT ![c] = "preparing"]
       /\ cWasWarm' = [cWasWarm EXCEPT ![c] = poolWarm]
       /\ cDispatched' = [cDispatched EXCEPT ![c] = FALSE]
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolRev, poolTail, evictions, cSnapRev, cSnapCat, cApproved,
                      cEpoch, cPrev, cSelfReleased, cRetried, cSideEffects>>

(* Prepare reads live catalog, checks schema + revision, and dispatches tools/call only if current. *)
PrepareComplete(c) ==
  /\ cPhase[c] = "preparing"
  /\ LET valid ==
           /\ ~shutdown
           /\ serverPresent
           /\ currentRevision = cSnapRev[c]
           /\ liveCatalog = cSnapCat[c]
           /\ IsEpochOpen(cEpoch[c])
           /\ cApproved[c]
     IN IF valid
        THEN
          /\ poolWarm' = TRUE
          /\ cPhase' = [cPhase EXCEPT ![c] = "dispatching"]
          /\ cDispatched' = [cDispatched EXCEPT ![c] = TRUE]
          /\ cSideEffects' = [cSideEffects EXCEPT ![c] = @ + 1]
          /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                         liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen,
                         poolRev, poolTail, evictions, cSnapRev, cSnapCat, cApproved,
                         cEpoch, cPrev, cSelfReleased, cWasWarm, cRetried>>
        ELSE
          (* Drift, revocation, or shutdown during prepare: evict pool, fail without dispatch. *)
          /\ poolOpen' = IF IsEpochOpen(cEpoch[c]) THEN FALSE ELSE poolOpen
          /\ poolWarm' = IF IsEpochOpen(cEpoch[c]) THEN FALSE ELSE poolWarm
          /\ poolRev' = IF IsEpochOpen(cEpoch[c]) THEN 0 ELSE poolRev
          /\ poolTail' = IF IsEpochOpen(cEpoch[c]) THEN 0 ELSE poolTail
          /\ liveCatalog' = savedCatalog
          /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
          /\ ClearDoneCaller(c)
          /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                         testedTarget, testedCatalog, poolEpoch, evictions,
                         cDispatched, cSideEffects>>

(* Pre-call transport failure: evicts pool; reconnects at most once ONLY when wasWarm /\ ~dispatched. *)
PrepareTransportError(c) ==
  /\ cPhase[c] = "preparing"
  /\ LET canReconnect ==
           /\ cWasWarm[c]
           /\ ~cRetried[c]
           /\ ~cDispatched[c]
           /\ ~shutdown
           /\ serverPresent
           /\ currentRevision = cSnapRev[c]
     IN
       /\ poolOpen' = IF IsEpochOpen(cEpoch[c]) THEN FALSE ELSE poolOpen
       /\ poolWarm' = IF IsEpochOpen(cEpoch[c]) THEN FALSE ELSE poolWarm
       /\ poolRev' = IF IsEpochOpen(cEpoch[c]) THEN 0 ELSE poolRev
       /\ poolTail' = IF IsEpochOpen(cEpoch[c]) THEN 0 ELSE poolTail
       /\ liveCatalog' = savedCatalog
       /\ IF canReconnect
          THEN
            /\ cRetried' = [cRetried EXCEPT ![c] = TRUE]
            /\ cPhase' = [cPhase EXCEPT ![c] = "approved"]
            /\ cWasWarm' = [cWasWarm EXCEPT ![c] = FALSE]
            /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = TRUE]
            /\ UNCHANGED <<cSnapRev, cSnapCat, cApproved, cEpoch, cPrev>>
          ELSE
            /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
            /\ ClearDoneCaller(c)
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      testedTarget, testedCatalog, poolEpoch, evictions,
                      cDispatched, cSideEffects>>

(* Dispatch finishes normally or with tool application error (preserves warm pooled transport). *)
DispatchFinish(c) ==
  /\ cPhase[c] = "dispatching"
  /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
  /\ ClearDoneCaller(c)
  /\ poolTail' = IF IsEpochOpen(cEpoch[c]) /\ poolTail = c THEN 0 ELSE poolTail
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolRev, evictions, cDispatched, cSideEffects>>

(* Post-dispatch transport failure evicts pool and NEVER retries because dispatched = TRUE. *)
DispatchTransportError(c) ==
  /\ cPhase[c] = "dispatching"
  /\ poolOpen' = IF IsEpochOpen(cEpoch[c]) THEN FALSE ELSE poolOpen
  /\ poolWarm' = IF IsEpochOpen(cEpoch[c]) THEN FALSE ELSE poolWarm
  /\ poolRev' = IF IsEpochOpen(cEpoch[c]) THEN 0 ELSE poolRev
  /\ poolTail' = IF IsEpochOpen(cEpoch[c]) THEN 0 ELSE poolTail
  /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
  /\ ClearDoneCaller(c)
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, evictions,
                 cDispatched, cSideEffects>>

(* McpServers.close() aborts shutdown signal, clears #tested, and closes any pooled connection. *)
CloseServers ==
  /\ ~shutdown
  /\ shutdown' = TRUE
  /\ testedTarget' = 0
  /\ testedCatalog' = 0
  /\ poolOpen' = FALSE
  /\ poolWarm' = FALSE
  /\ poolRev' = 0
  /\ poolTail' = 0
  /\ liveCatalog' = savedCatalog
  /\ UNCHANGED <<serverPresent, currentRevision, serverTarget, savedCatalog,
                 poolEpoch, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

CallerProgress ==
  \E c \in Callers :
    \/ EnqueueOnPool(c)
    \/ AcquireAndPrepare(c)
    \/ PrepareComplete(c)
    \/ PrepareTransportError(c)
    \/ DispatchFinish(c)
    \/ DispatchTransportError(c)

Terminated ==
  /\ shutdown
  /\ \A c \in Callers : cPhase[c] \in {"init", "done"}
  /\ UNCHANGED vars

Next ==
  \/ (\E t \in Targets : Discover(t))
  \/ (\E t \in Targets : SaveServer(t))
  \/ RemoveServer
  \/ RemoteCatalogDrift
  \/ EvictIdle
  \/ (\E c \in Callers : ApproveCall(c))
  \/ (\E c \in Callers : CancelQueued(c))
  \/ CallerProgress
  \/ CloseServers
  \/ Terminated

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(CallerProgress)

TypeInvariant ==
  /\ shutdown \in BOOLEAN
  /\ serverPresent \in BOOLEAN
  /\ currentRevision \in 1..MaxRevisions
  /\ serverTarget \in Targets
  /\ savedCatalog \in Targets
  /\ liveCatalog \in Targets
  /\ testedTarget \in Targets \cup {0}
  /\ testedCatalog \in Targets \cup {0}
  /\ poolEpoch \in 0..MaxEpochs
  /\ poolOpen \in BOOLEAN
  /\ poolWarm \in BOOLEAN
  /\ poolRev \in 0..MaxRevisions
  /\ poolTail \in 0..MaxCallers
  /\ evictions \in 0..MaxEvictions
  /\ \A c \in Callers :
       /\ cPhase[c] \in CallerPhases
       /\ cSideEffects[c] \in 0..2

SingleFlightTransport ==
  \A e \in Epochs :
    Cardinality({c \in Callers : cEpoch[c] = e /\ cPhase[c] \in {"preparing", "dispatching"}}) <= 1

AtMostOnceSideEffect ==
  \A c \in Callers : cSideEffects[c] <= 1

DiscoverySaveConsistency ==
  /\ serverPresent => savedCatalog = serverTarget
  /\ testedTarget > 0 => testedCatalog = testedTarget
  /\ poolOpen => (serverPresent /\ poolRev = currentRevision)

ShutdownClosesAllPooled ==
  shutdown => ~poolOpen

Invariants ==
  /\ TypeInvariant
  /\ SingleFlightTransport
  /\ AtMostOnceSideEffect
  /\ DiscoverySaveConsistency
  /\ ShutdownClosesAllPooled

NoStaleDispatch ==
  [][\A c \in Callers :
      (cPhase[c] # "dispatching" /\ cPhase'[c] = "dispatching") =>
        /\ cApproved[c]
        /\ serverPresent
        /\ currentRevision = cSnapRev[c]
        /\ liveCatalog = cSnapCat[c]
        /\ ~shutdown
        /\ IsEpochOpen(cEpoch[c])]_vars

NoRetryAfterDispatch ==
  [][\A c \in Callers :
      cDispatched[c] => (cPhase'[c] # "approved" /\ cPhase'[c] # "preparing")]_vars

ReconnectOnlyWhenWarmAndUndispatched ==
  [][\A c \in Callers :
      (~cRetried[c] /\ cRetried'[c]) => (cWasWarm[c] /\ ~cDispatched[c])]_vars

QueuedCallersNeverDeadlock ==
  \A c \in Callers : cPhase[c] = "queued" ~> cPhase[c] = "done"

CloseClosesAllPooled ==
  shutdown ~> (~poolOpen /\ \A c \in Callers : cPhase[c] \in {"init", "done"})
====
