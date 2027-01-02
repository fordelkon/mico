---- MODULE MemoryStoreMvcc ----
\* Maps to: src/main/ai/memory/memories.ts,
\*          src/main/ai/memory/recall/context-snapshot.ts,
\*          src/main/ai/memory/store/{repository,mutations}.ts,
\*          packages/coding-agent/src/knowledge/memory/governance.ts,
\*          src/main/data/memory/migrations.ts (memory_commits, memory_entries,
\*          memory_versions, memory_tombstones)
EXTENDS Integers, FiniteSets, TLC

CONSTANT MaxKeys, MaxCommits, MaxTurns

Keys == 1..MaxKeys
Values == {1, 2}
CommitIds == 1..MaxCommits
Turns == 1..MaxTurns
Statuses == {"absent", "active", "deleted"}
OpKinds == {"init", "remember", "forget", "rollback", "turn"}

VARIABLES commitSeq, status, headVer, headRev, rejectedFp,
          verKey, verRev, verVal, supersededBy, supersededAt,
          turnOpen, turnSnap, turnObserved, ownCommit,
          lastOp, lastOpKey, lastWriteVerified, expectedRevision

store == <<commitSeq, status, headVer, headRev, rejectedFp,
          verKey, verRev, verVal, supersededBy, supersededAt,
          turnOpen, turnSnap, turnObserved,
          lastOp, lastOpKey, lastWriteVerified>>
vars == <<store, expectedRevision, ownCommit>>

VisibleVersions(k, s) ==
  {v \in 1..commitSeq :
     /\ verKey[v] = k
     /\ v <= s
     /\ (supersededAt[v] = 0 \/ supersededAt[v] > s)}

VisibleVersion(k, s) ==
  IF VisibleVersions(k, s) = {} THEN 0
  ELSE CHOOSE v \in VisibleVersions(k, s) : TRUE

(* Turn 1 owns delayed writes to key 1. All other writes, including host
   rollbacks, are foreign. Model the SQL filter separately from the expected
   read result so a stale pinned row can be detected even after a delete. *)
