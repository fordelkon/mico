---- MODULE FileMutationQueue ----
EXTENDS Integers, TLC

CONSTANT MaxEnqueuedPerKey

VARIABLES aEnqueued, aStarted, aSettled, bEnqueued, bStarted, bSettled
vars == <<aEnqueued, aStarted, aSettled, bEnqueued, bStarted, bSettled>>

Init ==
  /\ aEnqueued = 0
  /\ aStarted = 0
  /\ aSettled = 0
  /\ bEnqueued = 0
  /\ bStarted = 0
  /\ bSettled = 0

EnqueueA ==
  /\ aEnqueued < MaxEnqueuedPerKey
  /\ aEnqueued' = aEnqueued + 1
  /\ UNCHANGED <<aStarted, aSettled, bEnqueued, bStarted, bSettled>>

EnqueueB ==
  /\ bEnqueued < MaxEnqueuedPerKey
  /\ bEnqueued' = bEnqueued + 1
  /\ UNCHANGED <<aEnqueued, aStarted, aSettled, bStarted, bSettled>>

StartA ==
  /\ aStarted < aEnqueued
  /\ aStarted = aSettled
  /\ aStarted' = aStarted + 1
  /\ UNCHANGED <<aEnqueued, aSettled, bEnqueued, bStarted, bSettled>>

StartB ==
  /\ bStarted < bEnqueued
  /\ bStarted = bSettled
  /\ bStarted' = bStarted + 1
  /\ UNCHANGED <<aEnqueued, aStarted, aSettled, bEnqueued, bSettled>>

(* Settlement abstracts either a successful or failed mutation. Both release the tail. *)
SettleA ==
  /\ aSettled < aStarted
  /\ aSettled' = aSettled + 1
  /\ UNCHANGED <<aEnqueued, aStarted, bEnqueued, bStarted, bSettled>>

SettleB ==
  /\ bSettled < bStarted
  /\ bSettled' = bSettled + 1
  /\ UNCHANGED <<aEnqueued, aStarted, aSettled, bEnqueued, bStarted>>

Noop == UNCHANGED vars
Next == EnqueueA \/ EnqueueB \/ StartA \/ StartB \/ SettleA \/ SettleB \/ Noop
Spec == Init /\ [][Next]_vars

QueueInvariant ==
  /\ aSettled <= aStarted
  /\ aStarted <= aEnqueued
  /\ bSettled <= bStarted
  /\ bStarted <= bEnqueued

SameKeyExclusive ==
  /\ aStarted - aSettled <= 1
  /\ bStarted - bSettled <= 1

Invariants ==
  /\ QueueInvariant
  /\ SameKeyExclusive
====