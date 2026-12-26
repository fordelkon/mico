---- MODULE FollowUpRendererSync ----
\* follow-up-queue.ts and chat-session-factory.ts. Start just after dispatch of A.
\* One optional add of B can race host admission and delivery of the terminal event.
\* The host serializes writes. Replies to the renderer may be delayed after a write.
EXTENDS Sequences, TLC

VARIABLES host, items, admission, stream, paused, io, reply, needsRefresh, added
vars == <<host, items, admission, stream, paused, io, reply, needsRefresh, added>>

Init ==
  /\ host = <<"A">>
  /\ items = <<>>
  /\ admission = "pending"
  /\ stream = "sending"
  /\ paused = FALSE
  /\ io = "idle"
  /\ reply = <<>>
  /\ needsRefresh = FALSE
  /\ added = FALSE

Decide(outcome) ==
  /\ admission = "pending"
  /\ admission' = outcome
  /\ host' = IF outcome = "commit" THEN Tail(host) ELSE host
  /\ UNCHANGED <<items, stream, paused, io, reply, needsRefresh, added>>

StartAdd ==
  /\ stream = "sending"
  /\ io = "idle"
  /\ ~added
  /\ io' = "saving"
  /\ UNCHANGED <<host, items, admission, stream, paused, reply, needsRefresh, added>>

Save ==
  /\ io = "saving"
  /\ added' = TRUE
  /\ host' = Append(host, "B")
  /\ reply' = host'
  /\ io' = "reply"
  /\ UNCHANGED <<items, admission, stream, paused, needsRefresh>>

ReceiveAdd ==
  /\ io = "reply"
  \* update captures the sending ID at request time, even if the stream has since closed.
  /\ items' = IF Head(reply) = "A" THEN Tail(reply) ELSE reply
  /\ reply' = <<>>
  /\ io' = IF needsRefresh THEN "listing" ELSE "idle"
  /\ needsRefresh' = FALSE
  /\ UNCHANGED <<host, admission, stream, paused, added>>

Interrupt ==
  /\ stream = "sending"
  /\ admission # "pending"
  /\ stream' = "interrupted"
  /\ paused' = TRUE
  /\ needsRefresh' = (io # "idle")
  /\ io' = IF io = "idle" THEN "listing" ELSE io
  /\ UNCHANGED <<host, items, admission, reply, added>>

Finish ==
  /\ stream = "sending"
  /\ admission = "commit"
  /\ stream' = "finished"
  /\ UNCHANGED <<host, items, admission, paused, io, reply, needsRefresh, added>>

Refresh ==
  /\ io = "listing"
  /\ items' = host
  /\ io' = "idle"
  /\ UNCHANGED <<host, admission, stream, paused, reply, needsRefresh, added>>

Settled == stream # "sending" /\ io = "idle"

Progress ==
  \/ Decide("commit")
  \/ Decide("rollback")
  \/ StartAdd
  \/ Save
  \/ ReceiveAdd
  \/ Interrupt
  \/ Finish
  \/ Refresh

Next == Progress \/ (Settled /\ UNCHANGED vars)
\* In this bounded exchange the host eventually settles and all IPC requests succeed.
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

Expected ==
  (IF admission = "rollback" THEN <<"A">> ELSE <<>>) \o
  (IF added THEN <<"B">> ELSE <<>>)

OrderedOnce == items \in {<<>>, <<"A">>, <<"B">>, <<"A", "B">>}
NoEcho == (stream = "sending" \/ admission = "commit") => items \in {<<>>, <<"B">>}
InterruptPauses == (stream = "interrupted") => paused
SavedTailPresent == (added /\ io # "reply") => items \in {<<"B">>, <<"A", "B">>}
RecoveredQueue == Settled => (items = Expected /\ items = host)

EventuallySynced == <>(Settled /\ items = host)
====
