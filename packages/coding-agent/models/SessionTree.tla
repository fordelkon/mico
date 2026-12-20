---- MODULE SessionTree ----
EXTENDS Integers, TLC, Sequences, FiniteSets

CONSTANT MaxEntries

Root == 0
EntryIds == 1..MaxEntries
AllNodes == EntryIds \cup {Root}

VARIABLES present, parentOf, lineage, leaf,
          queryActive, queryFrom, queryTarget, commonAncestor
vars == <<present, parentOf, lineage, leaf,
          queryActive, queryFrom, queryTarget, commonAncestor>>

(*
 * `lineage[id]` stores the root-to-parent path for an entry. The model uses
 * symbolic entry IDs and excludes message payloads, timestamps, and storage.
 *)
Init ==
  /\ present = {}
  /\ parentOf = [id \in EntryIds |-> Root]
  /\ lineage = [id \in EntryIds |-> <<>>]
  /\ leaf = Root
  /\ queryActive = FALSE
  /\ queryFrom = Root
  /\ queryTarget = Root
  /\ commonAncestor = Root

AppendOne(id) ==
  /\ id \in EntryIds \ present
  /\ present' = present \cup {id}
  /\ parentOf' = [parentOf EXCEPT ![id] = leaf]
  /\ lineage' =
       [lineage EXCEPT ![id] =
         IF leaf = Root THEN <<>> ELSE Append(lineage[leaf], leaf)]
  /\ leaf' = id
  /\ UNCHANGED <<queryActive, queryFrom, queryTarget, commonAncestor>>

AppendAction == \E id \in EntryIds \ present : AppendOne(id)

BranchTo(id) ==
  /\ id = Root \/ id \in present
  /\ leaf' = id
  /\ UNCHANGED <<present, parentOf, lineage,
                 queryActive, queryFrom, queryTarget, commonAncestor>>

Branch == \E id \in AllNodes : BranchTo(id)

IsAncestorOrSelf(ancestor, node) ==
  /\ ancestor \in AllNodes
  /\ IF node = Root
     THEN ancestor = Root
     ELSE ancestor = Root \/ ancestor = node \/
            ancestor \in {lineage[node][index] : index \in 1..Len(lineage[node])}

IsLowestCommonAncestor(from, target, candidate) ==
  /\ IsAncestorOrSelf(candidate, from)
  /\ IsAncestorOrSelf(candidate, target)
  /\ \A other \in AllNodes :
       (IsAncestorOrSelf(other, from) /\ IsAncestorOrSelf(other, target))
         => IsAncestorOrSelf(other, candidate)

(*
 * The implementation computes an LCA by walking parent links. The model
 * records a valid witness rather than modeling string/message payloads or the
 * concrete loop. QueryLCAInvariant and QueryLCAUniqueInvariant verify the
 * witness against the append-only parent structure.
 *)
CollectLCA ==
  \E from \in present, target \in present \cup {Root}, candidate \in AllNodes :
    /\ IsLowestCommonAncestor(from, target, candidate)
    /\ queryActive' = TRUE
    /\ queryFrom' = from
    /\ queryTarget' = target
    /\ commonAncestor' = candidate
    /\ UNCHANGED <<present, parentOf, lineage, leaf>>

ClearQuery ==
  /\ queryActive
  /\ queryActive' = FALSE
  /\ UNCHANGED <<present, parentOf, lineage, leaf,
                 queryFrom, queryTarget, commonAncestor>>

Noop == UNCHANGED vars

Next == AppendAction \/ Branch \/ CollectLCA \/ ClearQuery \/ Noop
Spec == Init /\ [][Next]_vars

PresentInvariant ==
  /\ present \subseteq EntryIds
  /\ Cardinality(present) <= MaxEntries

ParentInvariant ==
  \A id \in present :
    /\ parentOf[id] \in AllNodes
    /\ parentOf[id] = Root \/ parentOf[id] \in present

LineageInvariant ==
  \A id \in present :
    /\ Len(lineage[id]) <= MaxEntries
    /\ parentOf[id] =
         IF Len(lineage[id]) = 0
         THEN Root
         ELSE lineage[id][Len(lineage[id])]
    /\ id \notin {lineage[id][index] : index \in 1..Len(lineage[id])}
    /\ \A ancestor \in {lineage[id][index] : index \in 1..Len(lineage[id])} :
         ancestor \in present

LeafInvariant == leaf = Root \/ leaf \in present

AppendOnlyInvariant ==
  \A id \in EntryIds : id \in present => parentOf[id] \in AllNodes

QueryLCAInvariant ==
  queryActive =>
    /\ queryFrom \in present
    /\ queryTarget \in present \cup {Root}
    /\ commonAncestor \in AllNodes
    /\ IsLowestCommonAncestor(queryFrom, queryTarget, commonAncestor)

QueryLCAUniqueInvariant ==
  queryActive =>
    \A candidate \in AllNodes :
      IsLowestCommonAncestor(queryFrom, queryTarget, candidate)
        => candidate = commonAncestor

Invariants ==
  /\ PresentInvariant
  /\ ParentInvariant
  /\ LineageInvariant
  /\ LeafInvariant
  /\ AppendOnlyInvariant
  /\ QueryLCAInvariant
  /\ QueryLCAUniqueInvariant
====
