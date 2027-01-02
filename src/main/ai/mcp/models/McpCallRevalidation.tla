---- MODULE McpCallRevalidation ----
\* Maps to: src/main/ai/mcp/{servers,pool,revalidation}.ts (discovery, pooled dispatch,
\*          per-tool matching, warm TTL and invalidation during listing),
\*          packages/coding-agent/src/tools/mcp/mcp-tools.ts (createMcpTools),
\*          packages/coding-agent/src/tools/registry/preparation.ts (ToolCallPreparer),
\*          packages/coding-agent/src/tools/registry/registry.ts (ToolRegistry.executeCall)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxCallers, MaxRevisions, MaxEpochs, MaxEvictions

Callers == 1..MaxCallers
Epochs == 1..MaxEpochs
Targets == {1, 2}
CallerPhases == {"init", "approved", "queued", "preparing", "listing", "dispatching", "done"}

\* One distinct reviewed tool per caller. Membership in liveCatalog means that
\* tool still matches the saved version. poolVerified holds the matching names
\* from the most recent complete read, never a server-wide boolean.
Tools == Callers

\* Caller 1 exercises destructive tools (always force full readCatalog);
\* callers 2..MaxCallers exercise non-destructive tools (eligible for warm TTL fast-path
\* only when warm, verified, !poolCatalogDirty, and !poolTtlExpired).
IsDestructive(c) == c = 1

VARIABLES shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
          liveCatalog, testedTarget, testedCatalog,
          poolEpoch, poolOpen, poolWarm, poolVerified, poolCatalogDirty, poolTtlExpired,
          poolRev, poolTail, evictions,
          cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
          cWasWarm, cDispatched, cRetried, cSideEffects

vars == <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
          liveCatalog, testedTarget, testedCatalog,
          poolEpoch, poolOpen, poolWarm, poolVerified, poolCatalogDirty, poolTtlExpired,
          poolRev, poolTail, evictions,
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

ClosePoolState ==
  /\ poolOpen' = FALSE
  /\ poolWarm' = FALSE
  /\ poolVerified' = {}
  /\ poolCatalogDirty' = FALSE
  /\ poolTtlExpired' = FALSE
  /\ poolRev' = 0
  /\ poolTail' = 0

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
  /\ liveCatalog = Tools
  /\ testedTarget = 0
  /\ testedCatalog = 0
  /\ poolEpoch = 0
  /\ poolOpen = FALSE
  /\ poolWarm = FALSE
  /\ poolVerified = {}
  /\ poolCatalogDirty = FALSE
  /\ poolTtlExpired = FALSE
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
                 liveCatalog, poolEpoch, poolOpen, poolWarm, poolVerified, poolCatalogDirty,
                 poolTtlExpired, poolRev, poolTail, evictions,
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
       /\ liveCatalog' = Tools
       /\ currentRevision' = currentRevision + 1
       /\ testedTarget' = 0
       /\ testedCatalog' = 0
       /\ ClosePoolState
  /\ UNCHANGED <<shutdown, poolEpoch, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

RemoveServer ==
  /\ ~shutdown
  /\ serverPresent
  /\ serverPresent' = FALSE
  /\ testedTarget' = 0
  /\ testedCatalog' = 0
  /\ ClosePoolState
  /\ UNCHANGED <<shutdown, currentRevision, serverTarget, savedCatalog, liveCatalog,
                 poolEpoch, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Remote MCP server mutates its exposed schema/catalog before prepare completes:
   - If the pooled connection is warm and verified, protocol drift signals notifications/tools/list_changed
     (setting poolCatalogDirty = TRUE) unless an active destructive caller on the CURRENT epoch or
     TTL expiry already forces full readCatalog.
   - Cold, TTL-expired, or destructive callers also catch unnotified silent drift via mandatory readCatalog. *)
RemoteCatalogDrift ==
  /\ ~shutdown
  /\ \E c \in Callers : cPhase[c] = "preparing" /\ IsEpochOpen(cEpoch[c])
  /\ liveCatalog = Tools
  /\ \E tool \in Tools : liveCatalog' = Tools \ {tool}
  /\ poolCatalogDirty' =
       IF poolOpen /\ poolWarm /\ poolVerified # {} /\ ~poolTtlExpired
          /\ ~(\E c \in Callers : cPhase[c] = "preparing" /\ IsEpochOpen(cEpoch[c]) /\ IsDestructive(c))
       THEN TRUE
       ELSE poolCatalogDirty
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm, poolVerified,
                 poolTtlExpired, poolRev, poolTail, evictions, cPhase, cSnapRev, cSnapCat,
                 cApproved, cEpoch, cPrev, cSelfReleased, cWasWarm, cDispatched, cRetried,
                 cSideEffects>>

