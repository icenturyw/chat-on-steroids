# Usage model attribution

The baseline estimate caps final frontend context at 400,000 tokens when the
observed account catalog offers any Pro model or Pro reasoning option, otherwise
256,000, times unique local tool calls divided by two. This account-wide ceiling
applies to ordinary and Pro models alike. Historical model usage is not availability
evidence. The cap is included in the returned Usage snapshot and cache revision, so
catalog changes recalculate existing totals. Recorded token totals and compaction
are unchanged.
A model switch changes attribution of subsequent calls; it does not
split the frontend context or increase the call count. Each call's day receives its
share of the frontend's final context.

Recorded event model and effort metadata establish chronological selection within a
frontend. Explicit call metadata overrides that call. Native user messages without
selection evidence reset inheritance; app-injected `input:` rows neither establish
nor reset it. Frontend changes, session starts and unattributed calls isolate the
selection. Missing historical selection is shown as **Model not recorded** with unknown
effort and no comparison rate by default, never assumed GPT-5.6 High. The usage cache version
10 rebuilds existing recorded sessions without changing the source recording.
A recorded model without effort stays effort-unknown rather than acquiring a default.
When a native question and a server-resolved final reply share the same recorded
turn, the final reply can refine model attribution for earlier calls in that
question. Conflicting replies, missing turn proof, later questions, unrelated
conversations and explicit per-call models are fenced: none may be overridden
using a guess. Model/effort in another session is not imported by time proximity.

For tool requests carrying `x-openai-session` without a request id, a selected
native message's exact structured `openai/session` can establish the browser owner.
Fiber and content retain only this bounded field and its message identity; the
bridge commits a one-way digest in the existing correlation ledger before ACK.
The kernel routes later calls to that exact browser/local-session epoch and rejects
contradictory request evidence. The conversation alias never supplies a request id
or a turn: those calls freeze their own proven native turn/model/effort before
execution. A result arriving after another turn starts retains that snapshot;
missing model proof cannot be filled from the newer picker. Without this exact
page evidence, opaque transport histories remain unknown rather than inheriting
another chat's picker or being retrospectively merged by time.

The existing versioned durable usage cache now stores daily model/effort totals.
Unchanged session revisions reuse them across process restarts. The revision includes
the store's canonical `historySeq`: enriching the same message with late model proof
invalidates its cached attribution even when text, activity time and event counts
stay unchanged. The shared metadata index retains this existing durable watermark;
Usage refreshes do not reread every metadata file. Changed revisions rebuild only
that session and removed recordings remove their cached contribution.
The model totals and daily totals derive from the same rows, without a second cache.

Usage displays model/effort token totals and cached-input equivalent costs.
The **Recorded messages by model** table counts native messages with recorded
model identities independently of tool calls, including chats with zero tool
calls. Its counts are not token attribution, provider bills or account limits;
a model that occurs there does not establish an unknown-model tool call's identity.
The existing formula editor offers a separate optional **Comparison rate for
unrecorded models** (`UsageFormula.unrecordedRate`). It is blank by default;
an explicitly entered number, including zero, compares only unknown-model tokens
without renaming the model, filling its effort, or changing source recordings.
The old `rates.unknown` entry is still ignored. This display preference shares
the existing localStorage formula; clearing it persists null and restores unknown
cost after reload. `comparisonTokens` marks the amount using this assumption,
the page explains the selected rate, and affected amounts display `≈` rather than
claiming a verified model price or a lower bound. Known but unpriced model IDs
remain unpriced until their own rate is entered.
The divisor, cost multiplier (default 1.2), and each model's USD-per-million cached-input
comparison rate are editable display preferences under one localStorage key.
Changing them projects cached baseline totals without rereading transcripts.
Verified Sol, Astra and GPT-5.5 rates initialize automatically from the shared
formula default. ChatGPT's exact `gpt-6` and `gpt-6-thinking` IDs use the explicitly
selected GPT-6 Sol comparison baseline ($0.20 per million cached input tokens),
labeled as a comparison in the rate editor. This is a price preference, not an API
identity alias; raw names and reasoning efforts, including `xhigh`, stay intact.
Saved exact rates, including zero or a deliberately cleared null, still win. Other
model rates remain unknown until entered. Partial costs expose the
unpriced token count and are never presented as a complete bill or official price.
The static Usage HTML owns the divisor and multiplier controls; renderer startup
only binds them. The obsolete comparison-model picker and published-price claims
were removed. Model rate fields are generated from the recorded model rows.

