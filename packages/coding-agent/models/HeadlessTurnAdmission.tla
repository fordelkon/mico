---- MODULE HeadlessTurnAdmission ----
\* Maps to AgentSession.prompt, abort and steer in src/runtime/agent-session.ts.
\* A request can be cancelled before the initial store flush returns or while
\* admission awaits agent_start. SteeringQueue checks FIFO within the journal.
EXTENDS Integers, FiniteSets

CONSTANTS MaxTurns, MaxUpdates
Turns == 1..MaxTurns
UpdateIds == Turns \X (1..(MaxUpdates + 1))

VARIABLES turn, phase, abortRequested, cancelledBeforeStart, started, dispatched,
          submitted, buffered, delivered, rejected
vars == <<turn, phase, abortRequested, cancelledBeforeStart, started, dispatched,
          submitted, buffered, delivered, rejected>>

Init ==
  /\ turn = 1
  /\ phase = "flushing"
  /\ abortRequested = FALSE
  /\ cancelledBeforeStart = {}
  /\ started = {}
  /\ dispatched = {}
  /\ submitted = 0
  /\ buffered = {}
  /\ delivered = {}
  /\ rejected = {}

(* abort() and an external signal share the prompt's cancellation latch. *)
Cancel ==
  /\ phase # "settled"
  /\ ~abortRequested
  /\ abortRequested' = TRUE
  /\ cancelledBeforeStart' = IF phase = "flushing"
                             THEN cancelledBeforeStart \cup {turn}
                             ELSE cancelledBeforeStart
  /\ buffered' = {}
  /\ UNCHANGED <<turn, phase, started, dispatched, submitted, delivered, rejected>>

Steer ==
  /\ phase # "settled"
  /\ ~abortRequested
  /\ submitted < MaxUpdates + 1
  /\ submitted' = submitted + 1
  /\ LET update == <<turn, submitted + 1>>
         full == Cardinality(buffered \cup delivered) >= MaxUpdates
     IN IF full
        THEN /\ rejected' = rejected \cup {update}
             /\ UNCHANGED <<buffered, delivered>>
        ELSE /\ rejected' = rejected
             /\ IF phase = "running"
                THEN /\ delivered' = delivered \cup {update}
                     /\ UNCHANGED buffered
                ELSE /\ buffered' = buffered \cup {update}
                     /\ UNCHANGED delivered
  /\ UNCHANGED <<turn, phase, abortRequested, cancelledBeforeStart, started, dispatched>>

FlushReturned ==
  /\ phase = "flushing"
  /\ ~abortRequested
  /\ phase' = "admitting"
  /\ started' = started \cup {turn}
  /\ UNCHANGED <<turn, abortRequested, cancelledBeforeStart, dispatched,
                 submitted, buffered, delivered, rejected>>

AgentStart ==
  /\ phase = "admitting"
  /\ ~abortRequested
  /\ phase' = "running"
  /\ dispatched' = dispatched \cup {turn}
  /\ delivered' = buffered
  /\ buffered' = {}
  /\ UNCHANGED <<turn, abortRequested, cancelledBeforeStart, started, submitted, rejected>>

Settle ==
  /\ phase # "settled"
  /\ abortRequested \/ phase = "running"
  /\ phase' = "settled"
  /\ buffered' = {}
  /\ UNCHANGED <<turn, abortRequested, cancelledBeforeStart, started, dispatched,
                 submitted, delivered, rejected>>

NextPrompt ==
  /\ phase = "settled"
  /\ turn < MaxTurns
  /\ turn' = turn + 1
  /\ phase' = "flushing"
  /\ abortRequested' = FALSE
  /\ submitted' = 0
  /\ delivered' = {}
  /\ UNCHANGED <<buffered, cancelledBeforeStart, started, dispatched, rejected>>

Progress == FlushReturned \/ AgentStart \/ Settle \/ NextPrompt
Done == phase = "settled" /\ turn = MaxTurns
Next == Cancel \/ Steer \/ Progress \/ (Done /\ UNCHANGED vars)

(* Assumes flush, admission, provider and cancellation eventually settle. *)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

Invariants ==
  /\ turn \in Turns
  /\ phase \in {"flushing", "admitting", "running", "settled"}
  /\ dispatched \subseteq started
  /\ started \subseteq Turns
  /\ cancelledBeforeStart \cap started = {}
  /\ buffered \cup delivered \cup rejected \subseteq UpdateIds
  /\ Cardinality(buffered \cup delivered) <= MaxUpdates
  /\ \A update \in buffered \cup delivered : update[1] = turn
  /\ (buffered \cup delivered) \cap rejected = {}
  /\ (phase \in {"running", "settled"}) => buffered = {}
  /\ (phase = "settled" /\ ~abortRequested) => turn \in dispatched
  /\ ~abortRequested => \A i \in 1..submitted :
       IF i <= MaxUpdates THEN <<turn, i>> \in buffered \cup delivered
       ELSE <<turn, i>> \in rejected

NoDispatchAfterCancel ==
  [][abortRequested => UNCHANGED <<started, dispatched>>]_vars

FreshPromptClearsCancel ==
  [][(turn' # turn) => ~abortRequested']_vars

EventuallySettled == <>Done
====
