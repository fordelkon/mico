---- MODULE GoalLifecycle ----
\* Maps to: src/main/ai/session/goal-runner/runner.ts (GoalRunner.runGoalStep)
EXTENDS Integers, TLC

CONSTANT MaxTurns, MaxSteps, MaxDuration, MaxConsecutiveFailures, MaxHitlWaitTicks

GoalStatuses == {
  "active",
  "verifying",
  "waiting_approval",
  "waiting_reconciliation",
  "hibernated",
  "paused",
  "completed",
  "failed",
  "cancelled"
}
TerminalOrPaused == {"paused", "completed", "failed", "cancelled"}

VARIABLES status, spentTurns, spentSteps, spentDuration,
          consecutiveFailures, hasUnknownOutcome, validReceipt,
          pendingApproval, hitlWaitTicks

vars == <<status, spentTurns, spentSteps, spentDuration,
          consecutiveFailures, hasUnknownOutcome, validReceipt,
          pendingApproval, hitlWaitTicks>>

BudgetExceeded ==
  \/ spentTurns >= MaxTurns
  \/ spentSteps >= MaxSteps
  \/ spentDuration >= MaxDuration
  \/ consecutiveFailures >= MaxConsecutiveFailures

Init ==
  /\ status = "active"
  /\ spentTurns = 0
  /\ spentSteps = 0
  /\ spentDuration = 0
  /\ consecutiveFailures = 0
  \* An earlier run in this session may still require reconciliation at admission.
  /\ hasUnknownOutcome \in BOOLEAN
  /\ validReceipt = FALSE
  /\ pendingApproval = FALSE
  /\ hitlWaitTicks = 0

(* Unknown-outcome barrier halts immediately before spending any budget. *)
UnknownOutcomeBarrier ==
  /\ status = "active"
  /\ hasUnknownOutcome
  /\ status' = "waiting_reconciliation"
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, hasUnknownOutcome, validReceipt,
                 pendingApproval, hitlWaitTicks>>

(* Pre-turn budget/stagnation check pauses before launching a new child turn. *)
PauseOnBudgetLimit ==
  /\ status = "active"
  /\ ~hasUnknownOutcome
  /\ BudgetExceeded
  /\ status' = "paused"
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, hasUnknownOutcome, validReceipt,
                 pendingApproval, hitlWaitTicks>>

(* Executes one bounded child turn (spending 1 or 2 steps within remaining step budget)
   that settles cleanly and enters deterministic verification. *)
RunTurnToVerify(stepCost) ==
  /\ stepCost \in {1, 2}
  /\ status = "active"
  /\ ~hasUnknownOutcome
  /\ ~BudgetExceeded
  /\ spentTurns + 1 <= MaxTurns
  /\ spentSteps + stepCost <= MaxSteps
  /\ spentDuration + 1 <= MaxDuration
  /\ status' = "verifying"
  /\ spentTurns' = spentTurns + 1
  /\ spentSteps' = spentSteps + stepCost
  /\ spentDuration' = spentDuration + 1
  /\ UNCHANGED <<consecutiveFailures, hasUnknownOutcome, validReceipt,
                 pendingApproval, hitlWaitTicks>>

(* Child turn pauses on a hibernating durable approval without tripping failure counters. *)
RunTurnWaitApproval(nextStatus) ==
  /\ nextStatus \in {"waiting_approval", "hibernated"}
  /\ status = "active"
  /\ ~hasUnknownOutcome
  /\ ~BudgetExceeded
  /\ spentTurns + 1 <= MaxTurns
  /\ spentSteps + 1 <= MaxSteps
  /\ spentDuration + 1 <= MaxDuration
  /\ status' = nextStatus
  /\ pendingApproval' = TRUE
  /\ spentTurns' = spentTurns + 1
  /\ spentSteps' = spentSteps + 1
  /\ spentDuration' = spentDuration + 1
  /\ UNCHANGED <<consecutiveFailures, hasUnknownOutcome, validReceipt, hitlWaitTicks>>

(* Child turn crashes/interrupts leaving an unknown side-effecting tool outcome. *)
RunTurnUnknownOutcome ==
  /\ status = "active"
  /\ ~hasUnknownOutcome
  /\ ~BudgetExceeded
  /\ spentTurns + 1 <= MaxTurns
  /\ spentSteps + 1 <= MaxSteps
  /\ spentDuration + 1 <= MaxDuration
  /\ status' = "waiting_reconciliation"
  /\ hasUnknownOutcome' = TRUE
  /\ spentTurns' = spentTurns + 1
  /\ spentSteps' = spentSteps + 1
  /\ spentDuration' = spentDuration + 1
  /\ UNCHANGED <<consecutiveFailures, validReceipt, pendingApproval, hitlWaitTicks>>

(* HITL approval wait elapses without accruing active wall-clock budget. *)
HitlWaitTick ==
  /\ status \in {"waiting_approval", "hibernated"}
  /\ pendingApproval
  /\ hitlWaitTicks < MaxHitlWaitTicks
  /\ hitlWaitTicks' = hitlWaitTicks + 1
  /\ UNCHANGED <<status, spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, hasUnknownOutcome, validReceipt, pendingApproval>>

(* Approved wake resumes goal to active only when no unknown outcome exists. *)
ApproveAndResume ==
  /\ status \in {"waiting_approval", "hibernated"}
  /\ pendingApproval
  /\ ~hasUnknownOutcome
  /\ status' = "active"
  /\ pendingApproval' = FALSE
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, hasUnknownOutcome, validReceipt, hitlWaitTicks>>

