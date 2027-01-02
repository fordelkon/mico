---- MODULE ApprovalSenderLifecycle ----
\* Maps to: src/main/ai/session/governance/approvals.ts (ToolApprovals.request, respond),
\*          src/main/ipc/transport/renderer-sender-gate.ts (RendererSenderGate.connectTurn, trackSender),
\*          packages/coding-agent/src/runtime/turn/active-turn.ts (ActiveTurn),
\*          packages/coding-agent/src/runtime/turn/executor.ts (TurnExecutor),
\*          src/renderer/services/ai-transport/electron-chat-transport.ts (ElectronChatTransport)
EXTENDS Integers, TLC

Windows == {"w1", "w2"}
NoWindow == "none"
TurnPhases == {"idle", "running", "post_commit", "done"}
TerminalTypes == {"none", "finish", "error", "cancelled"}
JournalOutcomes == {"none", "completed", "failed", "cancelled"}
ApprovalDecisions == {"none", "approved", "denied", "cancelled", "emit_failed"}

VARIABLES senderAlive, turnPhase, aborted, settled, terminalType, terminalCount,
          journalOutcome, approvalPending, approvalOwner, approvalDecision, toolExecuted

vars == <<senderAlive, turnPhase, aborted, settled, terminalType, terminalCount,
          journalOutcome, approvalPending, approvalOwner, approvalDecision, toolExecuted>>

WindowState(w) ==
  <<senderAlive[w], turnPhase[w], aborted[w], settled[w], terminalType[w], terminalCount[w],
    journalOutcome[w], approvalPending[w], approvalOwner[w], approvalDecision[w], toolExecuted[w]>>

Init ==
  /\ senderAlive = [w \in Windows |-> TRUE]
  /\ turnPhase = [w \in Windows |-> "idle"]
  /\ aborted = [w \in Windows |-> FALSE]
  /\ settled = [w \in Windows |-> FALSE]
  /\ terminalType = [w \in Windows |-> "none"]
  /\ terminalCount = [w \in Windows |-> 0]
  /\ journalOutcome = [w \in Windows |-> "none"]
  /\ approvalPending = [w \in Windows |-> FALSE]
  /\ approvalOwner = [w \in Windows |-> NoWindow]
  /\ approvalDecision = [w \in Windows |-> "none"]
  /\ toolExecuted = [w \in Windows |-> FALSE]

StartTurn(w) ==
  /\ senderAlive[w]
  /\ turnPhase[w] = "idle"
  /\ turnPhase' = [turnPhase EXCEPT ![w] = "running"]
  /\ UNCHANGED <<senderAlive, aborted, settled, terminalType, terminalCount,
                 journalOutcome, approvalPending, approvalOwner, approvalDecision, toolExecuted>>

(* ToolApprovals.request emits pending prompt to owning window w. *)
RequestApproval(w) ==
  /\ senderAlive[w]
  /\ turnPhase[w] = "running"
  /\ ~aborted[w]
  /\ ~approvalPending[w]
  /\ approvalDecision[w] = "none"
  /\ approvalPending' = [approvalPending EXCEPT ![w] = TRUE]
  /\ approvalOwner' = [approvalOwner EXCEPT ![w] = w]
  /\ UNCHANGED <<senderAlive, turnPhase, aborted, settled, terminalType, terminalCount,
                 journalOutcome, approvalDecision, toolExecuted>>