(* A notification can also arrive between pages, including on a cold connection. *)
CatalogDirty ==
  /\ ~shutdown
  /\ poolOpen
  /\ ~poolCatalogDirty
  /\ \E c \in Callers :
       \/ (poolWarm /\ cPhase[c] \in {"approved", "queued", "preparing"})
       \/ (cPhase[c] = "listing" /\ IsEpochOpen(cEpoch[c]))
  /\ poolCatalogDirty' = TRUE
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolVerified, poolTtlExpired, poolRev, poolTail, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Warm catalog verification TTL expires (DEFAULT_CATALOG_TTL_MS = 60s), forcing full readCatalog. *)
TtlExpired ==
  /\ ~shutdown
  /\ poolOpen
  /\ poolWarm
  /\ poolVerified # {}
  /\ ~poolTtlExpired
  /\ \E c \in Callers : cPhase[c] \in {"approved", "queued", "preparing"}
  /\ poolTtlExpired' = TRUE
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolVerified, poolCatalogDirty, poolRev, poolTail, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Idle sweep or server-initiated transport close evicts the active pooled entry. *)
EvictIdle ==
  /\ ~shutdown
  /\ poolOpen
  /\ evictions < MaxEvictions
  /\ evictions' = evictions + 1
  /\ ClosePoolState
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Caller snapshots enabled MCP tool metadata and obtains user approval.
   Symmetry breaking applies among identical non-destructive callers (c > 2). *)
ApproveCall(c) ==
  /\ ~shutdown
  /\ serverPresent
  /\ cPhase[c] = "init"
  /\ IF c > 2 THEN cPhase[c - 1] # "init" ELSE TRUE
  /\ cPhase' = [cPhase EXCEPT ![c] = "approved"]
  /\ cSnapRev' = [cSnapRev EXCEPT ![c] = currentRevision]
  /\ cSnapCat' = [cSnapCat EXCEPT ![c] = savedCatalog]
  /\ cApproved' = [cApproved EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail, evictions,
                 cEpoch, cPrev, cSelfReleased, cWasWarm, cDispatched, cRetried, cSideEffects>>

(* Caller enters #withPooledConnection: rechecks assertCurrent(), reuses or creates pool slot,
   and chains onto entry.queue. Breaks symmetry among identical fresh non-destructive callers. *)
EnqueueOnPool(c) ==
  /\ cPhase[c] = "approved"
  /\ IF c > 2 /\ ~cRetried[c] /\ cPhase[c - 1] = "approved" /\ ~cRetried[c - 1]
        /\ cSnapRev[c] = cSnapRev[c - 1] /\ cSnapCat[c] = cSnapCat[c - 1]
     THEN FALSE
     ELSE TRUE
  /\ IF shutdown \/ ~serverPresent \/ currentRevision # cSnapRev[c]
     THEN
       /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
       /\ ClearDoneCaller(c)
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail, evictions,
                      cDispatched, cSideEffects>>
     ELSE IF poolOpen /\ poolRev = cSnapRev[c]
     THEN
       /\ cPhase' = [cPhase EXCEPT ![c] = "queued"]
       /\ cEpoch' = [cEpoch EXCEPT ![c] = poolEpoch]
       /\ cPrev' = [cPrev EXCEPT ![c] = poolTail]
       /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = FALSE]
       /\ poolTail' = c
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, evictions,
                      cSnapRev, cSnapCat, cApproved, cWasWarm, cDispatched, cRetried, cSideEffects>>
     ELSE IF poolEpoch < MaxEpochs
     THEN
       LET nextEpoch == poolEpoch + 1
       IN
         /\ poolEpoch' = nextEpoch
         /\ poolOpen' = TRUE
         /\ poolWarm' = FALSE
         /\ poolVerified' = {}
         /\ poolCatalogDirty' = FALSE
         /\ poolTtlExpired' = FALSE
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
                      poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail, evictions,
                      cDispatched, cSideEffects>>

