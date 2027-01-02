---- MODULE RepeatedToolFailures ----
\* Maps to: packages/agent-core/src/guards/repeated-tool-failures.ts (RepeatedToolFailures)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANT WindowSize, WarnAfter, StopAfter

(*
  The implementation keys a failed request by the tool name and normalized
  arguments. The model uses three symbolic requests so that two requests can
  share a target while remaining different exact requests.
*)
Keys == {"edit-a", "edit-b", "bash-a"}
TargetOf == [key \in Keys |-> CASE
       key = "edit-a" -> "file-a"
       [] key = "edit-b" -> "file-a"
       [] OTHER -> "command-a"]
NoKey == "<none>"

VARIABLES previous, count, recentFailures, counts, warned, issued, disabled
vars == <<previous, count, recentFailures, counts, warned, issued, disabled>>

Values(sequence) == { sequence[index] : index \in 1..Len(sequence) }

Occurrences(sequence, key) ==
  Cardinality({ index \in 1..Len(sequence) : sequence[index] = key })

MatchesTarget(candidate, exactKey, targetKey) ==
  candidate = exactKey \/ TargetOf[candidate] = targetKey

RECURSIVE PurgeMatching(_, _, _)
PurgeMatching(sequence, exactKey, targetKey) ==
  IF Len(sequence) = 0
  THEN <<>>
  ELSE LET head == Head(sequence)
           tail == Tail(sequence)
       IN IF MatchesTarget(head, exactKey, targetKey)
          THEN PurgeMatching(tail, exactKey, targetKey)
          ELSE <<head>> \o PurgeMatching(tail, exactKey, targetKey)

PurgeCounts(countMap, exactKey, targetKey) ==
  [k \in Keys |->
    IF MatchesTarget(k, exactKey, targetKey)
    THEN 0
    ELSE countMap[k]]

PurgeWarned(warnedKeys, exactKey, targetKey) ==
  { key \in warnedKeys : ~MatchesTarget(key, exactKey, targetKey) }

Init ==
  /\ previous = NoKey
  /\ count = 0
  /\ recentFailures = <<>>
  /\ counts = [k \in Keys |-> 0]
  /\ warned = {}
  /\ issued = {}
  /\ disabled = FALSE

EmptyResults ==
  /\ previous # NoKey
  /\ previous' = NoKey
  /\ count' = 0
  /\ issued' = {}
  /\ UNCHANGED <<recentFailures, counts, warned, disabled>>

ObserveSuccess(key) ==
  /\ key \in Keys
  /\ previous' = NoKey
  /\ count' = 0
  /\ recentFailures' = PurgeMatching(recentFailures, key, TargetOf[key])
  /\ counts' = PurgeCounts(counts, key, TargetOf[key])
  /\ warned' = PurgeWarned(warned, key, TargetOf[key])
  /\ issued' = {}
  /\ UNCHANGED disabled

ObserveFailure(key) ==
  /\ key \in Keys
  /\ LET extended == Append(recentFailures, key)
         incCounts == [counts EXCEPT ![key] = @ + 1]
         trimmed == IF Len(extended) > WindowSize THEN Tail(extended) ELSE extended
         evicted == IF Len(extended) > WindowSize THEN Head(extended) ELSE NoKey
         nextCounts ==
           IF evicted = NoKey
           THEN incCounts
           ELSE [incCounts EXCEPT ![evicted] = @ - 1]
         evictedWarned ==
           IF evicted # NoKey /\ nextCounts[evicted] = 0
           THEN warned \ {evicted}
           ELSE warned
         nextCount ==
           IF previous = key
           THEN IF count < StopAfter THEN count + 1 ELSE StopAfter
           ELSE 1
         occurrences == nextCounts[key]
         newWarning ==
           IF occurrences >= WarnAfter /\ occurrences < StopAfter /\ key \notin evictedWarned
           THEN {key}
           ELSE {}
     IN
         /\ previous' = key
         /\ count' = nextCount
         /\ recentFailures' = trimmed
         /\ counts' = nextCounts
         /\ warned' = evictedWarned \cup newWarning
         /\ issued' = newWarning
         /\ disabled' = (disabled \/ (nextCount >= StopAfter) \/ (occurrences >= StopAfter))

