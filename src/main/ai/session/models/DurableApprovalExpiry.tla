---- MODULE DurableApprovalExpiry ----
\* Maps to: src/main/ai/session/durable-approvals.ts (DurableApprovalStore)
EXTENDS Integers, FiniteSets, TLC

CONSTANT ExpiryTime, MaxClaimEpoch

Windows == {"w1", "w2"}
Statuses == {"pending", "approved", "rejected", "expired", "discharged", "cancelled"}
TerminalStatuses == {"rejected", "expired", "discharged", "cancelled"}
TreeShas == {1, 2}
McpRevs == {1, 2}

VARIABLES status, activeOwners, claimEpoch, now,
          currentTreeSha, currentMcpRev, driftInvalidated,
          restarted, executed, witnessRecorded

vars == <<status, activeOwners, claimEpoch, now,
          currentTreeSha, currentMcpRev, driftInvalidated,
          restarted, executed, witnessRecorded>>

Init ==
  /\ status = "pending"
  /\ activeOwners = {}
  /\ claimEpoch = 0
  /\ now = 0
  /\ currentTreeSha = 1
  /\ currentMcpRev = 1
  /\ driftInvalidated = FALSE
  /\ restarted = FALSE
  /\ executed = FALSE
  /\ witnessRecorded = FALSE

(* Wall clock advances while approval is still awaiting decision or execution. *)
TickClock ==
  /\ status \in {"pending", "approved"}
  /\ now < ExpiryTime
  /\ now' = now + 1
  /\ UNCHANGED <<status, activeOwners, claimEpoch,
                 currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* Workspace tree mutates while approval is hibernated. *)
WorkspaceDrift ==
  /\ status = "pending"
  /\ currentTreeSha = 1
  /\ currentTreeSha' = 2
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now,
                 currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* MCP catalog mutates while approval is hibernated. *)
McpCatalogDrift ==
  /\ status = "pending"
  /\ currentMcpRev = 1
  /\ currentMcpRev' = 2
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now,
                 currentTreeSha, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* Process restarts: in-memory window claims drop while durable SQLite row survives. *)
ProcessRestart ==
  /\ ~restarted
  /\ status \in {"pending", "approved"}
  /\ restarted' = TRUE
  /\ activeOwners' = IF status = "pending" THEN {} ELSE activeOwners
  /\ UNCHANGED <<status, claimEpoch, now,
                 currentTreeSha, currentMcpRev, driftInvalidated,
                 executed, witnessRecorded>>

(* Atomic TTL sweep transitions stale pending approvals to expired. *)
ExpireStale ==
  /\ status = "pending"
  /\ now >= ExpiryTime
  /\ status' = "expired"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* At most one window may claim ownership of a pending unexpired approval. *)
ClaimOwner(w) ==
  /\ w \in Windows
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ activeOwners = {}
  /\ claimEpoch < MaxClaimEpoch
  /\ activeOwners' = {w}
  /\ claimEpoch' = claimEpoch + 1
  /\ UNCHANGED <<status, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* Owning window approves when unexpired and neither workspace nor MCP drifted. *)
DecideApprove(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ currentTreeSha = 1
  /\ currentMcpRev = 1
  /\ status' = "approved"
  /\ UNCHANGED <<activeOwners, claimEpoch, now, currentTreeSha, currentMcpRev,
                 driftInvalidated, restarted, executed, witnessRecorded>>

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
                 restarted, executed, witnessRecorded>>

(* Late decision arriving at or after expires_at transitions row to expired. *)
DecideAfterExpiry(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now >= ExpiryTime
  /\ status' = "expired"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* Owning window explicitly rejects the pending approval. *)
DecideReject(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ status' = "rejected"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* Owning window explicitly cancels the pending approval. *)
DecideCancel(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ status' = "cancelled"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

(* Approved, non-drifted, unexpired authorization executes once and records witness digest. *)
ExecuteAndDischarge ==
  /\ status = "approved"
  /\ ~executed
  /\ ~driftInvalidated
  /\ now < ExpiryTime
  /\ status' = "discharged"
  /\ executed' = TRUE
  /\ witnessRecorded' = TRUE
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated, restarted>>

(* Approved authorization cancelled before execution (e.g., abort or pre-execution expiry). *)
CancelApproved ==
  /\ status = "approved"
  /\ ~executed
  /\ status' = "cancelled"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, executed, witnessRecorded>>

ResolvePending ==
  \/ ExpireStale
  \/ \E w \in Windows :
       \/ ClaimOwner(w)
       \/ DecideApprove(w)
       \/ DecideApproveDriftInvalidated(w)
       \/ DecideAfterExpiry(w)
       \/ DecideReject(w)
       \/ DecideCancel(w)

SettleApproved ==
  \/ ExecuteAndDischarge
  \/ CancelApproved

Terminated ==
  /\ status \in TerminalStatuses
  /\ UNCHANGED vars

Next ==
  \/ TickClock
  \/ WorkspaceDrift
  \/ McpCatalogDrift
  \/ ProcessRestart
  \/ ResolvePending
  \/ SettleApproved
  \/ Terminated

Spec ==
  /\ Init
  /\ [][Next]_vars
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
  /\ executed \in BOOLEAN
  /\ witnessRecorded \in BOOLEAN

(* Rejected, expired, cancelled, or drift-invalidated approvals NEVER execute. *)
RefusalSafety ==
  /\ (status \in {"rejected", "expired", "cancelled"} \/ driftInvalidated) =>
       (~executed /\ ~witnessRecorded)
  /\ executed => (status = "discharged" /\ witnessRecorded /\ ~driftInvalidated)

(* At most one window holds ownership of a pending approval at any instant. *)
SingleWindowClaimMutualExclusion ==
  /\ Cardinality(activeOwners) <= 1
  /\ (activeOwners # {}) => (claimEpoch >= 1 /\ status \in {"pending", "approved"})

(* Execution is strictly impossible once TTL has elapsed, and pending rows cannot approve after expiry. *)
NoExecuteAfterExpiry ==
  [][now >= ExpiryTime =>
      (executed' = executed /\ (status = "pending" => status' # "approved"))]_vars

(* Drift detected while pending strictly blocks approval. *)
NoApproveOnDrift ==
  [][(currentTreeSha # 1 \/ currentMcpRev # 1) =>
      (status = "pending" => status' # "approved")]_vars

(* Discharged/refused/expired/cancelled outcomes are irreversible. *)
TerminalStateIrreversible ==
  [][(status \in TerminalStatuses) =>
      (status' = status /\ executed' = executed /\ witnessRecorded' = witnessRecorded)]_vars

Invariants ==
  /\ TypeInvariant
  /\ RefusalSafety
  /\ SingleWindowClaimMutualExclusion

(* Bounded Authorization Completeness: every approved non-drifted wake discharges with a witness or cleanly cancels. *)
AuthorizationCompleteness ==
  (status = "approved" /\ ~driftInvalidated) ~>
    ((status = "discharged" /\ executed /\ witnessRecorded) \/ (status = "cancelled" /\ ~executed))

PendingEventuallyResolves ==
  (status = "pending") ~> (status \in {"approved", "rejected", "expired", "cancelled"})

EventuallyTerminates ==
  <>(status \in TerminalStatuses)
====