Validation: session-usage tests cover model switches, effort changes, duplicate
calls, unknown native selection, injected rows, frontend isolation, late revision
changes, persisted model-cache reuse, mutation isolation, and per-model formula
projection. Source tests and typechecking do not establish installed or browser proof.
The renderer interaction test loads the real HTML, changes divisor/multiplier/rates,
rejects an invalid divisor, verifies no recording refetch, and restores preferences.
Formula text, editable controls, rates and pricing sources now live in a native
collapsed details disclosure named "Edit cost formula". The total and model/day
breakdowns stay outside it. The same interaction test exercises opening/closing
the disclosure and verifies calculations still update. Known feature quotas use
human labels (Deep research, File uploads, Pasted text files, Image generation),
and missing model balance text no longer assumes a position for the quota rows.

## ChatGPT GPT-6 lanes, 7 October 2026

The account catalog lists GPT-6 as two lanes, and messages record them as such:
`gpt-6` (the picker's Instant, effort `none`) and `gpt-6-thinking` (Medium, High, Extra High).
`gpt-6` is ChatGPT's automatic lane: a message sent with it can be answered by
`gpt-6-thinking`, so the answer's model, not the selection, says which lane ran
(observed 2026-10-08). GPT-5.6 and
GPT-5.5 appear the same way (`gpt-5-6-instant` / `gpt-5-6-thinking`). Both lanes
count toward their generation in the weekly message split. `gpt-5-6-instant`
joins the existing `gpt-5-6` and `gpt-5-6-thinking` aliases of `gpt-5.6-sol`.
No official API identity has been established for ChatGPT's `gpt-6` lanes.
Their editable cost comparison now uses GPT-6 Sol's $0.20 cached-input baseline
by explicit product choice (1 November 2026), without equating either identity
with Sol or Astra. The [GPT-6 Sol model page](https://developers.openai.com/api/docs/models/gpt-6-sol)
was checked again on that date and still lists $0.20 per million cached input tokens.

## Official rate verification, 5 September 2026

The following official pages were searched and opened directly. These are Standard
short-context cached-input USD rates per million tokens, before the user's 1.2
comparison multiplier; they are suitable automatic comparison defaults:

| Exact model ID | Cached input | Official evidence |
| --- | --- | --- |
| `gpt-5.6-sol`, alias `gpt-5.6` | $0.40 | [Sol model page](https://developers.openai.com/api/docs/models/gpt-5.6-sol), Pricing; the introduction explicitly establishes the alias |
| `gpt-6-astra` | $1.00 | [Astra model page](https://developers.openai.com/api/docs/models/gpt-6-astra), Pricing |
| `gpt-5.5`, snapshot `gpt-5.5-2026-04-23` | $0.50 | [GPT-5.5 model page](https://developers.openai.com/api/docs/models/gpt-5.5), Pricing and Snapshots |

The [official pricing table](https://developers.openai.com/api/docs/pricing)
also distinguishes long-context rates: Sol cached input $0.80 and Astra $2.00.
Astra's model page identifies the threshold as more than 272K input tokens.
The app's configurable comparison formula is not an implementation of every API
service-tier, context-length, cache-write or residency billing condition.

No separate exact `gpt-6-pro` or `gpt-6-astra-pro` API price was established by
official model/pricing searches. Do not manufacture either alias. Astra's
[model guide](https://developers.openai.com/api/docs/guides/latest-model) explicitly
links its supported pro mode to the
[reasoning-mode documentation](https://developers.openai.com/api/docs/guides/reasoning#reasoning-mode).
That documentation says pro mode bills the aggregate model work at the selected
model's standard token rates, increasing token quantity rather than specifying a
separate per-token rate. Applying Astra's rate to a recorded Astra model with pro
mode is supported by those documents; equating an unverified ChatGPT UI model slug
with Astra is not. The reasoning-mode section still introduces itself through
GPT-5.6 examples, while the Astra guide links it explicitly.

The authorized implementation follow-up centralizes these four exact ID/alias
defaults in DEFAULT_USAGE_FORMULA. The renderer links the official sources and
verification date beside the editable formula. Existing saved edits override the
defaults; newly verified defaults fill previously absent models. Explicitly clearing
a rate persists null so it stays unpriced after restart. No GPT-6 Pro alias was added.

## GPT-6 Pro rate verified 2026-09-06
Added exact gpt-6-pro alias to the existing cached-input comparison formula at USD 1 per million tokens. Official Astra model page: https://developers.openai.com/api/docs/models/gpt-6-astra (input 10, cached input 1, output 50 USD per million; long-context premiums remain outside this comparison formula). ChatGPT naming: https://help.openai.com/en/articles/20001354-gpt-56-in-chatgpt identifies GPT-6 Pro as powered by GPT-6 Astra. This is the existing editable comparison estimate, not a ChatGPT subscription bill. No formula divisor/multiplier changes.


## Recorded picker pricing fixed 2026-09-07

The screenshot's `gpt-5-6-thinking` row was unpriced because the comparison and rate editor used the recorded ID directly. The provider picker fixture in `test/model-picker-state.test.ts` identifies that exact ID as GPT-5.6 Sol. The shared `usageRate` projection now resolves that exact ID to the Sol rate; the calculator and editor both use it. Recorded model IDs, effort, token cache, divisor and multiplier stay intact. An explicit per-ID edit, including zero or null, wins over the alias. Unknown and lookalike IDs remain unpriced.

Official Standard short-context cached-input rates were checked on 7 September 2026: [Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol) $0.40, [Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra) $0.20, [Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna) $0.02, [Astra](https://developers.openai.com/api/docs/models/gpt-6-astra) $1.00 and [GPT-5.5](https://developers.openai.com/api/docs/models/gpt-5.5) $0.50 per million tokens. Terra and Luna exact API IDs now have defaults. No speculative provider aliases were added. These remain editable comparison prices, with the existing context-length/service-tier limitations above.

The four model keys present in the current usage cache are `gpt-5-6-thinking`, `gpt-5.6`, `gpt-5.6-sol`, and `gpt-6-pro`; all now have a baseline. The screenshot's 427245 tokens project to $0.2050776, displayed as $0.21 at the default formula. The regression first failed with all 427245 tokens unpriced; then shared/renderer tests passed, including raw ID retention, unknown IDs, explicit rates, and clearing/reloading an alias rate without rereading recordings. Source and tests only; no package, installation or live UI proof was performed for this change.

## Rates rechecked 2026-09-27

Official Standard short-context cached-input rates were rechecked on 27 September 2026. Sol ($0.40), Terra ($0.20), Luna ($0.02), Astra ($1.00) and GPT-5.5 ($0.50) are unchanged. Two new models were added under their exact API IDs: [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol) at $0.20 and [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) at $0.01.

The ChatGPT IDs `gpt-5-5-instant` and `gpt-5-5-thinking`, labelled "5.5" in the live model catalog, were unpriced. They now alias `gpt-5.5`, the one GPT-5.5 API model with a cached-input rate. ChatGPT's plain `gpt-6` still has no alias, because which API model it corresponds to is not established.
