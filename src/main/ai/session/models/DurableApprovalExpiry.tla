---- MODULE DurableApprovalExpiry ----
\* Maps to: src/main/ai/session/governance/durable-approvals/{store,transitions}.ts
\* and lifecycle/turn-coordinator.ts. One top-level call with a durable approval and
\* an authorization decision. Start is journaled before symbolic dispatch.
\* Expiry is checked at decision and settlement, not at external execution.
EXTENDS Integers, FiniteSets, TLC

CONSTANT ExpiryTime, MaxClaimEpoch

Windows == {"w1", "w2"}
Statuses == {"pending", "approved", "rejected", "expired", "discharged", "cancelled"}
TerminalStatuses == {"rejected", "expired", "discharged", "cancelled"}
TreeShas == {1, 2}
McpRevs == {1, 2}

VARIABLES status, activeOwners, claimEpoch, now,
          currentTreeSha, currentMcpRev, driftInvalidated,
          restarted, phase, journal, traceRecorded, witnessRecorded, ledgerWitness, replayed

approval == <<status, activeOwners, claimEpoch, now, currentTreeSha, currentMcpRev,
              driftInvalidated>>
execution == <<phase, journal, traceRecorded, witnessRecorded, ledgerWitness, replayed>>
vars == <<approval, restarted, execution>>

Init ==
  /\ status = "pending"
  /\ activeOwners = {}
  /\ claimEpoch = 0
  /\ now = 0
  /\ currentTreeSha = 1
  /\ currentMcpRev = 1
  /\ driftInvalidated = FALSE
  /\ restarted = FALSE
  /\ phase = "idle"
  /\ journal = "accepted"
  /\ traceRecorded = FALSE
  /\ witnessRecorded = FALSE
  /\ ledgerWitness = FALSE
  /\ replayed = FALSE

(* Wall clock advances while approval is still awaiting decision or execution. *)
TickClock ==
  /\ status \in {"pending", "approved"}
  /\ now < ExpiryTime
  /\ now' = now + 1
  /\ UNCHANGED <<status, activeOwners, claimEpoch,
                 currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, execution>>

(* Workspace tree mutates while approval is hibernated. *)
WorkspaceDrift ==
  /\ status = "pending"
  /\ currentTreeSha = 1
  /\ currentTreeSha' = 2
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now,
                 currentMcpRev, driftInvalidated,
                 restarted, execution>>

(* MCP catalog mutates while approval is hibernated. *)
McpCatalogDrift ==
  /\ status = "pending"
  /\ currentMcpRev = 1
  /\ currentMcpRev' = 2
  /\ UNCHANGED <<status, activeOwners, claimEpoch, now,
                 currentTreeSha, driftInvalidated,
                 restarted, execution>>

(* The durable claim survives a restart. Interrupted prompts can be dismissed
   or expire. Startup does not replay an approved tool or synthesize a witness. *)
ProcessRestart ==
  /\ ~restarted
  /\ restarted' = TRUE
  /\ journal' = IF journal = "started" THEN "unknown" ELSE journal
  /\ UNCHANGED <<approval, phase, traceRecorded, witnessRecorded, ledgerWitness, replayed>>

(* Atomic TTL sweep transitions stale pending approvals to expired. *)
ExpireStale ==
  /\ status = "pending"
  /\ now >= ExpiryTime
  /\ status' = "expired"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, execution>>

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
                 restarted, execution>>

ReleaseOwner(w) ==
  /\ status = "pending"
  /\ w \in activeOwners
  /\ claimEpoch < MaxClaimEpoch
  /\ activeOwners' = {}
  /\ claimEpoch' = claimEpoch + 1
  /\ UNCHANGED <<status, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, execution>>