TurnVersions(t, k) ==
  (IF t = 1 /\ k = 1 /\ ownCommit # 0 THEN {} ELSE VisibleVersions(k, turnSnap[t]))
    \cup {v \in 1..commitSeq : t = 1 /\ verKey[v] = k /\ v = ownCommit}

Init ==
  /\ commitSeq = 0
  /\ status = [k \in Keys |-> "absent"]
  /\ headVer = [k \in Keys |-> 0]
  /\ headRev = [k \in Keys |-> 0]
  /\ rejectedFp = [k \in Keys |-> 0]
  /\ verKey = [v \in CommitIds |-> 0]
  /\ verRev = [v \in CommitIds |-> 0]
  /\ verVal = [v \in CommitIds |-> 0]
  /\ supersededBy = [v \in CommitIds |-> 0]
  /\ supersededAt = [v \in CommitIds |-> 0]
  /\ turnOpen = [t \in Turns |-> FALSE]
  /\ turnSnap = [t \in Turns |-> 0]
  /\ turnObserved = [t \in Turns |-> [k \in Keys |-> 0]]
  /\ lastOp = "init"
  /\ lastOpKey = 0
  /\ lastWriteVerified = FALSE
  /\ expectedRevision = -1
  /\ ownCommit = 0

(* Successful write after the revision check and tombstone guard. *)
Remember(k, val, verified) ==
  /\ commitSeq < MaxCommits
  /\ k \in Keys
  /\ val \in Values
  /\ verified \in BOOLEAN
  /\ ~(status[k] = "deleted" /\ rejectedFp[k] = val /\ ~verified)
  /\ LET newV == commitSeq + 1
         oldV == headVer[k]
         nextRev == headRev[k] + 1
     IN
       /\ commitSeq' = newV
       /\ status' = [status EXCEPT ![k] = "active"]
       /\ headVer' = [headVer EXCEPT ![k] = newV]
       /\ headRev' = [headRev EXCEPT ![k] = nextRev]
       /\ rejectedFp' = [rejectedFp EXCEPT ![k] = 0]
       /\ verKey' = [verKey EXCEPT ![newV] = k]
       /\ verRev' = [verRev EXCEPT ![newV] = nextRev]
       /\ verVal' = [verVal EXCEPT ![newV] = val]
       /\ supersededBy' =
            IF status[k] = "active"
            THEN [supersededBy EXCEPT ![oldV] = newV]
            ELSE supersededBy
       /\ supersededAt' =
            IF status[k] = "active"
            THEN [supersededAt EXCEPT ![oldV] = newV]
            ELSE supersededAt
       /\ lastOp' = "remember"
       /\ lastOpKey' = k
       /\ lastWriteVerified' = verified
  /\ UNCHANGED <<turnOpen, turnSnap, turnObserved>>

(* Bi-temporal Forget closes active version and writes a revisioned tombstone with rejectedFingerprint. *)
Forget(k) ==
  /\ commitSeq < MaxCommits
  /\ k \in Keys
  /\ status[k] = "active"
  /\ LET newC == commitSeq + 1
         oldV == headVer[k]
         nextRev == headRev[k] + 1
     IN
       /\ commitSeq' = newC
       /\ status' = [status EXCEPT ![k] = "deleted"]
       /\ headVer' = [headVer EXCEPT ![k] = 0]
       /\ headRev' = [headRev EXCEPT ![k] = nextRev]
       /\ rejectedFp' = [rejectedFp EXCEPT ![k] = verVal[oldV]]
       /\ supersededAt' = [supersededAt EXCEPT ![oldV] = newC]
       /\ lastOp' = "forget"
       /\ lastOpKey' = k
       /\ lastWriteVerified' = FALSE
  /\ UNCHANGED <<verKey, verRev, verVal, supersededBy, turnOpen, turnSnap, turnObserved>>

(* Non-destructive Rollback appends a fresh version copying targetV without mutating history. *)
Rollback(k, targetV) ==
  /\ commitSeq < MaxCommits
  /\ k \in Keys
  /\ targetV \in 1..commitSeq
  /\ verKey[targetV] = k
  /\ LET newV == commitSeq + 1
         oldV == headVer[k]
         nextRev == headRev[k] + 1
     IN
       /\ commitSeq' = newV
       /\ status' = [status EXCEPT ![k] = "active"]
       /\ headVer' = [headVer EXCEPT ![k] = newV]
       /\ headRev' = [headRev EXCEPT ![k] = nextRev]
       /\ rejectedFp' = [rejectedFp EXCEPT ![k] = 0]
       /\ verKey' = [verKey EXCEPT ![newV] = k]
       /\ verRev' = [verRev EXCEPT ![newV] = nextRev]
       /\ verVal' = [verVal EXCEPT ![newV] = verVal[targetV]]
       /\ supersededBy' =
            IF status[k] = "active"
            THEN [supersededBy EXCEPT ![oldV] = newV]
            ELSE supersededBy
       /\ supersededAt' =
            IF status[k] = "active"
            THEN [supersededAt EXCEPT ![oldV] = newV]
            ELSE supersededAt
       /\ lastOp' = "rollback"
       /\ lastOpKey' = k
       /\ lastWriteVerified' = TRUE
  /\ UNCHANGED <<turnOpen, turnSnap, turnObserved>>

(* Turn pins an MVCC snapshot at current commitSeq and observes visible versions. *)
OpenTurnSnapshot(t) ==
  /\ t \in Turns
  /\ ~turnOpen[t]
  /\ IF t = 1 THEN TRUE ELSE turnOpen[t - 1]
  /\ turnOpen' = [turnOpen EXCEPT ![t] = TRUE]
  /\ turnSnap' = [turnSnap EXCEPT ![t] = commitSeq]
  /\ turnObserved' = [turnObserved EXCEPT ![t] = [k \in Keys |-> VisibleVersion(k, commitSeq)]]
  /\ lastOp' = "turn"
  /\ lastOpKey' = 0
  /\ lastWriteVerified' = FALSE
  /\ UNCHANGED <<commitSeq, status, headVer, headRev, rejectedFp,
                 verKey, verRev, verVal, supersededBy, supersededAt>>

CloseTurnSnapshot(t) ==
  /\ t \in Turns
  /\ turnOpen[t]
  /\ turnOpen' = [turnOpen EXCEPT ![t] = FALSE]
  /\ ownCommit' = IF t = 1 THEN 0 ELSE ownCommit
  /\ turnSnap' = [turnSnap EXCEPT ![t] = 0]
  /\ turnObserved' = [turnObserved EXCEPT ![t] = [k \in Keys |-> 0]]
  /\ lastOp' = "turn"
  /\ lastOpKey' = 0
  /\ lastWriteVerified' = FALSE
  /\ UNCHANGED <<commitSeq, status, headVer, headRev, rejectedFp,
                 verKey, verRev, verVal, supersededBy, supersededAt>>

Terminated ==
  /\ commitSeq = MaxCommits
  /\ \A t \in Turns : ~turnOpen[t]
  /\ UNCHANGED vars

WriteNow ==
  \/ (\E k \in Keys, val \in Values, verified \in BOOLEAN : Remember(k, val, verified))
  \/ (\E k \in Keys : Forget(k))
  \/ (\E k \in Keys, targetV \in 1..commitSeq : Rollback(k, targetV))

(* A second writer reads one representative key. Other keys may advance the
   global clock without invalidating this writer's per-key revision. *)
ReadForWrite ==
  /\ expectedRevision = -1
  /\ commitSeq < MaxCommits
  /\ expectedRevision' = headRev[1]
  /\ UNCHANGED <<store, ownCommit>>

SubmitWrite ==
  /\ expectedRevision >= 0
  /\ expectedRevision' = -1
  /\ IF expectedRevision # headRev[1]
     THEN UNCHANGED <<store, ownCommit>>
     ELSE \/ /\ (Remember(1, 1, TRUE) \/ Forget(1))
             /\ ownCommit' = IF turnOpen[1] THEN commitSeq' ELSE ownCommit
          \/ /\ status[1] = "active"
             /\ \E v \in 1..commitSeq : Rollback(1, v)
             /\ UNCHANGED ownCommit

Next ==
  \/ ReadForWrite
  \/ SubmitWrite
  \/ /\ UNCHANGED expectedRevision
     \* Reserve space for the delayed writer within the finite commit bound.
     /\ \/ /\ UNCHANGED ownCommit
           /\ \/ ((expectedRevision = -1 \/ commitSeq + 1 < MaxCommits) /\ WriteNow)
              \/ (\E t \in Turns : OpenTurnSnapshot(t))
        \/ (\E t \in Turns : CloseTurnSnapshot(t))
        \/ Terminated

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeInvariant ==
  /\ commitSeq \in 0..MaxCommits
  /\ ownCommit \in 0..commitSeq
  /\ ~turnOpen[1] => ownCommit = 0
  /\ expectedRevision \in (-1)..headRev[1]
  /\ \A k \in Keys :
       /\ status[k] \in Statuses
       /\ headVer[k] \in 0..commitSeq
       /\ headRev[k] \in 0..commitSeq
       /\ rejectedFp[k] \in Values \cup {0}
  /\ \A v \in CommitIds :
       /\ verKey[v] \in Keys \cup {0}
       /\ verRev[v] \in 0..MaxCommits
       /\ verVal[v] \in Values \cup {0}
       /\ supersededBy[v] \in 0..commitSeq
       /\ supersededAt[v] \in 0..commitSeq
  /\ \A t \in Turns :
       /\ turnOpen[t] \in BOOLEAN
       /\ turnSnap[t] \in 0..commitSeq
       /\ \A k \in Keys : turnObserved[t][k] \in 0..commitSeq
  /\ lastOp \in OpKinds
  /\ lastOpKey \in Keys \cup {0}
  /\ lastWriteVerified \in BOOLEAN

(* Every (scope, key) has at most one active version at every historical and current commit. *)
UniqueActiveVersionPerKey ==
  /\ \A k \in Keys, s \in 0..commitSeq :
       Cardinality(VisibleVersions(k, s)) <= 1
  /\ \A k \in Keys :
       IF status[k] = "active"
       THEN /\ headVer[k] \in 1..commitSeq
            /\ verKey[headVer[k]] = k
            /\ supersededAt[headVer[k]] = 0
            /\ VisibleVersions(k, commitSeq) = {headVer[k]}
       ELSE /\ headVer[k] = 0
            /\ VisibleVersions(k, commitSeq) = {}

(* Pinned turn snapshots observe identical versions even under concurrent writes/forgets/rollbacks. *)
SnapshotIsolation ==
  \A t \in Turns :
    turnOpen[t] =>
      \A k \in Keys :
        /\ VisibleVersion(k, turnSnap[t]) = turnObserved[t][k]
        /\ Cardinality(TurnVersions(t, k)) <= 1

(* Only a successful local mutation may replace an open turn's view. A
   forget must hide every revision, including those preceding foreign edits. *)
ReadOwnWrites ==
  [][\A t \in Turns, k \in Keys :
      (turnOpen[t] /\ turnOpen'[t]) =>
        (TurnVersions(t, k))' =
          IF t = 1 /\ k = 1 /\ expectedRevision >= 0 /\ expectedRevision' = -1
             /\ commitSeq' > commitSeq /\ lastOp' \in {"remember", "forget"}
          THEN IF lastOp' = "forget" THEN {} ELSE {commitSeq'}
          ELSE TurnVersions(t, k)]_vars

(* superseded_by chains point strictly forward in commitSeq and revision, guaranteeing acyclicity. *)
AcyclicSupersededBy ==
  \A v \in 1..commitSeq :
    supersededBy[v] # 0 =>
      /\ supersededBy[v] > v
      /\ supersededBy[v] <= commitSeq
      /\ verKey[supersededBy[v]] = verKey[v]
      /\ verRev[supersededBy[v]] > verRev[v]
      /\ supersededAt[v] = supersededBy[v]

Invariants ==
  /\ TypeInvariant
  /\ UniqueActiveVersionPerKey
  /\ SnapshotIsolation
  /\ AcyclicSupersededBy

(* commit_seq never decreases and advances strictly on every write commit. *)
StrictlyMonotonicCommitSeq ==
  [][ /\ commitSeq' >= commitSeq
      /\ ((commitSeq' # commitSeq) => commitSeq' = commitSeq + 1) ]_vars

HeadRevisionStep ==
  [][\A k \in Keys :
      headRev'[k] = (IF commitSeq' > commitSeq /\ lastOpKey' = k THEN headRev[k] + 1 ELSE headRev[k])]_vars

(* A stale submission changes nothing. An eligible submission must commit
   even if a writer updated a different key after the read. *)
CasRevisionExclusion ==
  [][(expectedRevision >= 0 /\ expectedRevision' = -1) =>
      (IF expectedRevision = headRev[1]
       THEN headRev'[1] = expectedRevision + 1
       ELSE UNCHANGED store)]_vars

(* Recreating a deleted key via Remember with the identical rejectedFingerprint requires verified=TRUE. *)
TombstoneRejectedFingerprintGuard ==
  [][\A k \in Keys :
      (status[k] = "deleted"
        /\ status'[k] = "active"
        /\ lastOp' = "remember"
        /\ verVal'[headVer'[k]] = rejectedFp[k]) => lastWriteVerified']_vars

(* Bi-temporal immutability: committed version payloads never mutate after creation. *)
ImmutableVersions ==
  [][\A v \in 1..commitSeq :
      verKey'[v] = verKey[v] /\ verRev'[v] = verRev[v] /\ verVal'[v] = verVal[v]]_vars
====
