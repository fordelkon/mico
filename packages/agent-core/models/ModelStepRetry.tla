---- MODULE ModelStepRetry ----
\* Maps to: packages/agent-core/src/loop/model-step-retry.ts (ModelStepRetry.stream),
\*          packages/agent-core/src/loop/model-loop.ts (runModelLoop)
EXTENDS Integers, TLC

CONSTANT MaxSteps, MaxAttempts, MaxRetryAfterMs

VARIABLES step, attemptsStarted, retries, inFlight, waiting, observed,
          aborted, settled, retryAfterMs
vars == <<step, attemptsStarted, retries, inFlight, waiting, observed,
          aborted, settled, retryAfterMs>>

DelayValues == 0..(MaxRetryAfterMs + 1)

Init ==
  /\ step = 1
  /\ attemptsStarted = 0
  /\ retries = 0
  /\ inFlight = FALSE
  /\ waiting = FALSE
  /\ observed = FALSE
  /\ aborted = FALSE
  /\ settled = FALSE
  /\ retryAfterMs = 0

StartRequest ==
  /\ ~aborted
  /\ ~settled
  /\ ~waiting
  /\ ~inFlight
  /\ attemptsStarted < step + retries
  /\ attemptsStarted' = attemptsStarted + 1
  /\ inFlight' = TRUE
  /\ observed' = FALSE
  /\ UNCHANGED <<step, retries, waiting, aborted, settled, retryAfterMs>>

ObserveChunk ==
  /\ inFlight
  /\ ~observed
  /\ ~aborted
  /\ observed' = TRUE
  /\ UNCHANGED <<step, attemptsStarted, retries, inFlight, waiting,
                 aborted, settled, retryAfterMs>>

RetryWithinCeiling(delay) ==
  /\ delay \in 0..MaxRetryAfterMs
  /\ inFlight
  /\ ~observed
  /\ ~aborted
  /\ retries < MaxAttempts - 1
  /\ inFlight' = FALSE
  /\ waiting' = TRUE
  /\ retries' = retries + 1
  /\ retryAfterMs' = delay
  /\ UNCHANGED <<step, attemptsStarted, observed, aborted, settled>>

FailOverCeiling(delay) ==
  /\ delay \in DelayValues
  /\ delay > MaxRetryAfterMs
  /\ inFlight
  /\ ~observed
  /\ ~aborted
  /\ inFlight' = FALSE
  /\ settled' = TRUE
  /\ retryAfterMs' = delay
  /\ UNCHANGED <<step, attemptsStarted, retries, waiting, observed, aborted>>

FailRetryExhausted ==
  /\ inFlight
  /\ ~observed
  /\ ~aborted
  /\ retries = MaxAttempts - 1
  /\ inFlight' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<step, attemptsStarted, retries, waiting, observed,
                 aborted, retryAfterMs>>

FailAfterObserved ==
  /\ inFlight
  /\ observed
  /\ ~aborted
  /\ inFlight' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<step, attemptsStarted, retries, waiting, observed,
                 aborted, retryAfterMs>>

FailNonRetryable ==
  /\ inFlight
  /\ ~aborted
  /\ inFlight' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<step, attemptsStarted, retries, waiting, observed,
                 aborted, retryAfterMs>>

AdvanceStep ==
  /\ inFlight
  /\ ~aborted
  /\ step < MaxSteps
  /\ step' = step + 1
  /\ inFlight' = FALSE
  /\ observed' = FALSE
  /\ UNCHANGED <<attemptsStarted, retries, waiting, aborted, settled, retryAfterMs>>

CompleteTurn ==
  /\ inFlight
  /\ ~aborted
  /\ inFlight' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<step, attemptsStarted, retries, waiting, observed,
                 aborted, retryAfterMs>>

AbortRequest ==
  /\ ~settled
  /\ ~aborted
  /\ aborted' = TRUE
  /\ inFlight' = FALSE
  /\ waiting' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<step, attemptsStarted, retries, observed, retryAfterMs>>

FinishBackoff ==
  /\ waiting
  /\ ~aborted
  /\ waiting' = FALSE
  /\ UNCHANGED <<step, attemptsStarted, retries, inFlight, observed,
                 aborted, settled, retryAfterMs>>

NextNoStutter ==
  \/ StartRequest
  \/ ObserveChunk
  \/ (\E delay \in 0..MaxRetryAfterMs : RetryWithinCeiling(delay))
  \/ (\E delay \in DelayValues : FailOverCeiling(delay))
  \/ FailRetryExhausted
  \/ FailAfterObserved
  \/ FailNonRetryable
  \/ AdvanceStep
  \/ CompleteTurn
  \/ AbortRequest
  \/ FinishBackoff

Terminated ==
  /\ settled
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Spec == Init /\ [][Next]_vars /\ WF_vars(NextNoStutter)

AttemptBudgetInvariant ==
  /\ step \in 1..MaxSteps
  /\ attemptsStarted \in 0..(MaxSteps + MaxAttempts - 1)
  /\ retries \in 0..(MaxAttempts - 1)
  /\ retries <= attemptsStarted
  /\ attemptsStarted <= step + retries

PhaseInvariant == ~(inFlight /\ waiting)
TerminalInvariant == settled => (~inFlight /\ ~waiting)
RetryCeilingInvariant == waiting => retryAfterMs <= MaxRetryAfterMs
AbortImpliesSettled == aborted => settled

Invariants ==
  /\ AttemptBudgetInvariant
  /\ PhaseInvariant
  /\ TerminalInvariant
  /\ RetryCeilingInvariant
  /\ AbortImpliesSettled

NoRetryAfterOutput == [][observed /\ inFlight => ~waiting']_vars
AbortTerminal == [][aborted => aborted' /\ ~inFlight' /\ ~waiting']_vars
RetryMonotone == [][retries' >= retries]_vars
EventuallySettled == <>settled
====
