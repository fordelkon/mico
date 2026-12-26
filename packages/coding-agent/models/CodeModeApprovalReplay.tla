---- MODULE CodeModeApprovalReplay ----
\* Maps to: packages/coding-agent/src/governance/sandbox/code-mode/worker-host.ts (WorkerQuickJsCodeExecutor),
\*          packages/coding-agent/src/governance/sandbox/code-mode/replay-runner.ts (executeWithApprovalReplay),
\*          packages/coding-agent/src/tools/code-mode/run-code-tool.ts (RunCode)
\*
\* Models stateless-per-epoch Worker QuickJS-WASM Code Mode execution with:
\* - Durable append-only replay logging (`cm_log`) across fresh epochs,
\* - Sink-scoped IFC pausing on `external_read_low_risk` under dual taint (instead of coarse hard block),
\* - Standard approval (`ApproveAndBeginReplay`) and modified-input approval (`ApproveWithModification`),
\* - Transactional branch store buffering (`storeBuffer` -> `committedStore` ONLY on completion,
\*   upholding `NoDirtyStoreOnPauseOrDeny`),
\* - Monotonic IFC taint propagation and crash recovery.
EXTENDS Integers, TLC

CONSTANT MaxSteps, MaxEpochs

Steps == 1..MaxSteps
StepKinds == {
  "local_read",
  "external_read_low_risk",
  "external_exfil_sink",
  "local_mutating",
  "store_write"
}
Phases == {
  "idle",
  "running",
  "paused_approval",
  "replaying",
  "completed",
  "denied",
  "failed",
  "interrupted"
}
TerminalPhases == {"completed", "denied", "failed", "interrupted"}

VARIABLES phase, epoch, pc, cm_log, applyCount, pendingStep,
          approvedSteps, modifiedSteps, deniedSteps,
          privateRead, untrustedIngested, stepKind,
          storeBuffer, committedStore

vars == <<phase, epoch, pc, cm_log, applyCount, pendingStep,
          approvedSteps, modifiedSteps, deniedSteps,
          privateRead, untrustedIngested, stepKind,
          storeBuffer, committedStore>>

NeedsApprovalAt(s) ==
  \/ stepKind[s] \in {"local_mutating", "external_exfil_sink"}
  \/ (stepKind[s] = "external_read_low_risk" /\ privateRead /\ untrustedIngested)

Init ==
  /\ phase = "idle"
  /\ epoch = 0
  /\ pc = 1
  /\ cm_log = [s \in Steps |-> "none"]
  /\ applyCount = [s \in Steps |-> 0]
  /\ pendingStep = 0
  /\ approvedSteps = {}
  /\ modifiedSteps = {}
  /\ deniedSteps = {}
  \* The host can supply either flag from earlier activity in this session.
  /\ privateRead \in BOOLEAN
  /\ untrustedIngested \in BOOLEAN
  /\ stepKind \in [Steps -> StepKinds]
  /\ storeBuffer = {}
  /\ committedStore = {}

Start ==
  /\ phase = "idle"
  /\ epoch < MaxEpochs
  /\ phase' = "running"
  /\ epoch' = 1
  /\ pc' = 1
  /\ UNCHANGED <<cm_log, applyCount, pendingStep, approvedSteps, modifiedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind, storeBuffer, committedStore>>

(* Private local read sets privateRead monotonically and commits its result to cm_log. *)
ExecuteLocalRead ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "local_read"
  /\ cm_log[pc] = "none"
  /\ cm_log' = [cm_log EXCEPT ![pc] = "committed"]
  /\ applyCount' = [applyCount EXCEPT ![pc] = @ + 1]
  /\ privateRead' = TRUE
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, pendingStep, approvedSteps, modifiedSteps, deniedSteps,
                 untrustedIngested, stepKind, storeBuffer, committedStore>>

(* Store writes are buffered transactionally per run and NEVER touch committedStore until completion. *)
ExecuteStoreWrite ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "store_write"
  /\ cm_log[pc] = "none"
  /\ cm_log' = [cm_log EXCEPT ![pc] = "committed"]
  /\ applyCount' = [applyCount EXCEPT ![pc] = @ + 1]
  /\ storeBuffer' = storeBuffer \cup {pc}
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, pendingStep, approvedSteps, modifiedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind, committedStore>>