(* Rejected, expired, or drift-invalidated approval pauses the goal cleanly. *)
ApprovalRefusedPause ==
  /\ status \in {"waiting_approval", "hibernated"}
  /\ pendingApproval
  /\ status' = "paused"
  /\ pendingApproval' = FALSE
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, hasUnknownOutcome, validReceipt, hitlWaitTicks>>

(* Operator reconciles unknown tool outcomes, clearing the barrier before resuming. *)
ReconcileUnknownOutcome ==
  /\ status = "waiting_reconciliation"
  /\ hasUnknownOutcome
  /\ hasUnknownOutcome' = FALSE
  /\ status' = "active"
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, validReceipt, pendingApproval, hitlWaitTicks>>

(* Deterministic verification passes and seals a verified RuntimeVerdictReceipt. *)
VerifyPassSealReceipt ==
  /\ status = "verifying"
  /\ ~hasUnknownOutcome
  /\ validReceipt' = TRUE
  /\ consecutiveFailures' = 0
  /\ status' = "completed"
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 hasUnknownOutcome, pendingApproval, hitlWaitTicks>>

(* Deterministic verification fails; increments consecutive failures and pauses on stagnation or budget exhaustion. *)
VerifyFail ==
  /\ status = "verifying"
  /\ ~hasUnknownOutcome
  /\ LET nextFailures == consecutiveFailures + 1
         shouldPause ==
           \/ nextFailures >= MaxConsecutiveFailures
           \/ spentTurns >= MaxTurns
           \/ spentSteps >= MaxSteps
           \/ spentDuration >= MaxDuration
     IN
       /\ consecutiveFailures' = nextFailures
       /\ status' = IF shouldPause THEN "paused" ELSE "active"
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 hasUnknownOutcome, validReceipt, pendingApproval, hitlWaitTicks>>

(* Non-retryable fatal failure transitions the goal to failed. *)
FailUnrecoverable ==
  /\ status \in {"active", "verifying"}
  /\ ~hasUnknownOutcome
  /\ status' = "failed"
  /\ pendingApproval' = FALSE
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, hasUnknownOutcome, validReceipt, hitlWaitTicks>>

(* Explicit operator cancellation transitions any non-terminal goal to cancelled. *)
CancelGoal ==
  /\ status \notin {"completed", "failed", "cancelled"}
  /\ status' = "cancelled"
  /\ pendingApproval' = FALSE
  /\ UNCHANGED <<spentTurns, spentSteps, spentDuration,
                 consecutiveFailures, hasUnknownOutcome, validReceipt, hitlWaitTicks>>

ProgressAction ==
  \/ UnknownOutcomeBarrier
  \/ PauseOnBudgetLimit
  \/ \E stepCost \in {1, 2} : RunTurnToVerify(stepCost)
  \/ RunTurnWaitApproval("waiting_approval")
  \/ RunTurnWaitApproval("hibernated")
  \/ RunTurnUnknownOutcome
  \/ ApproveAndResume
  \/ ApprovalRefusedPause
  \/ ReconcileUnknownOutcome
  \/ VerifyPassSealReceipt
  \/ VerifyFail
  \/ FailUnrecoverable
  \/ CancelGoal

Terminated ==
  /\ status \in TerminalOrPaused
  /\ UNCHANGED vars

Next ==
  \/ HitlWaitTick
  \/ ProgressAction
  \/ Terminated

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeInvariant ==
  /\ status \in GoalStatuses
  /\ spentTurns \in 0..MaxTurns
  /\ spentSteps \in 0..MaxSteps
  /\ spentDuration \in 0..MaxDuration
  /\ consecutiveFailures \in 0..MaxConsecutiveFailures
  /\ hasUnknownOutcome \in BOOLEAN
  /\ validReceipt \in BOOLEAN
  /\ pendingApproval \in BOOLEAN
  /\ hitlWaitTicks \in 0..MaxHitlWaitTicks

(* Goal cannot enter verifying or completed while any unknown tool outcome exists. *)
NoUnknownOutcomeDuringVerifyOrComplete ==
  hasUnknownOutcome => (status \notin {"verifying", "completed"})

(* Goal can NEVER complete without a valid sealed RuntimeVerdictReceipt. *)
NoCompleteWithoutValidReceipt ==
  (status = "completed") => validReceipt

(* Reaching the stagnation threshold strictly pauses (or cancels) the goal; no further attempt runs. *)
StagnationTriggersPause ==
  (consecutiveFailures >= MaxConsecutiveFailures) => (status \in {"paused", "cancelled"})

Invariants ==
  /\ TypeInvariant
  /\ NoUnknownOutcomeDuringVerifyOrComplete
  /\ NoCompleteWithoutValidReceipt
  /\ StagnationTriggersPause

(* An existing barrier costs nothing, including the step that clears it. A child
   discovering a new unknown outcome has already spent its turn. *)
UnknownOutcomeAccounting ==
  [][(/\ hasUnknownOutcome =>
           (/\ UNCHANGED <<spentTurns, spentSteps, spentDuration, consecutiveFailures>>
            /\ (hasUnknownOutcome' => status' \in {"waiting_reconciliation", "cancelled"})
            /\ (~hasUnknownOutcome' => status = "waiting_reconciliation"))
      /\ (~hasUnknownOutcome /\ hasUnknownOutcome') =>
           (status' = "waiting_reconciliation" /\ spentTurns' = spentTurns + 1))]_vars

(* Waiting on HITL approval never consumes active wall-clock budget. *)
HitlWaitExcludedFromWallClock ==
  [][(status \in {"waiting_approval", "hibernated"}) => spentDuration' = spentDuration]_vars

(* Terminal/paused reachability: every fair execution reaches paused, completed, failed, or cancelled. *)
EventuallyReachesTerminalOrPaused ==
  <>(status \in TerminalOrPaused)
====
