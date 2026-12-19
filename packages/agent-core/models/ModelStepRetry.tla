---- MODULE ModelStepRetry ----
EXTENDS Integers, TLC

CONSTANT MaxAttempts, MaxRetryAfterMs

VARIABLES attemptsStarted, retries, inFlight, waiting, observed,
          aborted, settled, retryAfterMs
vars == <<attemptsStarted, retries, inFlight, waiting, observed,
          aborted, settled, retryAfterMs>>

Init ==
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
  /\ attemptsStarted < MaxAttempts
  /\ attemptsStarted' = attemptsStarted + 1
  /\ inFlight' = TRUE
  /\ observed' = FALSE
  /\ UNCHANGED <<retries, waiting, aborted, settled, retryAfterMs>>

ObserveChunk ==
  /\ inFlight
  /\ ~aborted
  /\ observed' = TRUE
  /\ UNCHANGED <<attemptsStarted, retries, inFlight, waiting,
                 aborted, settled, retryAfterMs>>

RetryWithinCeiling ==
  /\ inFlight
  /\ ~observed
  /\ ~aborted
  /\ retries < MaxAttempts - 1
  /\ inFlight' = FALSE
  /\ waiting' = TRUE
  /\ retries' = retries + 1
  /\ retryAfterMs' = MaxRetryAfterMs
  /\ UNCHANGED <<attemptsStarted, observed, aborted, settled>>

RetryOverCeiling ==
  /\ inFlight
  /\ ~observed
  /\ ~aborted
  /\ inFlight' = FALSE
  /\ settled' = TRUE
  /\ retryAfterMs' = MaxRetryAfterMs + 1
  /\ UNCHANGED <<attemptsStarted, retries, waiting, observed, aborted>>

CompleteRequest ==
  /\ inFlight
  /\ ~aborted
  /\ inFlight' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<attemptsStarted, retries, waiting, observed,
                 aborted, retryAfterMs>>

AbortRequest ==
  /\ ~aborted
  /\ aborted' = TRUE
  /\ inFlight' = FALSE
  /\ waiting' = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<attemptsStarted, retries, observed, retryAfterMs>>

FinishBackoff ==
  /\ waiting
  /\ ~aborted
  /\ waiting' = FALSE
  /\ UNCHANGED <<attemptsStarted, retries, inFlight, observed,
                 aborted, settled, retryAfterMs>>

Noop == UNCHANGED vars
Next == StartRequest \/ ObserveChunk \/ RetryWithinCeiling \/ RetryOverCeiling \/
        CompleteRequest \/ AbortRequest \/ FinishBackoff \/ Noop
Spec == Init /\ [][Next]_vars

AttemptBudgetInvariant ==
  /\ attemptsStarted >= 0
  /\ attemptsStarted <= MaxAttempts
  /\ retries <= attemptsStarted

PhaseInvariant == ~(inFlight /\ waiting)
TerminalInvariant == ~settled \/ (~inFlight /\ ~waiting)
RetryCeilingInvariant == ~waiting \/ retryAfterMs <= MaxRetryAfterMs

Invariants ==
  /\ AttemptBudgetInvariant
  /\ PhaseInvariant
  /\ TerminalInvariant
  /\ RetryCeilingInvariant
====