(* Open-world read-only sink runs directly when dual taint is not yet active. *)
ExecuteExternalReadLowRisk ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "external_read_low_risk"
  /\ cm_log[pc] = "none"
  /\ ~(privateRead /\ untrustedIngested)
  /\ cm_log' = [cm_log EXCEPT ![pc] = "committed"]
  /\ applyCount' = [applyCount EXCEPT ![pc] = @ + 1]
  /\ untrustedIngested' = TRUE
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, pendingStep, approvedSteps, modifiedSteps, deniedSteps,
                 privateRead, stepKind, storeBuffer, committedStore>>

(* A gated step can request consent only when an epoch remains to use it. *)
PauseForApproval ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ NeedsApprovalAt(pc)
  /\ cm_log[pc] = "none"
  /\ pc \notin approvedSteps
  /\ pc \notin deniedSteps
  /\ pendingStep = 0
  /\ phase' = IF epoch < MaxEpochs THEN "paused_approval" ELSE "failed"
  /\ pendingStep' = IF epoch < MaxEpochs THEN pc ELSE 0
  /\ storeBuffer' = IF epoch < MaxEpochs THEN storeBuffer ELSE {}
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, approvedSteps, modifiedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind, committedStore>>

(* Approving pendingStep as-is spins up a fresh Worker VM epoch and replays committed prefix from cm_log. *)
ApproveAndBeginReplay ==
  /\ phase = "paused_approval"
  /\ pendingStep \in Steps
  /\ epoch < MaxEpochs
  /\ approvedSteps' = approvedSteps \cup {pendingStep}
  /\ pendingStep' = 0
  /\ epoch' = epoch + 1
  /\ pc' = 1
  /\ phase' = "replaying"
  /\ UNCHANGED <<cm_log, applyCount, modifiedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind, storeBuffer, committedStore>>

(* Approving pendingStep with user-modified input records modification and replays prefix in fresh epoch. *)
ApproveWithModification ==
  /\ phase = "paused_approval"
  /\ pendingStep \in Steps
  /\ epoch < MaxEpochs
  /\ approvedSteps' = approvedSteps \cup {pendingStep}
  /\ modifiedSteps' = modifiedSteps \cup {pendingStep}
  /\ pendingStep' = 0
  /\ epoch' = epoch + 1
  /\ pc' = 1
  /\ phase' = "replaying"
  /\ UNCHANGED <<cm_log, applyCount, deniedSteps,
                 privateRead, untrustedIngested, stepKind, storeBuffer, committedStore>>

(* Replay serves committed prefix outputs directly from cm_log without re-executing host side effects. *)
ReplayLoggedStep ==
  /\ phase = "replaying"
  /\ pc \in Steps
  /\ cm_log[pc] = "committed"
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, cm_log, applyCount, pendingStep, approvedSteps, modifiedSteps,
                 deniedSteps, privateRead, untrustedIngested, stepKind, storeBuffer, committedStore>>

(* Once replay reaches the first uncommitted step, live execution resumes in the new Worker VM epoch. *)
ResumeAfterReplay ==
  /\ phase = "replaying"
  /\ pc \in Steps
  /\ cm_log[pc] = "none"
  /\ phase' = "running"
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, pendingStep, approvedSteps, modifiedSteps,
                 deniedSteps, privateRead, untrustedIngested, stepKind, storeBuffer, committedStore>>

(* Approved gated step executes at most once, latches untrusted taint for external sinks, and commits to cm_log. *)
ExecuteApprovedEffect ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ NeedsApprovalAt(pc)
  /\ cm_log[pc] = "none"
  /\ pc \in approvedSteps
  /\ cm_log' = [cm_log EXCEPT ![pc] = "committed"]
  /\ applyCount' = [applyCount EXCEPT ![pc] = @ + 1]
  /\ untrustedIngested' =
       IF stepKind[pc] \in {"external_read_low_risk", "external_exfil_sink"}
       THEN TRUE
       ELSE untrustedIngested
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, pendingStep, approvedSteps, modifiedSteps, deniedSteps,
                 privateRead, stepKind, storeBuffer, committedStore>>

(* Denying pendingStep discards buffered store mutations, clears pendingStep, and terminates without applying. *)
DenyPendingApproval ==
  /\ phase = "paused_approval"
  /\ pendingStep \in Steps
  /\ deniedSteps' = deniedSteps \cup {pendingStep}
  /\ pendingStep' = 0
  /\ storeBuffer' = {}
  /\ phase' = "denied"
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, approvedSteps, modifiedSteps,
                 privateRead, untrustedIngested, stepKind, committedStore>>

(* Only successful completion atomically commits buffered store writes to committedStore. *)
Complete ==
  /\ phase \in {"running", "replaying"}
  /\ pc = MaxSteps + 1
  /\ pendingStep = 0
  /\ committedStore' = storeBuffer
  /\ storeBuffer' = {}
  /\ phase' = "completed"
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, pendingStep, approvedSteps, modifiedSteps,
                 deniedSteps, privateRead, untrustedIngested, stepKind>>

