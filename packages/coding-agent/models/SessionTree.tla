---- MODULE SessionTree ----
\* Maps to: packages/coding-agent/src/session/tree/session-tree.ts (SessionTree.appendMessage,
\*          appendCompaction, appendContextEdit, branch, collectAbandonedBranch, ROLLBACK_ENTRY)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANT EntryIds

Root == "root"
AllNodes == EntryIds \cup {Root}
EntryKinds == {"none", "message", "compaction", "context_edit"}

Perms == Permutations(EntryIds)

VARIABLES present, kind, parentOf, refOf, leaf
vars == <<present, kind, parentOf, refOf, leaf>>

RECURSIVE ReachesRoot(_, _)
ReachesRoot(node, seen) ==
  IF node = Root
  THEN TRUE
  ELSE IF node \in seen \/ node \notin present
       THEN FALSE
       ELSE ReachesRoot(parentOf[node], seen \cup {node})

RECURSIVE AncestorSet(_, _)
AncestorSet(node, seen) ==
  IF node = Root
  THEN {Root}
  ELSE IF node \in seen \/ node \notin present
       THEN {}
       ELSE {node} \cup AncestorSet(parentOf[node], seen \cup {node})

(* Mirrors SessionTree.collectAbandonedBranch parent walk to locate the LCA. *)
RECURSIVE WalkLCA(_, _, _)
WalkLCA(cursor, targetAncestors, seen) ==
  IF cursor \in targetAncestors
  THEN cursor
  ELSE IF cursor = Root \/ cursor \in seen \/ cursor \notin present
       THEN Root
       ELSE WalkLCA(parentOf[cursor], targetAncestors, seen \cup {cursor})

IsAncestorOrSelf(ancestor, node) ==
  ancestor \in AncestorSet(node, {})

IsLowestCommonAncestor(from, target, candidate) ==
  /\ candidate \in AllNodes
  /\ IsAncestorOrSelf(candidate, from)
  /\ IsAncestorOrSelf(candidate, target)
  /\ \A other \in AllNodes :
       (IsAncestorOrSelf(other, from) /\ IsAncestorOrSelf(other, target))
         => IsAncestorOrSelf(other, candidate)

(* Transitive closure of entries referencing a removed entry via parentId/targetId/firstKeptEntryId. *)
RECURSIVE DependentClosure(_)
DependentClosure(removed) ==
  LET next ==
        removed \cup
        { id \in present :
            \/ parentOf[id] \in removed
            \/ (kind[id] \in {"compaction", "context_edit"} /\ refOf[id] \in removed) }
  IN IF next = removed THEN removed ELSE DependentClosure(next)

Init ==
  /\ present = {}
  /\ kind = [id \in EntryIds |-> "none"]
  /\ parentOf = [id \in EntryIds |-> Root]
  /\ refOf = [id \in EntryIds |-> Root]
  /\ leaf = Root

AppendMessage(id) ==
  /\ id \in EntryIds \ present
  /\ present' = present \cup {id}
  /\ kind' = [kind EXCEPT ![id] = "message"]
  /\ parentOf' = [parentOf EXCEPT ![id] = leaf]
  /\ refOf' = [refOf EXCEPT ![id] = Root]
  /\ leaf' = id

AppendCompaction(id, firstKept) ==
  /\ id \in EntryIds \ present
  /\ firstKept \in present \cup {Root}
  /\ present' = present \cup {id}
  /\ kind' = [kind EXCEPT ![id] = "compaction"]
  /\ parentOf' = [parentOf EXCEPT ![id] = leaf]
  /\ refOf' = [refOf EXCEPT ![id] = firstKept]
  /\ leaf' = id

AppendContextEdit(id, target) ==
  /\ id \in EntryIds \ present
  /\ target \in present
  /\ present' = present \cup {id}
  /\ kind' = [kind EXCEPT ![id] = "context_edit"]
  /\ parentOf' = [parentOf EXCEPT ![id] = leaf]
  /\ refOf' = [refOf EXCEPT ![id] = target]
  /\ leaf' = id

BranchTo(id) ==
  /\ id \in present \cup {Root}
  /\ id # leaf
  /\ leaf' = id
  /\ UNCHANGED <<present, kind, parentOf, refOf>>

RollbackEntry(id, prevLeaf) ==
  /\ id \in present
  /\ prevLeaf \in present \cup {Root}
  /\ LET removed == DependentClosure({id})
         remaining == present \ removed
     IN
         /\ present' = remaining
         /\ kind' = [x \in EntryIds |-> IF x \in removed THEN "none" ELSE kind[x]]
         /\ parentOf' = [x \in EntryIds |-> IF x \in removed THEN Root ELSE parentOf[x]]
         /\ refOf' = [x \in EntryIds |-> IF x \in removed THEN Root ELSE refOf[x]]
         /\ leaf' =
              IF leaf \in removed
              THEN IF prevLeaf \in remaining THEN prevLeaf ELSE Root
              ELSE leaf

Next ==
  \/ (\E id \in EntryIds : AppendMessage(id))
  \/ (\E id \in EntryIds, firstKept \in AllNodes : AppendCompaction(id, firstKept))
  \/ (\E id \in EntryIds, target \in EntryIds : AppendContextEdit(id, target))
  \/ (\E id \in AllNodes : BranchTo(id))
  \/ (\E id \in EntryIds, prevLeaf \in AllNodes : RollbackEntry(id, prevLeaf))

Spec == Init /\ [][Next]_vars

ReferentialIntegrity ==
  /\ present \subseteq EntryIds
  /\ leaf \in present \cup {Root}
  /\ \A id \in present :
       /\ kind[id] \in {"message", "compaction", "context_edit"}
       /\ parentOf[id] \in present \cup {Root}
       /\ parentOf[id] # id
       /\ kind[id] = "message" => refOf[id] = Root
       /\ kind[id] = "compaction" => (refOf[id] \in present \cup {Root} /\ refOf[id] # id)
       /\ kind[id] = "context_edit" => (refOf[id] \in present /\ refOf[id] # id)
  /\ \A id \in EntryIds \ present :
       /\ kind[id] = "none"
       /\ parentOf[id] = Root
       /\ refOf[id] = Root

AcyclicInvariant ==
  \A id \in present : ReachesRoot(id, {})

DirectLCAInvariant ==
  \A from \in present, target \in present \cup {Root} :
    LET lca == WalkLCA(from, AncestorSet(target, {}), {})
    IN /\ IsLowestCommonAncestor(from, target, lca)
       /\ \A other \in AllNodes :
            IsLowestCommonAncestor(from, target, other) => other = lca

Invariants ==
  /\ ReferentialIntegrity
  /\ AcyclicInvariant
  /\ DirectLCAInvariant
====