(*
  Models a batch with both a succeeding call (okKey) and a failing call (failKey).
  Success resets the consecutive streak and purges matching keys/targets first;
  the failing call is recorded only when it does not match the succeeded key/target.
*)
ObserveMixedBatch(okKey, failKey) ==
  /\ okKey \in Keys
  /\ failKey \in Keys
  /\ LET purgedSeq == PurgeMatching(recentFailures, okKey, TargetOf[okKey])
         purgedCounts == PurgeCounts(counts, okKey, TargetOf[okKey])
         purgedWarned == PurgeWarned(warned, okKey, TargetOf[okKey])
     IN IF MatchesTarget(failKey, okKey, TargetOf[okKey])
        THEN
          /\ previous' = NoKey
          /\ count' = 0
          /\ recentFailures' = purgedSeq
          /\ counts' = purgedCounts
          /\ warned' = purgedWarned
          /\ issued' = {}
          /\ UNCHANGED disabled
        ELSE
          LET extended == Append(purgedSeq, failKey)
              incCounts == [purgedCounts EXCEPT ![failKey] = @ + 1]
              trimmed == IF Len(extended) > WindowSize THEN Tail(extended) ELSE extended
              evicted == IF Len(extended) > WindowSize THEN Head(extended) ELSE NoKey
              nextCounts ==
                IF evicted = NoKey
                THEN incCounts
                ELSE [incCounts EXCEPT ![evicted] = @ - 1]
              evictedWarned ==
                IF evicted # NoKey /\ nextCounts[evicted] = 0
                THEN purgedWarned \ {evicted}
                ELSE purgedWarned
              occurrences == nextCounts[failKey]
              newWarning ==
                IF occurrences >= WarnAfter /\ occurrences < StopAfter /\ failKey \notin evictedWarned
                THEN {failKey}
                ELSE {}
          IN
              /\ previous' = NoKey
              /\ count' = 0
              /\ recentFailures' = trimmed
              /\ counts' = nextCounts
              /\ warned' = evictedWarned \cup newWarning
              /\ issued' = newWarning
              /\ disabled' = (disabled \/ (occurrences >= StopAfter))

Next ==
  \/ EmptyResults
  \/ (\E k \in Keys : ObserveSuccess(k))
  \/ (\E k \in Keys : ObserveFailure(k))
  \/ (\E ok \in Keys, fail \in Keys : ObserveMixedBatch(ok, fail))

Spec == Init /\ [][Next]_vars

WindowInvariant ==
  /\ Len(recentFailures) <= WindowSize
  /\ Values(recentFailures) \subseteq Keys

CountMapConsistency ==
  \A k \in Keys :
    /\ counts[k] \in 0..WindowSize
    /\ counts[k] = Occurrences(recentFailures, k)

ConsecutiveInvariant ==
  /\ count \in 0..StopAfter
  /\ (count = 0) <=> (previous = NoKey)
  /\ (count > 0) => previous \in Keys

WarningInvariant ==
  /\ warned \subseteq Keys
  /\ warned \subseteq Values(recentFailures)
  /\ issued \subseteq warned

DisabledGateInvariant ==
  count >= StopAfter => disabled

OscillationDisables ==
  (\E k \in Keys : Occurrences(recentFailures, k) >= StopAfter) => disabled

Invariants ==
  /\ WindowInvariant
  /\ CountMapConsistency
  /\ ConsecutiveInvariant
  /\ WarningInvariant
  /\ DisabledGateInvariant
  /\ OscillationDisables

MonotoneWithdrawal == [][disabled => disabled']_vars

\* Derive expected warning events from the actual window independently
\* of the incremental counts. Keep a warning latched until full eviction.
WindowWarnings ==
  [][ /\ issued' = {k \in Keys :
                      /\ k \notin warned
                      /\ Occurrences(recentFailures', k) \in WarnAfter..(StopAfter - 1)}
      /\ warned' = (warned \cap Values(recentFailures')) \cup issued' ]_vars

NoEarlyWithdrawal ==
  [][(~disabled /\ disabled') =>
       (count' >= StopAfter \/ \E k \in Keys : Occurrences(recentFailures', k) >= StopAfter)]_vars
====
