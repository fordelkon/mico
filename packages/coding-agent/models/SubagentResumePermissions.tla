---- MODULE SubagentResumePermissions ----
\* Maps to SubagentCoordinator.send and the resumed worker's queued update,
\* InMemorySubagentRunStore.updateRunProgress and SubagentRunsRepo.updateRunProgress.
\* One settled writable worker, with a fresh parent and role on each assignment.
EXTENDS Naturals

CONSTANT MaxResumes

\* Each capability represents one independent cut in its ordered permission levels.
Modes == SUBSET {"automaticApproval", "workspaceWrite"}

VARIABLES phase, resumes, parent, role, saved, previous, reviewed, effective, reportPending
vars == <<phase, resumes, parent, role, saved, previous, reviewed, effective, reportPending>>

Init ==
  /\ phase = "settled"
  /\ resumes = 0
  /\ saved \in Modes
  /\ parent = {}
  /\ role = {}
  /\ previous = saved
  /\ reviewed = {}
  /\ effective = {}
  /\ reportPending = FALSE

BeginReview(p, r) ==
  /\ phase = "settled"
  /\ resumes < MaxResumes
  /\ phase' = "review"
  /\ resumes' = resumes + 1
  /\ parent' = p
  /\ role' = r
  /\ previous' = saved
  /\ reportPending' = TRUE
  /\ reviewed' = p \cap r \cap saved
  /\ UNCHANGED <<saved, effective>>

\* Another host can commit a tighter policy while the delegation hook awaits a reply.
Tighten(limit) ==
  /\ phase = "review"
  /\ saved \cap limit # saved
  /\ saved' = saved \cap limit
  /\ UNCHANGED <<phase, resumes, parent, role, previous, reviewed, effective, reportPending>>

Queue ==
  /\ phase = "review"
  /\ phase' = "queued"
  /\ saved' = saved \cap reviewed
  /\ UNCHANGED <<resumes, parent, role, previous, reviewed, effective, reportPending>>

\* The dispatcher must apply the modes the store returned after review.
Dispatch ==
  /\ phase = "queued"
  /\ phase' = "running"
  /\ effective' = reviewed \cap saved
  /\ UNCHANGED <<resumes, parent, role, saved, previous, reviewed, reportPending>>

\* A delayed progress report still carries the pre-review modes.
DelayedProgress ==
  /\ reportPending
  /\ reportPending' = FALSE
  /\ saved' = saved \cap previous
  /\ UNCHANGED <<phase, resumes, parent, role, previous, reviewed, effective>>

Finish ==
  /\ phase = "running"
  /\ phase' = "settled"
  /\ UNCHANGED <<resumes, parent, role, saved, previous, reviewed, effective, reportPending>>

Next ==
  \/ (\E p, r \in Modes : BeginReview(p, r))
  \/ (\E limit \in Modes : Tighten(limit))
  \/ Queue
  \/ Dispatch
  \/ DelayedProgress
  \/ Finish
  \/ (phase = "settled" /\ resumes = MaxResumes /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

ReviewWithinLimits ==
  /\ reviewed \subseteq parent
  /\ reviewed \subseteq role
  /\ reviewed \subseteq previous

PersistBeforeDispatch ==
  phase \in {"queued", "running"} => saved \subseteq reviewed

DispatchWithinStoredLimits ==
  phase = "running" => effective = saved

StoredLimitsNeverWiden == [][saved' \subseteq saved]_vars
====