(* Owning window approves when unexpired and neither workspace nor MCP drifted. *)
DecideApprove(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ currentTreeSha = 1
  /\ currentMcpRev = 1
  /\ status' = "approved"
  /\ UNCHANGED <<activeOwners, claimEpoch, now, currentTreeSha, currentMcpRev,
                 driftInvalidated, restarted, execution>>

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
                 restarted, execution>>

(* Owning window explicitly rejects the pending approval. *)
DecideReject(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ status' = "rejected"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, execution>>

(* Owning window explicitly cancels the pending approval. *)
DecideCancel(w) ==
  /\ w \in activeOwners
  /\ status = "pending"
  /\ now < ExpiryTime
  /\ status' = "cancelled"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, execution>>

StartCall ==
  /\ phase = "idle"
  /\ phase' = "started"
  /\ journal' = "started"
  /\ UNCHANGED <<approval, restarted, traceRecorded, witnessRecorded, ledgerWitness, replayed>>

Dispatch ==
  /\ phase = "started"
  /\ phase' = "dispatched"
  /\ UNCHANGED <<approval, restarted, journal, traceRecorded, witnessRecorded, ledgerWitness, replayed>>

(* A write fault is an independent input. Passing the deadline alone must
   never turn an otherwise successful commit into a storage failure. *)
ReceiveResult ==
  /\ phase = "dispatched"
  /\ phase' \in {"returned", "write_fault"}
  /\ UNCHANGED <<approval, restarted, journal, traceRecorded, witnessRecorded, ledgerWitness, replayed>>

(* In a successful outer transaction the journal and trace survive either
   outcome. At the deadline neither authorization witness may be written. *)
CommitSettlement ==
  /\ phase = "returned"
  /\ phase' = "committed"
  /\ journal' = "settled"
  /\ traceRecorded' = TRUE
  /\ status' = IF now < ExpiryTime THEN "discharged" ELSE "expired"
  /\ witnessRecorded' = (status' = "discharged")
  /\ ledgerWitness' = (status' # "expired")
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, replayed>>

(* A storage failure rolls back the entire settlement, including any inner
   discharge. Only the earlier start is durable when recovery runs. *)
RollbackSettlement ==
  /\ phase = "write_fault"
  /\ phase' = "rolled_back"
  /\ UNCHANGED <<approval, restarted, journal, traceRecorded, witnessRecorded, ledgerWitness, replayed>>

(* Duplicate settlement of the same result during a live run. An expired
   row must still be visible to the lookup that gates the ledger update. *)
ReplaySettlement ==
  /\ phase = "committed"
  /\ ~restarted
  /\ ~replayed
  /\ replayed' = TRUE
  /\ ledgerWitness' = IF status = "expired" THEN ledgerWitness ELSE TRUE
  /\ UNCHANGED <<approval, restarted, phase, journal, traceRecorded, witnessRecorded>>

(* Delivery or pre-execution guard failed. *)
CancelApproved ==
  /\ phase = "idle"
  /\ status' = "cancelled"
  /\ activeOwners' = {}
  /\ UNCHANGED <<claimEpoch, now, currentTreeSha, currentMcpRev, driftInvalidated,
                 restarted, execution>>

ResolvePending ==
  \/ ExpireStale
  \/ \E w \in Windows :
       \/ ClaimOwner(w)
       \/ ReleaseOwner(w)
       \/ DecideCancel(w)
       \/ (~restarted /\ (DecideApprove(w) \/ DecideApproveDriftInvalidated(w) \/ DecideReject(w)))

SettleApproved ==
  /\ ~restarted
  /\ status = "approved"
  /\ (StartCall \/ Dispatch \/ ReceiveResult \/ CommitSettlement \/ RollbackSettlement \/ CancelApproved)

LostCallback == status = "approved" /\ (restarted \/ phase = "rolled_back")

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
  \/ ReplaySettlement
  \/ Quiescent

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(TickClock)
  /\ WF_vars(ResolvePending)
  /\ WF_vars(SettleApproved)

Unsettled == {"started", "dispatched", "returned", "write_fault", "rolled_back"}

TypeInvariant ==
  /\ status \in Statuses
  /\ activeOwners \subseteq Windows
  /\ claimEpoch \in 0..MaxClaimEpoch
  /\ now \in 0..ExpiryTime
  /\ currentTreeSha \in TreeShas
  /\ currentMcpRev \in McpRevs
  /\ driftInvalidated \in BOOLEAN
  /\ restarted \in BOOLEAN
  /\ phase \in (Unsettled \cup {"idle", "committed"})
  /\ journal \in {"accepted", "started", "settled", "unknown"}
  /\ traceRecorded \in BOOLEAN
  /\ witnessRecorded \in BOOLEAN
  /\ ledgerWitness \in BOOLEAN
  /\ replayed \in BOOLEAN

Dispatched == phase \notin {"idle", "started"}

RefusalSafety ==
  /\ (status \in {"rejected", "cancelled"} \/ driftInvalidated) => ~Dispatched
  /\ Dispatched => status \in {"approved", "discharged", "expired"}
  /\ witnessRecorded <=> (status = "discharged")
  /\ witnessRecorded => Dispatched

AtomicSettlement ==
  /\ (journal = "settled") <=> traceRecorded
  /\ traceRecorded <=> (phase = "committed")
  /\ ledgerWitness = witnessRecorded
  /\ witnessRecorded => traceRecorded
  /\ traceRecorded => status \in {"discharged", "expired"}
  /\ phase = "rolled_back" => status = "approved"

RecoveryBarrier ==
  /\ (journal = "unknown") <=> (restarted /\ phase \in Unsettled)
  /\ (~restarted /\ phase \in Unsettled) => journal = "started"

(* At most one window holds ownership of a pending approval at any instant. *)
SingleWindowClaimMutualExclusion ==
  /\ Cardinality(activeOwners) <= 1
  /\ (activeOwners # {}) => (claimEpoch >= 1 /\ status \in {"pending", "approved"})

NoLateApprovalOrDischarge ==
  [][now >= ExpiryTime =>
      (witnessRecorded' = witnessRecorded /\ (status = "pending" => status' # "approved"))]_vars

DispatchRequiresLiveApproval ==
  [][(~Dispatched /\ Dispatched') =>
       (status = "approved" /\ ~restarted /\ journal = "started")]_vars

KnownResultSurvivesExpiry ==
  [][(phase = "returned" /\ ~restarted' /\ now >= ExpiryTime) =>
       (status' = "expired" /\ journal' = "settled" /\ traceRecorded' /\
        ~witnessRecorded' /\ ~ledgerWitness')]_vars

(* Drift detected while pending strictly blocks approval. *)
NoApproveOnDrift ==
  [][(currentTreeSha # 1 \/ currentMcpRev # 1) =>
      (status = "pending" => status' # "approved")]_vars

(* Discharged/refused/expired/cancelled outcomes are irreversible. *)
TerminalStateIrreversible ==
  [][(status \in TerminalStatuses) =>
      UNCHANGED <<status, phase, journal, traceRecorded, witnessRecorded, ledgerWitness>>]_vars

Invariants ==
  /\ TypeInvariant
  /\ RefusalSafety
  /\ AtomicSettlement
  /\ RecoveryBarrier
  /\ SingleWindowClaimMutualExclusion

(* A lost callback or storage rollback can leave an approved row for investigation. *)
AuthorizationCompleteness ==
  (status = "approved") ~>
    ((status = "discharged" /\ witnessRecorded) \/
     (status = "cancelled" /\ ~Dispatched) \/
     (status = "expired" /\ ~witnessRecorded) \/ LostCallback)

PendingEventuallyResolves ==
  (status = "pending") ~> (status \in {"approved", "rejected", "expired", "cancelled"})
====
