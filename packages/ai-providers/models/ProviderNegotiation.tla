---- MODULE ProviderNegotiation ----
\* Maps to src/transport/request-negotiator.ts. Two sequential sends share one
\* provider. Hold thinking effort fixed to isolate feature and auth negotiation.
EXTENDS Naturals, Sequences

CONSTANT Requests
Features == {"cacheControl", "thinkingDisabled"}
Responses == {"2xx", "401", "400/422", "overflow", "429/5xx", "cancelled"}

\* Try each single omission before removing both features.
Candidates(known) ==
  IF known = {} THEN <<{}, {"cacheControl"}, {"thinkingDisabled"}, Features>>
  ELSE IF known = Features THEN <<Features>>
  ELSE <<known, Features>>

VARIABLES completed, rejected, bearer, reply, candidate, useBearer, attempts
memory == <<rejected, bearer>>
vars == <<completed, rejected, bearer, reply, candidate, useBearer, attempts>>

Init ==
  /\ completed = 0
  /\ rejected = {}
  /\ bearer = FALSE
  /\ reply = "ready"
  /\ candidate = 1
  /\ useBearer = FALSE
  /\ attempts = 0

AuthRetry == reply = "401" /\ attempts = 1 /\ ~useBearer
FeatureRetry == reply = "400/422" /\ candidate < Len(Candidates(rejected))
CanSend == completed < Requests /\ (reply = "ready" \/ AuthRetry \/ FeatureRetry)

Send ==
  /\ CanSend
  /\ reply' = "pending"
  /\ candidate' = IF FeatureRetry THEN candidate + 1 ELSE candidate
  /\ useBearer' = (useBearer \/ AuthRetry)
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<completed, memory>>

\* Explicit overflow is distinct from a parameter rejection even at HTTP 400.
Respond ==
  /\ reply = "pending"
  /\ reply' \in Responses
  /\ UNCHANGED <<completed, memory, candidate, useBearer, attempts>>

CancelBeforeSend ==
  /\ CanSend
  /\ reply' = "cancelled"
  /\ UNCHANGED <<completed, memory, candidate, useBearer, attempts>>

Settle ==
  /\ reply \in Responses
  /\ ~CanSend
  /\ IF reply = "2xx"
     THEN /\ rejected' = Candidates(rejected)[candidate]
          /\ bearer' = useBearer
     ELSE UNCHANGED memory
  /\ completed' = completed + 1
  /\ reply' = "ready"
  /\ candidate' = 1
  /\ useBearer' = bearer'
  /\ attempts' = 0

Progress == Send \/ Respond \/ CancelBeforeSend \/ Settle
Next == Progress \/ (completed = Requests /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

BoundedProbes ==
  /\ completed \in 0..Requests
  /\ candidate \in 1..Len(Candidates(rejected))
  /\ attempts \in 0..5
  /\ (reply = "ready" => (candidate = 1 /\ useBearer = bearer /\ attempts = 0))
  /\ (attempts > 0 =>
       /\ (bearer => useBearer)
       /\ attempts = candidate + (IF useBearer /\ ~bearer THEN 1 ELSE 0))

\* A 401 on a feature probe or an explicit overflow must end this request.
AllowedRetries ==
  [][(attempts > 0 /\ attempts' > attempts) =>
       \/ (reply = "401" /\ attempts = 1 /\ ~useBearer /\ useBearer' /\ candidate' = candidate)
       \/ (reply = "400/422" /\ candidate' = candidate + 1 /\ useBearer' = useBearer)]_vars

OnlySuccessfulVariantPersists ==
  [][IF reply = "2xx" /\ completed' > completed
     THEN memory' = <<Candidates(rejected)[candidate], useBearer>>
     ELSE UNCHANGED memory]_vars

\* Weak fairness assumes each pending attempt eventually responds or cancels.
EventuallyDone == <>(completed = Requests)
====