(* Cancelling a queued waiter resolves selfDone without unblocking waiters behind an active head. *)
CancelQueued(c) ==
  /\ cPhase[c] = "queued"
  /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
  /\ ClearDoneCaller(c)
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail, evictions,
                 cDispatched, cSideEffects>>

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
                      poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail, evictions,
                      cDispatched, cSideEffects>>
     ELSE IF ~IsEpochOpen(cEpoch[c])
     THEN
       (* Evicted while queued: release this epoch slot and re-loop to attach to current slot. *)
       /\ cPhase' = [cPhase EXCEPT ![c] = "approved"]
       /\ cSelfReleased' = [cSelfReleased EXCEPT ![c] = TRUE]
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail, evictions,
                      cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cWasWarm, cDispatched,
                      cRetried, cSideEffects>>
     ELSE
       /\ cPhase' = [cPhase EXCEPT ![c] = "preparing"]
       /\ cWasWarm' = [cWasWarm EXCEPT ![c] = poolWarm]
       /\ cDispatched' = [cDispatched EXCEPT ![c] = FALSE]
       /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                      liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                      poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail, evictions,
                      cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased, cRetried,
                      cSideEffects>>

NeedsRead(c) ==
  \/ ~cWasWarm[c]
  \/ poolVerified = {}
  \/ poolCatalogDirty
  \/ poolTtlExpired
  \/ IsDestructive(c)

(* Clear only notifications preceding the first page. A new one invalidates this read. *)
BeginListing(c) ==
  /\ cPhase[c] = "preparing"
  /\ IsEpochOpen(cEpoch[c])
  /\ NeedsRead(c)
  /\ cPhase' = [cPhase EXCEPT ![c] = "listing"]
  /\ poolCatalogDirty' = FALSE
  /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                 liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen, poolWarm,
                 poolVerified, poolTtlExpired, poolRev, poolTail, evictions,
                 cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

PrepareComplete(c) ==
  /\ cPhase[c] \in {"preparing", "listing"}
  /\ cPhase[c] = "listing" \/ ~IsEpochOpen(cEpoch[c]) \/ ~NeedsRead(c)
  /\ LET listed == cPhase[c] = "listing"
         localValid ==
           /\ ~shutdown
           /\ serverPresent
           /\ currentRevision = cSnapRev[c]
           /\ IsEpochOpen(cEpoch[c])
           /\ cApproved[c]
         matches == IF listed THEN liveCatalog ELSE poolVerified
     IN IF localValid /\ ~poolCatalogDirty /\ c \in matches
        THEN
          /\ poolWarm' = TRUE
          /\ poolVerified' = matches
          /\ poolCatalogDirty' = FALSE
          /\ poolTtlExpired' = FALSE
          /\ cPhase' = [cPhase EXCEPT ![c] = "dispatching"]
          /\ cDispatched' = [cDispatched EXCEPT ![c] = TRUE]
          /\ cSideEffects' = [cSideEffects EXCEPT ![c] = @ + 1]
          /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                         liveCatalog, testedTarget, testedCatalog, poolEpoch, poolOpen,
                         poolRev, poolTail, evictions, cSnapRev, cSnapCat, cApproved,
                         cEpoch, cPrev, cSelfReleased, cWasWarm, cRetried>>
        ELSE
          (* Drift, revocation, or shutdown during prepare: evict pool, fail without dispatch. *)
          /\ IF IsEpochOpen(cEpoch[c])
             THEN ClosePoolState
             ELSE UNCHANGED <<poolOpen, poolWarm, poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail>>
          /\ liveCatalog' = liveCatalog
          /\ cPhase' = [cPhase EXCEPT ![c] = "done"]
          /\ ClearDoneCaller(c)
          /\ UNCHANGED <<shutdown, serverPresent, currentRevision, serverTarget, savedCatalog,
                         testedTarget, testedCatalog, poolEpoch, evictions,
                         cDispatched, cSideEffects>>

