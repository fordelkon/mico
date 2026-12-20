---- MODULE RepeatedToolFailures ----
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANT WindowSize, WarnAfter, StopAfter

(*
  The implementation keys a failed request by the tool name and normalized
  arguments.  The model uses three symbolic requests so that two requests can
  share a target while remaining different exact requests.
*)
Keys == {"edit-a", "edit-b", "bash-a"}
TargetOf == [key \in Keys |-> CASE
       key = "edit-a" -> "file-a"
       [] key = "edit-b" -> "file-a"
       [] OTHER -> "command-a"]
NoKey == "<none>"

VARIABLES previous, count, recentFailures, warned, disabled
vars == <<previous, count, recentFailures, warned, disabled>>

Values(sequence) == { sequence[index] : index \in 1..Len(sequence) }

Occurrences(sequence, key) ==
  Cardinality({ index \in 1..Len(sequence) : sequence[index] = key })

AppendAndTrim(sequence, key) ==
  LET extended == Append(sequence, key)
  IN IF Len(extended) > WindowSize THEN Tail(extended) ELSE extended

RECURSIVE PurgeMatching(_, _, _)
PurgeMatching(sequence, exactKey, targetKey) ==
  IF Len(sequence) = 0
  THEN <<>>
  ELSE LET head == Head(sequence)
           tail == Tail(sequence)
       IN IF head = exactKey \/ TargetOf[head] = targetKey
          THEN PurgeMatching(tail, exactKey, targetKey)
          ELSE <<head>> \o PurgeMatching(tail, exactKey, targetKey)

PurgeWarned(warnedKeys, exactKey, targetKey) ==
  { key \in warnedKeys : key # exactKey /\ TargetOf[key] # targetKey }

Init ==
  /\ previous = NoKey
  /\ count = 0
  /\ recentFailures = <<>>
  /\ warned = {}
  /\ disabled = FALSE

EmptyResults ==
  /\ previous' = NoKey
  /\ count' = 0
  /\ UNCHANGED <<recentFailures, warned, disabled>>

ObserveSuccess(key) ==
  /\ key \in Keys
  /\ previous' = NoKey
  /\ count' = 0
  /\ recentFailures' = PurgeMatching(recentFailures, key, TargetOf[key])
  /\ warned' = PurgeWarned(warned, key, TargetOf[key])
  /\ UNCHANGED disabled

ObserveFailure(key) ==
  LET nextFailures == AppendAndTrim(recentFailures, key)
      nextCount ==
        IF previous = key
        THEN IF count < StopAfter THEN count + 1 ELSE StopAfter
        ELSE 1
      evictedWarned ==
        IF Len(recentFailures) >= WindowSize
        THEN { warnedKey \in warned : warnedKey \in Values(nextFailures) }
        ELSE warned
      occurrences == Occurrences(nextFailures, key)
      newWarning ==
        IF occurrences >= WarnAfter /\ occurrences < StopAfter /\ key \notin evictedWarned
        THEN {key}
        ELSE {}
  IN
      /\ previous' = key
      /\ count' = nextCount
      /\ recentFailures' = nextFailures
      /\ warned' = evictedWarned \cup newWarning
      /\ disabled' = (disabled \/ (nextCount >= StopAfter) \/ (occurrences >= StopAfter))

Noop == UNCHANGED vars

Next == EmptyResults \/ ObserveSuccess("edit-a") \/ ObserveSuccess("edit-b") \/
        ObserveSuccess("bash-a") \/ ObserveFailure("edit-a") \/
        ObserveFailure("edit-b") \/ ObserveFailure("bash-a") \/ Noop

Spec == Init /\ [][Next]_vars

WindowInvariant ==
  /\ Len(recentFailures) <= WindowSize
  /\ Values(recentFailures) \subseteq Keys

ConsecutiveInvariant ==
  /\ count >= 0
  /\ count <= StopAfter
  /\ (count = 0) <=> (previous = NoKey)
  /\ (count > 0) => previous \in Keys

WarningInvariant ==
  /\ warned \subseteq Keys
  /\ warned \subseteq Values(recentFailures)

DisabledGateInvariant ==
  count >= StopAfter => disabled

Invariants ==
  /\ WindowInvariant
  /\ ConsecutiveInvariant
  /\ WarningInvariant
  /\ DisabledGateInvariant
====
