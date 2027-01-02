---- MODULE SessionLeaseFencing ----
\* SessionLeaseManager in src/main/data/sessions/mvcc.ts, for one (sessionId, leaseKind).
\* Each SQL mutation is atomic. Epochs are ranked by acquisition order,
\* ignoring unrelated MVCC transactions. Time advances in discrete ticks.
\* Release always includes an epoch. Only compaction also supplies an owner.
EXTENDS Integers, Sequences

CONSTANT MaxEpochs, MaxTime
Owners == {"a", "b"}
NoOwner == "none"
TTLs == {1, 2}
Empty == [owner |-> NoOwner, epoch |-> 0, expiresAt |-> 0]
Removed == -1

\* Compare the stored row and absolute deadline with an independent history
\* of grants and a countdown. Old tokens remain available even if the same
\* owner reacquires the lease. Zero means expired but still renewable.
VARIABLES now, row, issued, remaining, result
vars == <<now, row, issued, remaining, result>>
Tokens == 1..Len(issued)
Current(e) == e = Len(issued) /\ remaining # Removed

Init ==
  /\ now = 0
  /\ row = Empty
  /\ issued = <<>>
  /\ remaining = Removed
  /\ result = <<FALSE, FALSE>>

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ remaining' = IF remaining > 0 THEN remaining - 1 ELSE remaining
  /\ UNCHANGED <<row, issued, result>>

Acquire(w, ttl) ==
  /\ Len(issued) < MaxEpochs
  /\ LET allowed == row.expiresAt <= now
         available == remaining <= 0
     IN
       /\ row' = IF allowed
                 THEN [owner |-> w, epoch |-> Len(issued) + 1, expiresAt |-> now + ttl]
                 ELSE row
       /\ issued' = IF available THEN Append(issued, w) ELSE issued
       /\ remaining' = IF available THEN ttl ELSE remaining
       /\ result' = <<allowed, available>>
  /\ UNCHANGED now

\* Renewal matches the stored token even after expiry, until purge or takeover.
Renew(w, e, ttl) ==
  /\ LET matched == row.owner = w /\ row.epoch = e
         entitled == Current(e) /\ issued[e] = w
     IN
       /\ row' = IF matched THEN [row EXCEPT !.expiresAt = now + ttl] ELSE row
       /\ remaining' = IF entitled THEN ttl ELSE remaining
       /\ result' = <<matched, entitled>>
  /\ UNCHANGED <<now, issued>>

DeleteRow(matched, entitled) ==
  /\ row' = IF matched THEN Empty ELSE row
  /\ remaining' = IF entitled THEN Removed ELSE remaining
  /\ result' = <<matched, entitled>>
  /\ UNCHANGED <<now, issued>>

Release(w, e) ==
  DeleteRow(row.epoch = e /\ (w = NoOwner \/ row.owner = w),
            Current(e) /\ w \in {NoOwner, issued[e]})

PurgeExpired ==
  DeleteRow(row # Empty /\ row.expiresAt <= now, remaining = 0)

Next ==
  \/ Tick
  \/ \E w \in Owners, ttl \in TTLs : Acquire(w, ttl)
  \/ \E w \in Owners, e \in Tokens, ttl \in TTLs : Renew(w, e, ttl)
  \/ \E w \in Owners \cup {NoOwner}, e \in Tokens : Release(w, e)
  \/ PurgeExpired

Spec == Init /\ [][Next]_vars

RowMatchesGrants ==
  IF remaining = Removed THEN row = Empty
  ELSE /\ Len(issued) > 0
       /\ row.epoch = Len(issued)
       /\ row.owner = issued[Len(issued)]
       /\ IF remaining = 0 THEN row.expiresAt <= now ELSE row.expiresAt = now + remaining

\* assertFencing with a clock must accept exactly the unexpired current token.
ValidFenceOnly ==
  {e \in Tokens : row.epoch = e /\ now < row.expiresAt}
    = (IF remaining > 0 THEN {Len(issued)} ELSE {})

Invariants ==
  /\ result[1] = result[2]
  /\ RowMatchesGrants
  /\ ValidFenceOnly

RejectedRequestPreservesRow ==
  [][~result'[1] => UNCHANGED row]_vars
====