(* Pre-call transport failure: evicts pool; reconnects at most once ONLY when wasWarm /\ ~dispatched. *)
PrepareTransportError(c) ==
  /\ cPhase[c] \in {"preparing", "listing"}
  /\ LET canReconnect ==
           /\ cWasWarm[c]
           /\ ~cRetried[c]
           /\ ~cDispatched[c]
           /\ ~shutdown
           /\ serverPresent
           /\ currentRevision = cSnapRev[c]
     IN
       /\ IF IsEpochOpen(cEpoch[c])
          THEN ClosePoolState
          ELSE UNCHANGED <<poolOpen, poolWarm, poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail>>
       /\ liveCatalog' = liveCatalog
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
                 poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, evictions,
                 cDispatched, cSideEffects>>

(* Post-dispatch transport failure evicts pool and NEVER retries because dispatched = TRUE. *)
DispatchTransportError(c) ==
  /\ cPhase[c] = "dispatching"
  /\ IF IsEpochOpen(cEpoch[c])
     THEN ClosePoolState
     ELSE UNCHANGED <<poolOpen, poolWarm, poolVerified, poolCatalogDirty, poolTtlExpired, poolRev, poolTail>>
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
  /\ ClosePoolState
  /\ liveCatalog' = Tools
  /\ UNCHANGED <<serverPresent, currentRevision, serverTarget, savedCatalog,
                 poolEpoch, evictions,
                 cPhase, cSnapRev, cSnapCat, cApproved, cEpoch, cPrev, cSelfReleased,
                 cWasWarm, cDispatched, cRetried, cSideEffects>>

CallerProgress ==
  \E c \in Callers :
    \/ EnqueueOnPool(c)
    \/ AcquireAndPrepare(c)
    \/ BeginListing(c)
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
  \/ CatalogDirty
  \/ TtlExpired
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
  /\ liveCatalog \subseteq Tools
  /\ testedTarget \in Targets \cup {0}
  /\ testedCatalog \in Targets \cup {0}
  /\ poolEpoch \in 0..MaxEpochs
  /\ poolOpen \in BOOLEAN
  /\ poolWarm \in BOOLEAN
  /\ poolVerified \subseteq Tools
  /\ poolCatalogDirty \in BOOLEAN
  /\ poolTtlExpired \in BOOLEAN
  /\ poolRev \in 0..MaxRevisions
  /\ poolTail \in 0..MaxCallers
  /\ evictions \in 0..MaxEvictions
  /\ \A c \in Callers :
       /\ cPhase[c] \in CallerPhases
       /\ cSideEffects[c] \in 0..2

SingleFlightTransport ==
  \A e \in Epochs :
    Cardinality({c \in Callers : cEpoch[c] = e /\ cPhase[c] \in {"preparing", "listing", "dispatching"}}) <= 1

AtMostOnceSideEffect ==
  \A c \in Callers : cSideEffects[c] <= 1

DiscoverySaveConsistency ==
  /\ serverPresent => savedCatalog = serverTarget
  /\ testedTarget > 0 => testedCatalog = testedTarget
  /\ poolOpen => (serverPresent /\ poolRev = currentRevision)

ShutdownClosesAllPooled ==
  shutdown => (~poolOpen /\ ~poolCatalogDirty /\ ~poolTtlExpired)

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
        /\ savedCatalog = cSnapCat[c]
        /\ c \in liveCatalog
        /\ ~poolCatalogDirty
        /\ ~shutdown
        /\ IsEpochOpen(cEpoch[c])]_vars

NoWarmBypassWhenDirtyOrExpired ==
  [][\A c \in Callers :
      (cPhase[c] # "dispatching" /\ cPhase'[c] = "dispatching") =>
        /\ c \in poolVerified'
        /\ (cPhase[c] = "listing" \/
              (poolWarm /\ ~poolCatalogDirty /\ ~poolTtlExpired /\ ~IsDestructive(c) /\ c \in poolVerified))]_vars

NoRetryAfterDispatch ==
  [][\A c \in Callers :
      cDispatched[c] => cPhase'[c] \notin {"approved", "preparing", "listing"}]_vars

ReconnectOnlyWhenWarmAndUndispatched ==
  [][\A c \in Callers :
      (~cRetried[c] /\ cRetried'[c]) => (cWasWarm[c] /\ ~cDispatched[c])]_vars

QueuedCallersNeverDeadlock ==
  \A c \in Callers : cPhase[c] = "queued" ~> cPhase[c] = "done"

CloseClosesAllPooled ==
  shutdown ~> (~poolOpen /\ \A c \in Callers : cPhase[c] \in {"init", "done"})
====
