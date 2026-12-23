---- MODULE CodeModeApprovalReplay ----
\* Maps to: packages/coding-agent/src/sandbox/code-mode-executor.ts (QuickJsWasmCodeExecutor),
\*          packages/coding-agent/src/tools/code-program.ts (RunCodeProgram)
\*
\* Models stateless-per-call sandboxed Code-Mode execution with durable replay logging
\* (`cm_log`), approval pause/resume replay across fresh QuickJS-WASM incarnations,
\* monotonic IFC taint propagation, Lethal Trifecta blocking, and crash recovery.
EXTENDS Integers, TLC

CONSTANT MaxSteps, MaxEpochs

Steps == 1..MaxSteps
StepKinds == {"read_private", "read_external", "gated_effect"}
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
          approvedSteps, deniedSteps, privateRead, untrustedIngested, stepKind

vars == <<phase, epoch, pc, cm_log, applyCount, pendingStep,
          approvedSteps, deniedSteps, privateRead, untrustedIngested, stepKind>>

Init ==
  /\ phase = "idle"
  /\ epoch = 0
  /\ pc = 1
  /\ cm_log = [s \in Steps |-> "none"]
  /\ applyCount = [s \in Steps |-> 0]
  /\ pendingStep = 0
  /\ approvedSteps = {}
  /\ deniedSteps = {}
  /\ privateRead = FALSE
  /\ untrustedIngested = FALSE
  /\ stepKind \in [Steps -> StepKinds]

Start ==
  /\ phase = "idle"
  /\ epoch < MaxEpochs
  /\ phase' = "running"
  /\ epoch' = 1
  /\ pc' = 1
  /\ UNCHANGED <<cm_log, applyCount, pendingStep, approvedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind>>

(* Private local read sets privateRead monotonically and commits its result to cm_log. *)
ExecuteReadPrivate ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "read_private"
  /\ cm_log[pc] = "none"
  /\ cm_log' = [cm_log EXCEPT ![pc] = "committed"]
  /\ applyCount' = [applyCount EXCEPT ![pc] = @ + 1]
  /\ privateRead' = TRUE
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, pendingStep, approvedSteps, deniedSteps,
                 untrustedIngested, stepKind>>

(* Open-world external read is allowed while Lethal Trifecta is not both active. *)
ExecuteReadExternal ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "read_external"
  /\ cm_log[pc] = "none"
  /\ ~(privateRead /\ untrustedIngested)
  /\ cm_log' = [cm_log EXCEPT ![pc] = "committed"]
  /\ applyCount' = [applyCount EXCEPT ![pc] = @ + 1]
  /\ untrustedIngested' = TRUE
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, pendingStep, approvedSteps, deniedSteps,
                 privateRead, stepKind>>

(* In-sandbox Lethal Trifecta hard block: private data + untrusted external data blocks open-world RPC. *)
BlockLethalTrifecta ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "read_external"
  /\ cm_log[pc] = "none"
  /\ privateRead /\ untrustedIngested
  /\ phase' = "failed"
  /\ pendingStep' = 0
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, approvedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind>>

(* An unapproved gated step pauses execution, tears down the ephemeral VM, and records pendingStep. *)
PauseForApproval ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "gated_effect"
  /\ cm_log[pc] = "none"
  /\ pc \notin approvedSteps
  /\ pc \notin deniedSteps
  /\ pendingStep = 0
  /\ phase' = "paused_approval"
  /\ pendingStep' = pc
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, approvedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind>>

(* Approving pendingStep spins up a fresh stateless VM epoch and replays committed prefix from cm_log. *)
ApproveAndBeginReplay ==
  /\ phase = "paused_approval"
  /\ pendingStep \in Steps
  /\ epoch < MaxEpochs
  /\ approvedSteps' = approvedSteps \cup {pendingStep}
  /\ pendingStep' = 0
  /\ epoch' = epoch + 1
  /\ pc' = 1
  /\ phase' = "replaying"
  /\ UNCHANGED <<cm_log, applyCount, deniedSteps, privateRead, untrustedIngested, stepKind>>

(* Replay serves committed prefix outputs directly from cm_log without re-executing host side effects. *)
ReplayLoggedStep ==
  /\ phase = "replaying"
  /\ pc \in Steps
  /\ cm_log[pc] = "committed"
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, cm_log, applyCount, pendingStep, approvedSteps,
                 deniedSteps, privateRead, untrustedIngested, stepKind>>

