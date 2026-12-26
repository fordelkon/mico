---- MODULE DurableApprovalExpiry ----
\* Maps to: src/main/ai/session/durable-approvals/{store,transitions}.ts
\* and stores/turn-handle.ts. Dispatch is symbolic. The durable store checks
\* time at decision and discharge. A late witness cannot undo a tool effect.
EXTENDS Integers, FiniteSets, TLC

CONSTANT ExpiryTime, MaxClaimEpoch

Windows == {"w1", "w2"}
Statuses == {"pending", "approved", "rejected", "expired", "discharged", "cancelled"}
TerminalStatuses == {"rejected", "expired", "discharged", "cancelled"}
TreeShas == {1, 2}
McpRevs == {1, 2}

VARIABLES status, activeOwners, claimEpoch, now,
          currentTreeSha, currentMcpRev, driftInvalidated,
          restarted, dispatched, witnessRecorded

vars == <<status, activeOwners, claimEpoch, now,
          currentTreeSha, currentMcpRev, driftInvalidated,
          restarted, dispatched, witnessRecorded>>

Init ==
  /\ status = "pending"
  /\ activeOwners = {}
  /\ claimEpoch = 0
  /\ now = 0
  /\ currentTreeSha = 1
  /\ currentMcpRev = 1
  /\ driftInvalidated = FALSE
  /\ restarted = FALSE
  /\ dispatched = FALSE
  /\ witnessRecorded = FALSE

(* Wall clock advances while approval is still awaiting decision or execution. *)
TickClock ==
  /\ status \in {"pending", "approved"}
  /\ now < ExpiryTime
  /\ now' = now + 1
  /\ UNCHANGED <<status, activeOwners, claimEpoch,
                 currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

(* Workspace tree mutates while approval is hibernated. *)
WorkspaceDrift ==
  /\ status = "pending"
  /\ currentTreeSha = 1
  /\ currentTreeSha' = 2
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now,
                 currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

(* MCP catalog mutates while approval is hibernated. *)
McpCatalogDrift ==
  /\ status = "pending"
  /\ currentMcpRev = 1
  /\ currentMcpRev' = 2
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now,
                 currentTreeSha, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

(* The durable claim survives a restart. Interrupted prompts can be dismissed
   or expire. Startup does not replay an approved tool or synthesize a witness. *)
ProcessRestart ==
  /\ ~restarted
  /\ status \in {"pending", "approved"}
  /\ restarted' = TRUE
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now,
                 currentTreeSha, currentMcpRev, driftInvalidated,
                 dispatched, witnessRecorded>>

(* Atomic TTL sweep transitions stale pending approvals to expired. *)
ExpireStale ==
  /\ status = "pending"
  /\ now >= ExpiryTime
  /\ status' = "expired"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

(* At most one window may claim ownership of a pending unexpired approval. *)
ClaimOwner(w) ==
  /\ w \in Windows
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ activeOwners \subseteq {w}
  /\ claimEpoch < MaxClaimEpoch
  /\ activeOwners' = {w}
  /\ claimEpoch' = claimEpoch + 1
  /\ UNCHANGED <<status, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

ReleaseOwner(w) ==
  /\ status = "pending"
  /\ w \in activeOwners
  /\ claimEpoch < MaxClaimEpoch
  /\ activeOwners' = {}
  /\ claimEpoch' = claimEpoch + 1
  /\ UNCHANGED <<status, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

