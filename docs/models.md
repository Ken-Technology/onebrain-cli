# Models: switch learning on, settings and recipes

Search, saves and access need no model from outside. Learning from sessions, access rules and session summaries do. This page is for whoever runs the server or administers the workspace: how to switch learning on, every setting, and entries for providers that were tried. What learning does is in [memory.md](memory.md#the-learning-loop).

## Switch it on

On the admin page, under Settings. Or with the command, by an admin who signed in as a person (`onebrain login`, which needs an identity provider on the server; a machine's own key is refused):

```bash
onebrain admin loop on --cap 500                      # cents a month, required; the server's default chain, batch mode
onebrain admin loop on --endpoint <name> --mode direct --cap 500
onebrain admin loop status                            # paused or not, sources waiting, this month's calls, pages, tokens, cost, and the money held for batches still running
onebrain admin loop set --cap 2000                    # also --endpoint <name>|default, --mode, --key-stdin, --clear-key
onebrain admin loop run --sources-since 2026-11-01    # read sessions captured before switch-on, inside the cap
onebrain admin loop off
```

`--key-stdin` reads the workspace's own key for the chosen endpoint from standard input; it is stored encrypted and never shown again.

## Settings

| Variable | What it does |
|---|---|
| `DATABASE_LOOP_URL` | The worker's connection as `onebrain_loop`. Without it the worker starts and the loop is off on this server. Locally: `postgres://onebrain_loop:onebrain_loop@127.0.0.1:54329/onebrain`. |
| `ONEBRAIN_LOOP_DB_PASSWORD` | The role's password, set by the migrate step. Defaults to `onebrain_loop` only while the database is on localhost. |
| `MODEL_ENDPOINTS` | The only model endpoints this server may call: a JSON list of at most 50 entries, one line in an environment file. Each `url` must pass the same check as embedding endpoints at start, or nothing starts. The API reads it too, and the key variables it names, to accept an endpoint and show whether the server has its key. An entry may carry `"verifier": { "precision": 0.93, "items": 100, "measuredAt": "2026-11-22" }`, a calibration as a verifier set by hand ([The quality check](measurements.md#the-quality-check)), which wins over the one the worker measures and records each week: without either, no memory is checked through that endpoint. Each item of `endpoints` on `GET` and `PUT loop/settings` says so as `verifierCalibrated`. |
| `MODEL_DEFAULT` | Comma-separated endpoint names, the default chain. An entry whose key is missing is skipped, and so is one on OpenAI's or Anthropic's own API while `MODEL_ALLOW_OPENAI_ANTHROPIC` is off. A call moves down the chain only after three endpoint failures in a row since the last success, and an entry rests while its latest failure is under ten minutes old. After three 429s in a row an entry with no other to hand over to (the only one of the chain that may be called, or a workspace's own endpoint) rests 30 seconds instead, or as long as `Retry-After` asks, at most ten minutes. A wrong answer never counts. Failures are counted per worker process and per workspace, so a restart starts at the first entry again. A workspace that names an endpoint of its own uses that one only: while it rests, the workspace's model work waits (no retry spent, `paused: endpoint` in status), and the first call after the rest is the probe. |
| `MODEL_ACCESS_RULES` | Comma-separated endpoint names from `MODEL_ENDPOINTS`: the models that check which access rules cover a memory, for every workspace that runs on the server's key, also one that chose another endpoint for learning. With two names both are asked about every rule, and a rule counts when either names it; one alone is asked twice, about half of the rules each time. Only a workspace with a key of its own keeps its own model for this. Unset, that check goes where every other call goes. While one of the entries is down, or has no key, the check waits and never asks another model, both statuses say so, and the rest of the loop goes on without a pause. Name models that hold the bars under [Access rules quality](measurements.md#access-rules-quality); `apps/cli/src/server/settings.ts` has the entries. |
| `MODEL_ACCESS_QUICK` | One endpoint name from `MODEL_ENDPOINTS`: the model that takes a quick look at old memories in the preview of an access rule, before the models of `MODEL_ACCESS_RULES` are asked about what it names ([How far a rule looks](measurements.md#how-far-a-rule-looks)). It is called as its entry says. Unset, it is the first of `MODEL_ACCESS_RULES` with thinking off, which is the model that was measured. A workspace with a key of its own keeps its own model for this too, with thinking off. It decides nothing, and without its key or its answer the others are asked about every memory. |
| `MODEL_ALLOW_PRIVATE` | `true` allows `http` and private addresses, for a self-hosted model or the fake model. |
| `MODEL_ALLOW_OPENAI_ANTHROPIC` | `true` allows calls to OpenAI's and Anthropic's own APIs (`api.openai.com`, `api.anthropic.com`). Off by default: the default chain passes over such an entry as over one with no key, a workspace that chose one waits, and the loop does not switch on to one. |
| `LOOP_THRESHOLDS` | A JSON object over the defaults, for example `{"maxItems":5,"archiveDays":120}`. Keys: `windowTokens`, `toolOutputMax`, `toolOutputKeep`, `maxItems`, `itemTextMax`, `quoteMax`, `mergeFloor`, `mergeNeighbours`, `targetFloor`, `tickSources`, `callTimeoutMs`, `fallbackFailures`, `fallbackWindowMs`, `verifyMinConfidence`, `verifierMinPrecision`, `verifierMinItems`, `reverifyDays`, `verifyUseDays`, `dreamMinNew`, `dreamQuietMinutes`, `dreamEveryHours`, `archiveDays`. Any other name is refused. `verifyMinConfidence` (0.7), `verifierMinPrecision` (0.9) and `verifierMinItems` (100) cannot be lowered: a lower value is taken as the floor. Names an older version read are accepted and do nothing (`packages/domain/src/loop/thresholds.ts`). |
| `RECALL_MIN_CONFIDENCE` | 0 to 1, default 0.6: the lowest confidence the brief's top memories include. Set where `onebrain recall` runs, the lowest it shows; unset, the recall mode's own rule decides (0.5, an import 0.45, tentative up to 0.6). |
| `RECALL_EMBED_WAIT_MS` | How many milliseconds a recall (`mode: "recall"`, what `onebrain recall` asks before a prompt) waits for its query's vector before it answers on words alone, with `vector: false`. Unset: 500 in a workspace whose vectors come from a remote endpoint, and as long as the embedder itself waits (2 s) in a workspace on the local model, whose queries stand behind the document it is embedding. The API knows a workspace's model from the last query vector it got for it, so until the first one after a start it waits the 2 s. Set, it holds for every workspace: `3000` has every recall wait as long as the embedder, and a server on the local model takes the short wait with, say, `800`. A whole number from 1 to 2,147,483,647, the longest timer Node sets: with any other value the API does not start. Set on the API. |
| `LOOP_CONCURRENCY` | How many `loop-extract` jobs, and how many `loop-merge` jobs, the worker runs at once: 1 to 64, default 1, which is one of each as before the setting. Each job has one model call out at a time, so at most 2 x `LOOP_CONCURRENCY` calls are out together. What it changes: the month's spend can pass the cap by the calls that were out when it was reached (a call is counted when it comes back), never by more; calls that fail together count as one failure toward `fallbackFailures`, so an outage costs up to `fallbackFailures` x 2 x `LOOP_CONCURRENCY` failed calls before the endpoint rests; and two merges at once never save near-duplicates of each other, because a candidate close to one that another merge is labelling waits for that merge and for its memory to be embedded (`packages/domain/src/loop/merge-claims.ts`). The failure counts and the merge rule live in the worker process, so run one worker. The tick adds and sends `tickSources` rows for each reader every 5 minutes, so that threshold needs no change with it. At 1 every endpoint failure counts, as before. A backfill wants more than a steady state. |

An entry of `MODEL_ENDPOINTS` names the environment variable that holds its key (`keyEnv`), never the key. Prices are USD per million tokens and count even while a provider's credits are free. Two examples, an OpenAI-compatible endpoint (an invented one) and Anthropic (called only with `MODEL_ALLOW_OPENAI_ANTHROPIC=true`):

```json
[
  {
    "name": "house-model",
    "url": "https://models.example.com/v1",
    "shape": "openai",
    "model": "example/extractor-small",
    "keyEnv": "HOUSE_MODEL_KEY",
    "body": { "reasoning_effort": "none" },
    "batch": "openai",
    "prices": { "input": 0.05, "cachedInput": 0.005, "output": 0.15, "batchFactor": 0.5 }
  },
  {
    "name": "haiku",
    "url": "https://api.anthropic.com/v1",
    "shape": "anthropic",
    "model": "claude-haiku-5-5",
    "keyEnv": "ANTHROPIC_API_KEY",
    "body": { "thinking": { "type": "disabled" } },
    "batch": "anthropic",
    "prices": { "input": 0.10, "cachedInput": 0.01, "output": 0.50, "batchFactor": 0.5 }
  }
]
```

The `url` is the base a request's path is added to (`/chat/completions` for `openai`; `/messages` for `anthropic`, which also gets its `anthropic-version` header). `headers` and `body` are sent with every request (a service tier, reasoning off); a `body` field set to `null` is left out of the request, and a header that carries a key (`authorization`, `x-api-key`, `api-key`) is refused at start. `batch` is the endpoint's batch kind (`openai`, `anthropic`, or `none` for direct calls at low priority); `strict` (default `true`) asks for strict structured output; `timeoutMs` (1,000 to 300,000) is how long a call to this entry may take, in place of the loop's `callTimeoutMs` (60 seconds), for a model that thinks. Locally, `node packages/domain/test/models/fake-model.ts --port 9100` serves scripted answers: an entry with `"url": "http://127.0.0.1:9100/v1"` and `MODEL_ALLOW_PRIVATE=true` points the loop at it.

To compare models on labeled items, see [The quality check](measurements.md#the-quality-check).

## Recipes

Entries of `MODEL_ENDPOINTS` and embedding settings for three providers. Each chat entry ran through `scripts/eval-loop.ts` with the invented set (`--task extract` on `invented-extract.jsonl`); `found`, `junk` and the rest are that table's columns. Each embedding model ran through `createRemoteEmbedder` (`packages/domain/src/embeddings/remote.ts`) with a question, its paraphrase and an unrelated text: it passes with 1,024 numbers per vector and the paraphrase closer to the question than the unrelated text (cosine similarity, given as paraphrase / unrelated). Prices are USD per million tokens as `prices` takes them, read on the date given. An embedding endpoint goes in `EMBEDDINGS_REMOTE_URL` with `EMBEDDINGS_REMOTE_MODEL` and `EMBEDDINGS_REMOTE_KEY`, or in `EMBEDDINGS_ALLOWED_ENDPOINTS` for a workspace admin to pick with a model and key of their own (`PUT settings/embeddings`). The similarity floor (0.3) was set for the local model, and the unrelated text scored 0.29 to 0.35 with the models below, so run [Compare embedding providers](measurements.md#compare-embedding-providers) on a workspace's own questions before switching it.

**Melious** (EU-hosted, OpenAI-compatible, key `sk-mel-...`):

```json
{
  "name": "melious",
  "url": "https://api.melious.ai/v1",
  "shape": "openai",
  "model": "deepseek-v4-flash-0731",
  "keyEnv": "MELIOUS_API_KEY",
  "body": { "reasoning_effort": "none" },
  "batch": "none",
  "prices": { "input": 0.11, "cachedInput": 0.022, "output": 0.275 }
}
```

- Tested 2026-11-21: extract on all 26 items found 21 of 27 labels, 21 of 23 outputs supported, no failed call ($0.0014).
- **Prices.** Melious lists EUR without VAT (`GET /v1/models?include_meta=true`, 2026-11-21: €0.10 input, €0.02 cached, €0.25 output), converted at the ECB rate of 2026-11-20, 1.0990 USD to the euro. A model with no cached price bills cached input at the input price.
- **Reasoning.** `"reasoning_effort": "none"` turns thinking off for the DeepSeek and Gemma models; without it most output tokens go to reasoning.
- **Others that passed the same run**, each with the same `body`: `deepseek-v4.1-flash` (0.22, 0.011, 1.099; 24 of 27), `gemma-4-31b` (0.11, 0.022, 0.33; 21 of 27) and `glm-5.3-flash` (0.11, 0.022, 0.44; 18 of 27). Every Melious chat model lists `json_schema: true` in `_meta.capabilities`. On 2026-11-21 most other listed models, `gpt-oss-20b` and `mistral-small-3.2-24b-instruct` among them, answered 503 `No providers match the specified filters`.
- **Anthropic shape.** Melious also serves `/v1/messages` and takes the key in `x-api-key`. Tested 2026-11-21: the same entry with `"shape": "anthropic"` and `"body": { "thinking": { "type": "disabled" } }` found 7 of 9 on `extract --limit 5` (4 junk).
- **Batch.** Tested 2026-11-21: with `"batch": "openai"`, a batch of two requests sent through `batch-openai.ts` finished within 10 seconds, both answers parsed, and its files were deleted. Melious gives no discount for a batch (leave `batchFactor` out) and its docs say `reasoning_effort` has no effect there, so direct calls cost less.
- **Embeddings:** `EMBEDDINGS_REMOTE_URL=https://api.melious.ai/v1`, `EMBEDDINGS_REMOTE_MODEL=qwen3-embedding-8b`, the Melious key in `EMBEDDINGS_REMOTE_KEY`. Tested 2026-11-21: 1,024 numbers (Melious cuts the model's 4,096 to the `dimensions` One Brain sends), 0.93 / 0.29, €0.01 a million tokens. Untested: `bge-m3`, `multilingual-e5-large`, `multilingual-e5-large-instruct` and `bge-multilingual-gemma2` answered 503 `No providers match the specified filters` on 2026-11-21.

**Vercel AI Gateway** (OpenAI Chat Completions and Anthropic Messages on one base, model ids `provider/model`):

```json
[
  {
    "name": "gateway",
    "url": "https://ai-gateway.vercel.sh/v1",
    "shape": "openai",
    "model": "reflection/beam-free",
    "keyEnv": "AI_GATEWAY_API_KEY",
    "batch": "none",
    "prices": { "input": 0, "cachedInput": 0, "output": 0 }
  },
  {
    "name": "gateway-messages",
    "url": "https://ai-gateway.vercel.sh/v1",
    "shape": "anthropic",
    "model": "reflection/beam-free",
    "keyEnv": "AI_GATEWAY_API_KEY",
    "batch": "none",
    "prices": { "input": 0, "cachedInput": 0, "output": 0 }
  }
]
```

- Tested 2026-11-21, the wiring only, on the Gateway's free model: both shapes answered the loop's strict schema (`/v1/chat/completions` and `/v1/messages`, the key as a bearer token and in `x-api-key`), and found 2 of 2 on `extract --limit 2`, at $0.00 by the Gateway's spend report. A `body` of `{ "providerOptions": { "gateway": { "only": ["reflection"] } } }` passed through. The other free model, `nvidia/nemotron-3.5-lightning-free`, ignored the schema.
- **Not for real content.** The free model's provider may keep and train on what it is sent (`no_training: none` in the Gateway's model list). For a workspace, change `model` and `prices`, for example `deepseek/deepseek-v4-flash` at 0.13 input, 0.028 cached and 0.26 output (the Gateway's model list, 2026-11-20). Untested: these tests used no paid call.
- **Gateway options** go in `body` as `providerOptions.gateway`: `order` and `only` pick providers, `models` lists fallback models, and `zeroDataRetention: true` routes only to providers that keep nothing (it needs a paid Gateway account, and answers 400 when no such provider serves the model). Untested apart from `only`.
- **Batch.** The Gateway's batch API is early access: `"batch": "none"`.
- **Embeddings:** `EMBEDDINGS_REMOTE_URL=https://ai-gateway.vercel.sh/v1` with `alibaba/qwen3-embedding-0.6b` (0.01 a million tokens, 1,024 numbers) or `openai/text-embedding-3-small` (0.02; the Gateway passes on the `dimensions` One Brain sends). Untested: no free model embeds, and these tests used no paid call.

**Cloudflare Workers AI** (OpenAI-compatible, `@cf/...` models, an API token that may use Workers AI on the account):

```json
{
  "name": "workers-ai",
  "url": "https://api.cloudflare.com/client/v4/accounts/<account_id>/ai/v1",
  "shape": "openai",
  "model": "@cf/mistralai/mistral-small-3.1-24b-instruct",
  "keyEnv": "CLOUDFLARE_API_TOKEN",
  "batch": "none",
  "prices": { "input": 0.351, "cachedInput": 0.351, "output": 0.555 }
}
```

- Tested 2026-11-21: extract on all 26 items found 23 of 27, 24 of 28 outputs supported, no failed call ($0.0102).
- **Prices.** Cloudflare's Workers AI price list, 2026-11-21. Workers AI bills neurons, $0.011 a thousand past 10,000 free a day; the token prices are the same amounts. No cached price: `cachedInput` is the input price.
- **Structured output.** Cloudflare documents JSON schema mode for a few older models only and says it cannot guarantee the schema. In these runs every model below answered the schema on the OpenAI-compatible endpoint, with nothing dropped as `shape`.
- **Others:** `@cf/zai-org/glm-4.7-flash` (0.06, 0.06, 0.40) with `"body": { "chat_template_kwargs": { "enable_thinking": false } }`, without which it writes prose: 22 of 27 with 15 junk and one failed call. `@cf/google/gemma-4-26b-a4b-it` (0.10, 0.10, 0.30) with the same `body`: 18 of 27. `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (0.293, 0.293, 2.253): 7 of 9 on `extract --limit 5`. Not usable on 2026-11-21: `@cf/openai/gpt-oss-20b` answered `-1.1e+308`, `@cf/deepseek-ai/deepseek-v4.1-flash-1017` answered a citation placeholder instead of the facts, and `@cf/qwen/qwen3-30b-a3b-fp8` and `@cf/zai-org/glm-5.3-flash` answer 410 (deprecated 2026-11-20).
- **Anthropic shape.** Untested: Cloudflare's `/messages` serves third-party models through its AI Gateway, which bill.
- **Batch.** Workers AI's async batch API is its own, not OpenAI's: `"batch": "none"`.
- **Embeddings:** `EMBEDDINGS_REMOTE_URL=https://api.cloudflare.com/client/v4/accounts/<account_id>/ai/v1`, `EMBEDDINGS_REMOTE_MODEL=@cf/baai/bge-m3`, the token in `EMBEDDINGS_REMOTE_KEY`. Tested 2026-11-21: 1,024 numbers, 0.93 / 0.35, 0.012 a million tokens. `@cf/qwen/qwen3-embedding-0.6b` also passed: 1,024 numbers, 0.88 / 0.31, 0.012 a million tokens. Workers AI accepts the `dimensions` field One Brain sends. A model name may start with `@` for these names, and nowhere else: the model id joins model and endpoint with an `@`.
