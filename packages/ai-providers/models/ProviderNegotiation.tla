---- MODULE ProviderNegotiation ----
\* Maps to src/negotiation/request-negotiator.ts and src/negotiation/candidate-planner.ts.
\* Two sequential sends share one provider instance, modeling hint-guided priority,
\* mandatory-thinking none->low bounded fallback, candidate deduplication, and 401 auth fallback.
EXTENDS FiniteSets, Naturals, Sequences

CONSTANT Requests
Features == {"cacheControl"}
Modes == {"disabled", "low", "omitted"}
ParamErrors == {"400-unknown", "400-disabled-unsupported", "400-feature"}
Responses == {"2xx", "401", "overflow", "429/5xx", "cancelled"} \cup ParamErrors

InitialVariant(m, r) == <<m, r>>

FeatureVariants(m, r) ==
  IF r = {} THEN <<<<m, {}>>, <<m, Features>>>>
  ELSE <<<<m, Features>>>>

Pool(m, r, allowLow) ==
  IF m = "disabled" THEN
    IF allowLow THEN
      FeatureVariants("low", r) \o FeatureVariants("omitted", r) \o FeatureVariants("disabled", r)
    ELSE
      FeatureVariants("disabled", r) \o FeatureVariants("omitted", r)
  ELSE IF m = "low" THEN
    FeatureVariants("low", r) \o FeatureVariants("omitted", r)
  ELSE
    FeatureVariants("omitted", r)

Priority(v, cur, hint) ==
  IF hint = "400-disabled-unsupported" THEN
    IF v[1] /= cur[1] /\ v[2] = cur[2] THEN 0
    ELSE IF v[1] /= cur[1] THEN 1
    ELSE 2
  ELSE IF hint = "400-feature" THEN
    IF v[1] = cur[1] /\ cur[2] = {} /\ v[2] = Features THEN 0
    ELSE IF v[2] = Features THEN 1
    ELSE 2
  ELSE 0

Untried(pool, tried) == SelectSeq(pool, LAMBDA v: ~(v \in tried))

PickNext(untried, cur, hint) ==
  LET best == CHOOSE p \in {0, 1, 2}:
                /\ \E i \in 1..Len(untried): Priority(untried[i], cur, hint) = p
                /\ \A j \in 1..Len(untried): Priority(untried[j], cur, hint) >= p
      idx == CHOOSE i \in 1..Len(untried):
               /\ Priority(untried[i], cur, hint) = best
               /\ \A j \in 1..(i - 1): Priority(untried[j], cur, hint) /= best
  IN untried[idx]

VARIABLES completed, mode, rejected, bearer, reply, current, tried, allowLow, useBearer, attempts
memory == <<mode, rejected, bearer>>
vars == <<completed, mode, rejected, bearer, reply, current, tried, allowLow, useBearer, attempts>>

Init ==
  /\ completed = 0
  /\ mode = "disabled"
  /\ rejected = {}
  /\ bearer = FALSE
  /\ reply = "ready"
  /\ current = InitialVariant("disabled", {})
  /\ tried = {}
  /\ allowLow = FALSE
  /\ useBearer = FALSE
  /\ attempts = 0

NextAllowLow ==
  allowLow \/ (reply = "400-disabled-unsupported" /\ mode = "disabled")

NextUntried == Untried(Pool(mode, rejected, NextAllowLow), tried)

AuthRetry == reply = "401" /\ attempts = 1 /\ ~useBearer
ParamRetry == reply \in ParamErrors /\ Len(NextUntried) > 0
CanSend == completed < Requests /\ (reply = "ready" \/ AuthRetry \/ ParamRetry)

Send ==
  /\ CanSend
  /\ reply' = "pending"
  /\ IF reply = "ready" THEN
       /\ current' = InitialVariant(mode, rejected)
       /\ tried' = {InitialVariant(mode, rejected)}
       /\ allowLow' = FALSE
       /\ useBearer' = bearer
     ELSE IF AuthRetry THEN
       /\ current' = current
       /\ tried' = tried
       /\ allowLow' = allowLow
       /\ useBearer' = TRUE
     ELSE
       LET next == PickNext(NextUntried, current, reply) IN
       /\ current' = next
       /\ tried' = tried \cup {next}
       /\ allowLow' = NextAllowLow
       /\ useBearer' = useBearer
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<completed, memory>>

\* Explicit overflow is distinct from a parameter rejection even at HTTP 400.
Respond ==
  /\ reply = "pending"
  /\ reply' \in Responses
  /\ UNCHANGED <<completed, memory, current, tried, allowLow, useBearer, attempts>>

CancelBeforeSend ==
  /\ CanSend
  /\ reply' = "cancelled"
  /\ UNCHANGED <<completed, memory, current, tried, allowLow, useBearer, attempts>>

Settle ==
  /\ reply \in Responses
  /\ ~CanSend
  /\ IF reply = "2xx"
     THEN /\ mode' = current[1]
          /\ rejected' = current[2]
          /\ bearer' = useBearer
     ELSE UNCHANGED memory
  /\ completed' = completed + 1
  /\ reply' = "ready"
  /\ current' = InitialVariant(mode', rejected')
  /\ tried' = {}
  /\ allowLow' = FALSE
  /\ useBearer' = bearer'
  /\ attempts' = 0

Progress == Send \/ Respond \/ CancelBeforeSend \/ Settle
Next == Progress \/ (completed = Requests /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

BoundedProbes ==
  /\ completed \in 0..Requests
  /\ mode \in Modes
  /\ current[1] \in Modes
  /\ current[2] \in SUBSET Features
  /\ Cardinality(tried) <= 6
  /\ attempts \in 0..7
  /\ (current[1] = "low" => (mode = "low" \/ allowLow))
  /\ (reply = "ready" =>
       /\ current = InitialVariant(mode, rejected)
       /\ tried = {}
       /\ ~allowLow
       /\ useBearer = bearer
       /\ attempts = 0)
  /\ (attempts > 0 =>
       /\ current \in tried
       /\ (bearer => useBearer)
       /\ attempts = Cardinality(tried) + (IF useBearer /\ ~bearer THEN 1 ELSE 0))

\* A 401 on a parameter probe or an explicit overflow must end this request;
\* parameter retries never repeat an already-tried candidate.
AllowedRetries ==
  [][(attempts > 0 /\ attempts' > attempts) =>
       \/ (reply = "401" /\ attempts = 1 /\ ~useBearer /\ useBearer' /\ current' = current /\ tried' = tried)
       \/ (reply \in ParamErrors /\ ~(current' \in tried) /\ useBearer' = useBearer)]_vars

OnlySuccessfulVariantPersists ==
  [][IF reply = "2xx" /\ completed' > completed
     THEN memory' = <<current[1], current[2], useBearer>>
     ELSE UNCHANGED memory]_vars

\* Weak fairness assumes each pending attempt eventually responds or cancels.
EventuallyDone == <>(completed = Requests)
====