(* Owning window approves when unexpired and neither workspace nor MCP drifted. *)
DecideApprove(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ currentTreeSha = 1
  /\ currentMcpRev = 1
  /\ status' = "approved"
  /\ UNCHANGED <<activeOwners, claimEpoch, now, currentTreeSha, currentMcpRev,
                 driftInvalidated, restarted, dispatched, witnessRecorded>>

(* Pre-wake drift check refuses execution and invalidates approval permanently. *)
DecideApproveDriftInvalidated(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ (currentTreeSha # 1 \/ currentMcpRev # 1)
  /\ status' = "cancelled"
  /\ driftInvalidated' = TRUE
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev,
                 restarted, dispatched, witnessRecorded>>

(* Owning window explicitly rejects the pending approval. *)
DecideReject(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ status' = "rejected"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

(* Owning window explicitly cancels the pending approval. *)
DecideCancel(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ status' = "cancelled"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

Dispatch ==
  /\ status = "approved"
  /\ ~dispatched
  /\ dispatched' = TRUE
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now, currentTreeSha,
                 currentMcpRev, driftInvalidated, restarted, witnessRecorded>>

(* Model the store's discharge transaction. A caller's enclosing transaction
   may still roll back, which needs a separate SQLite test. *)
Discharge ==
  /\ status = "approved"
  /\ dispatched
  /\ status' = IF now < ExpiryTime THEN "discharged" ELSE "expired"
  /\ witnessRecorded' = (now < ExpiryTime)
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched>>

(* Delivery or pre-execution guard failed. *)
CancelApproved ==
  /\ status = "approved"
  /\ ~dispatched
  /\ status' = "cancelled"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, dispatched, witnessRecorded>>

ResolvePending ==
  \/ ExpireStale
  \/ \E w \in Windows :
       \/ ClaimOwner(w)
       \/ ReleaseOwner(w)
       \/ DecideCancel(w)
       \/ (~restarted /\ (DecideApprove(w) \/ DecideApproveDriftInvalidated(w) \/ DecideReject(w)))

SettleApproved ==
  /\ ~restarted
  /\ (Dispatch \/ Discharge \/ CancelApproved)

LostCallback == restarted /\ status = "approved"

Quiescent ==
  /\ (status \in TerminalStatuses \/ LostCallback)
  /\ UNCHANGED vars

Next ==
  \/ TickClock
  \/ WorkspaceDrift
  \/ McpCatalogDrift
  \/ ProcessRestart
  \/ ResolvePending
  \/ SettleApproved
  \/ Quiescent

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(TickClock)
  /\ WF_vars(ResolvePending)
  /\ WF_vars(SettleApproved)

TypeInvariant ==
  /\ status \in Statuses
  /\ activeOwners \subseteq Windows
  /\ claimEpoch \in 0..MaxClaimEpoch
  /\ now \in 0..ExpiryTime
  /\ currentTreeSha \in TreeShas
  /\ currentMcpRev \in McpRevs
  /\ driftInvalidated \in BOOLEAN
  /\ restarted \in BOOLEAN
  /\ dispatched \in BOOLEAN
  /\ witnessRecorded \in BOOLEAN

RefusalSafety ==
  /\ (status \in {"rejected", "cancelled"} \/ driftInvalidated) => ~dispatched
  /\ dispatched => status \in {"approved", "discharged", "expired"}
  /\ witnessRecorded <=> (status = "discharged")
  /\ witnessRecorded => dispatched

(* At most one window holds ownership of a pending approval at any instant. *)
SingleWindowClaimMutualExclusion ==
  /\ Cardinality(activeOwners) <= 1
  /\ (activeOwners # {}) => (claimEpoch >= 1 /\ status \in {"pending", "approved"})

NoLateApprovalOrDischarge ==
  [][now >= ExpiryTime =>
      (witnessRecorded' = witnessRecorded /\ (status = "pending" => status' # "approved"))]_vars

DispatchRequiresLiveApproval ==
  [][(~dispatched /\ dispatched') => (status = "approved" /\ ~restarted)]_vars

(* Drift detected while pending strictly blocks approval. *)
NoApproveOnDrift ==
  [][(currentTreeSha # 1 \/ currentMcpRev # 1) =>
      (status = "pending" => status' # "approved")]_vars

(* Discharged/refused/expired/cancelled outcomes are irreversible. *)
TerminalStateIrreversible ==
  [][(status \in TerminalStatuses) =>
      (status' = status /\ dispatched' = dispatched /\ witnessRecorded' = witnessRecorded)]_vars

Invariants ==
  /\ TypeInvariant
  /\ RefusalSafety
  /\ SingleWindowClaimMutualExclusion

(* Fair settlement assumes the live callback returns. Losing it leaves an
   approved row for investigation, which is distinct from a refusal. *)
AuthorizationCompleteness ==
  (status = "approved") ~>
    ((status = "discharged" /\ witnessRecorded) \/
     (status = "cancelled" /\ ~dispatched) \/
     (status = "expired" /\ ~witnessRecorded) \/ LostCallback)

PendingEventuallyResolves ==
  (status = "pending") ~> (status \in {"approved", "rejected", "expired", "cancelled"})
====