(* Emit throws during ToolApprovals.request: deletes #pending immediately, rejects fail-closed,
   and RendererSenderGate aborts window w's turn without touching other windows. *)
RequestApprovalEmitFail(w) ==
  /\ turnPhase[w] = "running"
  /\ ~aborted[w]
  /\ ~settled[w]
  /\ ~approvalPending[w]
  /\ approvalDecision[w] = "none"
  /\ approvalDecision' = [approvalDecision EXCEPT ![w] = "emit_failed"]
  /\ aborted' = [aborted EXCEPT ![w] = TRUE]
  /\ terminalType' =
       IF terminalType[w] = "none"
       THEN [terminalType EXCEPT ![w] = "cancelled"]
       ELSE terminalType
  /\ terminalCount' =
       IF terminalType[w] = "none"
       THEN [terminalCount EXCEPT ![w] = @ + 1]
       ELSE terminalCount
  /\ UNCHANGED <<senderAlive, turnPhase, settled, journalOutcome,
                 approvalPending, approvalOwner, toolExecuted>>

(* Only the owning window may resolve a pending approval. *)
RespondApproval(caller, target, decision) ==
  /\ caller \in Windows
  /\ target \in Windows
  /\ caller = target
  /\ decision \in {"approved", "denied"}
  /\ senderAlive[target]
  /\ approvalPending[target]
  /\ approvalOwner[target] = caller
  /\ ~aborted[target]
  /\ approvalPending' = [approvalPending EXCEPT ![target] = FALSE]
  /\ approvalOwner' = [approvalOwner EXCEPT ![target] = NoWindow]
  /\ approvalDecision' = [approvalDecision EXCEPT ![target] = decision]
  /\ UNCHANGED <<senderAlive, turnPhase, aborted, settled, terminalType, terminalCount,
                 journalOutcome, toolExecuted>>

(* Emit throws while delivering an approval decision: removes #pending, rejects fail-closed,
   and aborts the owning window's turn without executing the tool. *)
RespondApprovalEmitFail(w) ==
  /\ approvalPending[w]
  /\ approvalOwner[w] = w
  /\ ~aborted[w]
  /\ ~settled[w]
  /\ approvalPending' = [approvalPending EXCEPT ![w] = FALSE]
  /\ approvalOwner' = [approvalOwner EXCEPT ![w] = NoWindow]
  /\ approvalDecision' = [approvalDecision EXCEPT ![w] = "emit_failed"]
  /\ aborted' = [aborted EXCEPT ![w] = TRUE]
  /\ terminalType' =
       IF terminalType[w] = "none"
       THEN [terminalType EXCEPT ![w] = "cancelled"]
       ELSE terminalType
  /\ terminalCount' =
       IF terminalType[w] = "none"
       THEN [terminalCount EXCEPT ![w] = @ + 1]
       ELSE terminalCount
  /\ UNCHANGED <<senderAlive, turnPhase, settled, journalOutcome, toolExecuted>>

ExecuteApprovedTool(w) ==
  /\ turnPhase[w] = "running"
  /\ ~aborted[w]
  /\ ~approvalPending[w]
  /\ approvalDecision[w] = "approved"
  /\ ~toolExecuted[w]
  /\ toolExecuted' = [toolExecuted EXCEPT ![w] = TRUE]
  /\ UNCHANGED <<senderAlive, turnPhase, aborted, settled, terminalType, terminalCount,
                 journalOutcome, approvalPending, approvalOwner, approvalDecision>>

(* ActiveTurn.complete() commits durable outcome and sets settled = TRUE before async afterTurn. *)
CommitComplete(w) ==
  /\ turnPhase[w] = "running"
  /\ ~aborted[w]
  /\ ~approvalPending[w]
  /\ ~settled[w]
  /\ journalOutcome' = [journalOutcome EXCEPT ![w] = "completed"]
  /\ settled' = [settled EXCEPT ![w] = TRUE]
  /\ turnPhase' = [turnPhase EXCEPT ![w] = "post_commit"]
  /\ UNCHANGED <<senderAlive, aborted, terminalType, terminalCount,
                 approvalPending, approvalOwner, approvalDecision, toolExecuted>>

(* ActiveTurn.fail() commits durable failure and sets settled = TRUE before async afterTurn. *)
CommitFail(w) ==
  /\ turnPhase[w] = "running"
  /\ ~aborted[w]
  /\ ~approvalPending[w]
  /\ ~settled[w]
  /\ journalOutcome' = [journalOutcome EXCEPT ![w] = "failed"]
  /\ settled' = [settled EXCEPT ![w] = TRUE]
  /\ turnPhase' = [turnPhase EXCEPT ![w] = "post_commit"]
  /\ UNCHANGED <<senderAlive, aborted, terminalType, terminalCount,
                 approvalPending, approvalOwner, approvalDecision, toolExecuted>>

(* After async afterTurn completes, emitTerminal emits finish/error exactly once. *)
FinishAfterTurn(w) ==
  /\ turnPhase[w] = "post_commit"
  /\ LET nextTerminal == IF journalOutcome[w] = "completed" THEN "finish" ELSE "error"
     IN
       /\ terminalType' =
            IF terminalType[w] = "none"
            THEN [terminalType EXCEPT ![w] = nextTerminal]
            ELSE terminalType
       /\ terminalCount' =
            IF terminalType[w] = "none"
            THEN [terminalCount EXCEPT ![w] = @ + 1]
            ELSE terminalCount
       /\ turnPhase' = [turnPhase EXCEPT ![w] = "done"]
  /\ UNCHANGED <<senderAlive, aborted, settled, journalOutcome,
                 approvalPending, approvalOwner, approvalDecision, toolExecuted>>

(* ActiveTurn.cancel() only fires while ~settled /\ ~aborted; synchronously clears #pending
   and emits the single cancelled terminal event. *)
CancelTurn(w) ==
  /\ turnPhase[w] = "running"
  /\ ~settled[w]
  /\ ~aborted[w]
  /\ aborted' = [aborted EXCEPT ![w] = TRUE]
  /\ approvalPending' = [approvalPending EXCEPT ![w] = FALSE]
  /\ approvalOwner' = [approvalOwner EXCEPT ![w] = NoWindow]
  /\ approvalDecision' =
       IF approvalPending[w]
       THEN [approvalDecision EXCEPT ![w] = "cancelled"]
       ELSE approvalDecision
  /\ terminalType' =
       IF terminalType[w] = "none"
       THEN [terminalType EXCEPT ![w] = "cancelled"]
       ELSE terminalType
  /\ terminalCount' =
       IF terminalType[w] = "none"
       THEN [terminalCount EXCEPT ![w] = @ + 1]
       ELSE terminalCount
  /\ UNCHANGED <<senderAlive, turnPhase, settled, journalOutcome, toolExecuted>>

(* ActiveTurn.settleCancellation() persists cancelled outcome in TurnExecutor finally block. *)
SettleCancellation(w) ==
  /\ turnPhase[w] = "running"
  /\ aborted[w]
  /\ ~approvalPending[w]
  /\ journalOutcome' = [journalOutcome EXCEPT ![w] = "cancelled"]
  /\ settled' = [settled EXCEPT ![w] = TRUE]
  /\ turnPhase' = [turnPhase EXCEPT ![w] = "done"]
  /\ UNCHANGED <<senderAlive, aborted, terminalType, terminalCount,
                 approvalPending, approvalOwner, approvalDecision, toolExecuted>>

(* RendererSenderGate teardown (crash, cross-doc nav, destroy) aborts only window w's turns.
   If window w is already settled (e.g. in post_commit), ActiveTurn.cancel() is a no-op. *)
SenderTeardown(w) ==
  /\ senderAlive[w]
  /\ senderAlive' = [senderAlive EXCEPT ![w] = FALSE]
  /\ IF turnPhase[w] = "running" /\ ~settled[w] /\ ~aborted[w]
     THEN
       /\ aborted' = [aborted EXCEPT ![w] = TRUE]
       /\ approvalPending' = [approvalPending EXCEPT ![w] = FALSE]
       /\ approvalOwner' = [approvalOwner EXCEPT ![w] = NoWindow]
       /\ approvalDecision' =
            IF approvalPending[w]
            THEN [approvalDecision EXCEPT ![w] = "cancelled"]
            ELSE approvalDecision
       /\ terminalType' =
            IF terminalType[w] = "none"
            THEN [terminalType EXCEPT ![w] = "cancelled"]
            ELSE terminalType
       /\ terminalCount' =
            IF terminalType[w] = "none"
            THEN [terminalCount EXCEPT ![w] = @ + 1]
            ELSE terminalCount
       /\ UNCHANGED <<turnPhase, settled, journalOutcome, toolExecuted>>
     ELSE
       UNCHANGED <<turnPhase, aborted, settled, terminalType, terminalCount,
                   journalOutcome, approvalPending, approvalOwner, approvalDecision, toolExecuted>>

NextNoStutter ==
  \E w \in Windows :
    \/ StartTurn(w)
    \/ RequestApproval(w)
    \/ RequestApprovalEmitFail(w)
    \/ (\E decision \in {"approved", "denied"} : RespondApproval(w, w, decision))
    \/ RespondApprovalEmitFail(w)
    \/ ExecuteApprovedTool(w)
    \/ CommitComplete(w)
    \/ CommitFail(w)
    \/ FinishAfterTurn(w)
    \/ CancelTurn(w)
    \/ SettleCancellation(w)
    \/ SenderTeardown(w)

Terminated ==
  /\ \A w \in Windows : turnPhase[w] = "done" \/ (turnPhase[w] = "idle" /\ ~senderAlive[w])
  /\ UNCHANGED vars

Next == NextNoStutter \/ Terminated

Spec == Init /\ [][Next]_vars /\ WF_vars(NextNoStutter)

TypeInvariant ==
  \A w \in Windows :
    /\ senderAlive[w] \in BOOLEAN
    /\ turnPhase[w] \in TurnPhases
    /\ aborted[w] \in BOOLEAN
    /\ settled[w] \in BOOLEAN
    /\ terminalType[w] \in TerminalTypes
    /\ terminalCount[w] \in 0..2
    /\ journalOutcome[w] \in JournalOutcomes
    /\ approvalPending[w] \in BOOLEAN
    /\ approvalOwner[w] \in Windows \cup {NoWindow}
    /\ approvalDecision[w] \in ApprovalDecisions
    /\ toolExecuted[w] \in BOOLEAN

FailClosedApproval ==
  \A w \in Windows :
    /\ toolExecuted[w] => (approvalDecision[w] = "approved" /\ ~approvalPending[w])
    /\ approvalPending[w] =>
         (approvalOwner[w] = w /\ turnPhase[w] = "running" /\ ~aborted[w] /\ ~settled[w] /\ senderAlive[w])
    /\ (~approvalPending[w]) => approvalOwner[w] = NoWindow

SingleTerminalEvent ==
  \A w \in Windows :
    /\ terminalCount[w] <= 1
    /\ (terminalCount[w] = 1) <=> (terminalType[w] # "none")
    /\ (turnPhase[w] = "done") => (terminalCount[w] = 1 /\ journalOutcome[w] # "none")
    /\ (journalOutcome[w] = "completed") => (terminalType[w] \in {"none", "finish"})
    /\ (journalOutcome[w] = "failed") => (terminalType[w] \in {"none", "error"})
    /\ (journalOutcome[w] = "cancelled") => (terminalType[w] = "cancelled")

Invariants ==
  /\ TypeInvariant
  /\ FailClosedApproval
  /\ SingleTerminalEvent

NoCrossWindowInterference ==
  [][WindowState("w1")' = WindowState("w1") \/ WindowState("w2")' = WindowState("w2")]_vars

SettledCommitIrreversible ==
  [][\A w \in Windows :
      settled[w] =>
        /\ settled'[w]
        /\ journalOutcome'[w] = journalOutcome[w]
        /\ aborted'[w] = aborted[w]
        /\ (journalOutcome[w] # "cancelled" => terminalType'[w] # "cancelled")]_vars

NoLeakedPendingApprovals ==
  \A w \in Windows : approvalPending[w] ~> ~approvalPending[w]

TurnsEventuallyFinish ==
  \A w \in Windows : (turnPhase[w] \in {"running", "post_commit"}) ~> (turnPhase[w] = "done")
====