(* Once replay reaches the first uncommitted step, live execution resumes in the new VM epoch. *)
ResumeAfterReplay ==
  /\ phase = "replaying"
  /\ pc \in Steps
  /\ cm_log[pc] = "none"
  /\ phase' = "running"
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, pendingStep, approvedSteps,
                 deniedSteps, privateRead, untrustedIngested, stepKind>>

(* Approved gated step executes at most once and commits to cm_log. *)
ExecuteApprovedEffect ==
  /\ phase = "running"
  /\ pc \in Steps
  /\ stepKind[pc] = "gated_effect"
  /\ cm_log[pc] = "none"
  /\ pc \in approvedSteps
  /\ cm_log' = [cm_log EXCEPT ![pc] = "committed"]
  /\ applyCount' = [applyCount EXCEPT ![pc] = @ + 1]
  /\ pc' = pc + 1
  /\ UNCHANGED <<phase, epoch, pendingStep, approvedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind>>

(* Denying pendingStep clears the pending marker and terminates without applying the effect. *)
DenyPendingApproval ==
  /\ phase = "paused_approval"
  /\ pendingStep \in Steps
  /\ deniedSteps' = deniedSteps \cup {pendingStep}
  /\ pendingStep' = 0
  /\ phase' = "denied"
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, approvedSteps,
                 privateRead, untrustedIngested, stepKind>>

Complete ==
  /\ phase \in {"running", "replaying"}
  /\ pc = MaxSteps + 1
  /\ pendingStep = 0
  /\ phase' = "completed"
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, pendingStep, approvedSteps,
                 deniedSteps, privateRead, untrustedIngested, stepKind>>

(* Crash recovery tears down any in-flight VM and clears pending approvals without downgrading taint. *)
CrashRecover ==
  /\ phase \in {"running", "paused_approval", "replaying"}
  /\ phase' = "interrupted"
  /\ pendingStep' = 0
  /\ UNCHANGED <<epoch, pc, cm_log, applyCount, approvedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind>>

(* Recovery may replay from durable cm_log in a fresh VM epoch without re-applying committed steps. *)
ResumeAfterCrash ==
  /\ phase = "interrupted"
  /\ epoch < MaxEpochs
  /\ pendingStep = 0
  /\ epoch' = epoch + 1
  /\ pc' = 1
  /\ phase' = "replaying"
  /\ UNCHANGED <<cm_log, applyCount, pendingStep, approvedSteps, deniedSteps,
                 privateRead, untrustedIngested, stepKind>>

Terminated ==
  /\ phase \in TerminalPhases
  /\ UNCHANGED vars

Next ==
  \/ Start
  \/ ExecuteReadPrivate
  \/ ExecuteReadExternal
  \/ BlockLethalTrifecta
  \/ PauseForApproval
  \/ ApproveAndBeginReplay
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
  /\ deniedSteps \subseteq Steps
  /\ approvedSteps \cap deniedSteps = {}
  /\ privateRead \in BOOLEAN
  /\ untrustedIngested \in BOOLEAN
  /\ stepKind \in [Steps -> StepKinds]

NoSideEffectBeforeApproval ==
  \A s \in Steps :
    (stepKind[s] = "gated_effect" /\ applyCount[s] > 0) =>
      (s \in approvedSteps /\ s \notin deniedSteps)

AtMostOnceReplayApply ==
  \A s \in Steps : applyCount[s] <= 1

LogMatchesApplied ==
  \A s \in Steps : (cm_log[s] = "committed") <=> (applyCount[s] = 1)

CrashLeavesNoOrphanPending ==
  /\ (phase \in TerminalPhases) => (pendingStep = 0)
  /\ (phase = "paused_approval") <=> (pendingStep \in Steps)

Invariants ==
  /\ TypeInvariant
  /\ NoSideEffectBeforeApproval
  /\ AtMostOnceReplayApply
  /\ LogMatchesApplied
  /\ CrashLeavesNoOrphanPending

NoSilentTaintDowngrade ==
  [][(privateRead => privateRead') /\ (untrustedIngested => untrustedIngested')]_vars

LogNeverShrinks ==
  [][\A s \in Steps : (cm_log[s] = "committed") => (cm_log'[s] = "committed")]_vars

PendingClearedOnCrash ==
  [][(phase' = "interrupted") => (pendingStep' = 0)]_vars
====