(* Crash recovery tears down any in-flight VM and clears pending approvals without committing storeBuffer. *)
CrashRecover ==
  /\ phase \in {"running", "paused_approval", "replaying"}
  /\ phase' = "interrupted"
  /\ pendingStep' = 0
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, approvedSteps, modifiedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind, storeBuffer, committedStore>>

(* Recovery replays from durable cm_log in a fresh VM epoch without re-applying committed steps. *)
ResumeAfterCrash ==
  /\ phase = "interrupted"
  /\ epoch < MaxEpochs
  /\ pendingStep = 0
  /\ epoch' = epoch + 1
  /\ pc' = 1
  /\ phase' = "replaying"
  /\ UNCHANGED <<cm_log, applyCount, pendingStep, approvedSteps, modifiedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind, storeBuffer, committedStore>>

Terminated ==
  /\ phase \in TerminalPhases
  /\ UNCHANGED vars

Next ==
  \/ Start
  \/ ExecuteLocalRead
  \/ ExecuteStoreWrite
  \/ ExecuteExternalReadLowRisk
  \/ PauseForApproval
  \/ ApproveAndBeginReplay
  \/ ApproveWithModification
  \/ ReplayLoggedStep
  \/ ResumeAfterReplay
  \/ ExecuteApprovedEffect
  \/ DenyPendingApproval
  \/ Complete
  \/ CrashRecover
  \/ ResumeAfterCrash
  \/ Terminated

Spec == Init /\ [][Next]_vars

TypeInvariant ==
  /\ phase \in Phases
  /\ epoch \in 0..MaxEpochs
  /\ pc \in 1..(MaxSteps + 1)
  /\ cm_log \in [Steps -> {"none", "committed"}]
  /\ applyCount \in [Steps -> 0..2]
  /\ pendingStep \in 0..MaxSteps
  /\ approvedSteps \subseteq Steps
  /\ modifiedSteps \subseteq approvedSteps
  /\ deniedSteps \subseteq Steps
  /\ approvedSteps \cap deniedSteps = {}
  /\ privateRead \in BOOLEAN
  /\ untrustedIngested \in BOOLEAN
  /\ stepKind \in [Steps -> StepKinds]
  /\ storeBuffer \subseteq Steps
  /\ committedStore \subseteq Steps

NoSideEffectBeforeApproval ==
  \A s \in Steps :
    (stepKind[s] \in {"local_mutating", "external_exfil_sink"} /\ applyCount[s] > 0) =>
      (s \in approvedSteps /\ s \notin deniedSteps)

AtMostOnceReplayApply ==
  \A s \in Steps : applyCount[s] <= 1

LogMatchesApplied ==
  \A s \in Steps : (cm_log[s] = "committed") <=> (applyCount[s] = 1)

CrashLeavesNoOrphanPending ==
  /\ (phase \in TerminalPhases) => (pendingStep = 0)
  /\ (phase = "paused_approval") <=> (pendingStep \in Steps)
  /\ (phase = "paused_approval") => (epoch < MaxEpochs)

NoDirtyStoreOnPauseOrDeny ==
  /\ (phase /= "completed") => (committedStore = {})
  /\ (phase \in {"denied", "failed"}) => (storeBuffer = {} /\ committedStore = {})
  /\ (phase = "completed") =>
       (committedStore = {s \in Steps : stepKind[s] = "store_write" /\ cm_log[s] = "committed"})

Invariants ==
  /\ TypeInvariant
  /\ NoSideEffectBeforeApproval
  /\ AtMostOnceReplayApply
  /\ LogMatchesApplied
  /\ CrashLeavesNoOrphanPending
  /\ NoDirtyStoreOnPauseOrDeny

NoSilentTaintDowngrade ==
  [][(privateRead => privateRead') /\ (untrustedIngested => untrustedIngested')]_vars

\* Test the flags before execution. A first external read may itself add untrusted input.
DualTaintRequiresPriorApproval ==
  [][\A s \in Steps :
       (privateRead /\ untrustedIngested /\ stepKind[s] = "external_read_low_risk"
        /\ applyCount'[s] > applyCount[s]) => s \in approvedSteps]_vars

LogNeverShrinks ==
  [][\A s \in Steps : (cm_log[s] = "committed") => (cm_log'[s] = "committed")]_vars

PendingClearedOnCrash ==
  [][(phase' = "interrupted") => (pendingStep' = 0)]_vars
====
