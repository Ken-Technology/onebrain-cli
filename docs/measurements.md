# Measurements

What was measured, when, and how to measure it again: which embedding model finds more, how well learning, search and recall do, how search behaves at two million memories, and how well the models keep the access rules. Run these before you change a number they set. None of them runs in CI.

The sizes are synthetic: the texts are invented, and the big crowds of vectors are made up from them. The timings were taken on a shared machine under load, so they compare with each other and are no promise for another machine.

## Compare embedding providers

`scripts/compare-embeddings.ts` tells you which embedding setup finds more: the local model or a remote OpenAI-compatible one. It runs as the operator (`DATABASE_URL`, `ONEBRAIN_KEK_FILE`, like migrate and backup), so it measures the whole workspace.

```bash
node --env-file=.env scripts/compare-embeddings.ts --workspace <slug> --questions <file.jsonl> \
  [--endpoint <url>] [--model <name>]
```

- **Questions:** one JSON object per line, `{ "question": "...", "expected": ["notes/pricing.md", "<memory id>"] }`. `expected` lists the paths or memory ids a good answer finds.
- **Remote:** only with `--endpoint`, which must be on the allowlist (`EMBEDDINGS_REMOTE_URL` or `EMBEDDINGS_ALLOWED_ENDPOINTS`); the model defaults to `EMBEDDINGS_REMOTE_MODEL`. When the endpoint and model are the workspace's own, it uses the workspace's own key, as the worker does. Otherwise `EMBEDDINGS_REMOTE_KEY` goes only to `EMBEDDINGS_REMOTE_URL`, and any other endpoint gets no key. Keys never come from a flag. Without `--endpoint`, only local runs. Add `EMBEDDINGS_ALLOW_PRIVATE=true` for a self-hosted model on a private address.
- **Columns:** `provider` is `local` or `remote`; `recall@5` and `recall@10` are, per question, the share of `expected` found in the first 5 or 10 results, averaged over the questions. Under the table: the similarity floor (0.3, which was set for the local model) and the share of questions where the vector half returned nothing for each provider. A high share for one provider means the floor suits its scores badly.
- **Private content stays out:** for a model that is not the workspace's own, it embeds only shared chunks, never files under `me/` or memories with no folder, and private results do not count toward that model's recall. The footer says how many chunks it left out.
- **It changes nothing a user sees:** it adds rows only for a model that is not the workspace's own, deletes exactly those in a `finally`, and never touches the workspace's setting. Each question leaves one `search` audit row.

## The quality check

`scripts/eval-loop.ts` runs one task of the learning loop over a labeled set and prints, per model, what it found and what it cost. It needs no database and no running server: the `extract` task runs the worker's own steps on each item (the redaction capture applies, the window cutter, the prompt, the model call, the drop rules).

```bash
node scripts/eval-loop.ts --task extract --set scripts/eval/sets/invented-extract.jsonl --endpoint fake
```

- **The set:** one JSON object per line, `{ "id": "...", "kind": "session" | "upload", "text": "...", "keep": ["...", ...] }`. `keep` is what a careful person would keep from `text`, as short statements, and is empty when nothing is worth keeping. `scripts/eval/sets/invented-extract.jsonl` holds 26 invented items for the tests. A set of your own stays outside the repository.
- **`--endpoint`:** required, with no default; repeat it to compare models in one run. `fake` answers from each item's own labels with no network, so it checks the script, not a model. Any other name must be an entry of `MODEL_ENDPOINTS`, called with the key in the variable its `keyEnv` names (`MODEL_ALLOW_PRIVATE=true` for one on a private address). `LOOP_THRESHOLDS` applies as in the worker. `--limit <n>` runs the first `n` items.
- **The columns:** `found` is the labels some output supports, `supported` the outputs that support a label, `junk` the outputs that support none, `dropped by rule` what the worker's own rules threw away, and `failed calls` the calls that came back wrong or not at all. Then the text read (characters, and pages of 3,000 characters as `GET loop/status` counts them), tokens, and the cost at the entry's list prices, a wrong answer the endpoint was paid for included: in total, per item and per page. Under the table, one line per endpoint splits `dropped by rule` by reason, each with its share of the items the model answered: `shape` (not an item), `extra` (past the eighth), `quote` (not in the text, or too short), `length` (too long), `empty`, `hidden` (text that hides a value from the redactor, so it cannot be stored), `prompt` (restates the prompt) and `duplicate` (a repeat in the same answer). So the `hidden` share is the items the redactor could not make safe, out of every item the model answered, kept or dropped.
- **A rough judge:** an output supports a label when the two share at least half their words, stop words left out. That is a rough judge, so read the misses yourself: `--json` prints every item's labels, outputs and matches on stdout, and the table on stderr.

**A real run** is done by hand, with a set of your own from real sessions, 150 labeled items for example. This example uses an OpenAI-compatible provider; the server refuses OpenAI and Anthropic while `MODEL_ALLOW_OPENAI_ANTHROPIC` is off (see [Settings](models.md#settings)). Keep the set and the run's output outside the repository, for example in `~/onebrain-eval/`, and take the key from a password manager into the environment of that one command only, never into a file, `.env` or a shell profile:

```bash
export MODEL_ENDPOINTS='[{"name":"example","url":"https://api.example.com/v1","shape":"openai","model":"deepseek-ai/DeepSeek-V4.1-Flash-1017","keyEnv":"EXAMPLE_API_KEY","body":{"reasoning_effort":"none"},"batch":"none","prices":{"input":0.07,"cachedInput":0.005,"output":0.22}}]'
EXAMPLE_API_KEY="$(<your password manager's read command>)" \
  node scripts/eval-loop.ts --task extract --set ~/onebrain-eval/extract.jsonl --endpoint example --limit 5
EXAMPLE_API_KEY="$(<your password manager's read command>)" \
  node scripts/eval-loop.ts --task extract --set ~/onebrain-eval/extract.jsonl --endpoint example --json > ~/onebrain-eval/example-extract.json
```

Start with `--limit 5`. Empty answers or many failed calls mean the entry needs another reasoning field, or `"strict": false` if the endpoint refuses strict structured output; timeouts mean the endpoint does not answer within the loop's 60 seconds. A refused key (401 or 403) stops the run with exit 1. The text sent is redacted first, as captured sessions are. The `--json` file holds the labels and what the model kept, redacted as the worker would store it: keep it next to the set.

**The verifier** (`--task verify`, for example `node scripts/eval-loop.ts --task verify --set packages/domain/src/verify/calibration-set.jsonl --endpoint <name>`) measures an endpoint as the loop's verifier on 100 labeled items: precision is the share of its confident "supported" answers that are right. It prints a line `verifier: {"precision":...,"items":...,"measuredAt":"YYYY-MM-DD"}`. The worker runs the same measurement itself, weekly, on each endpoint the loop uses and records it in `verifier_calibrations`; that object recorded as `verifier` on the endpoint's entry in `MODEL_ENDPOINTS` overrides it. A memory is checked only through an endpoint with precision 0.9 or more on 100 items or more; until then it stays `waiting`.

**The team-memory benchmark.** `node scripts/team-bench.ts --endpoint fake` builds a synthetic team (four people, two agents, open and restricted folders, private items, three contradictions between a person and another person's agent) on a local stack, asks sixteen questions as their askers, and prints recall@5, leaks (must be 0), contradiction accuracy, and checked vs unchecked memories. `--endpoint fake-uncalibrated` shows the same run with no memory checked; `--json <file>` writes the whole report. It exits 0 when nothing leaked, 1 when anything leaked, 2 on a usage error and 3 when the run failed. It needs the test Postgres (`ONEBRAIN_LOCAL_DB_PASSWORD`, as for the tests) and runs on the fake embedder, so only full text ranks. The data is in `scripts/eval/team-bench/`.

## Search quality

`node scripts/eval-search.ts` scores One Brain's own hybrid search offline: it loads the synthetic workspace in `scripts/eval/search-workspace/` (20 files, 30 memories) into a throwaway test database, indexes it as the worker does and runs the 57 questions in `scripts/eval/sets/search-questions.jsonl`, printing recall@5 and recall@10. It needs the test Postgres (see [Check it](../README.md#check-it)). `EMBEDDINGS=fake` runs it without the model;

| provider | recall@5 | recall@10 | search p50 | search p95 |
|---|---|---|---|---|
| local | 90.4% | 100.0% | 43 ms | 80 ms |

Recorded on the local model on 2026-11-23 (`EMBED_THREADS` 3; search times leave out the query's embedding). The vector half answered every question. Across three runs recall@5 was 88.6% to 90.4%: one question moves across the top-5 cut, likely because each run makes a new database with new ids and search breaks equal scores by id. On the fake embedder the 37 word questions score 89.2% at recall@5 and 100.0% at recall@10.

Run again on 2026-12-25 with the local model: 86.8% and 98.2%, twice, and 86.8% to 88.6% and 98.2% on the code before DEV-33138. So the drop since November is not that change: these 50 items are ranked exactly, and it only moved the walk of an index.

## Recall quality

`onebrain recall` puts up to three memories in front of every prompt, and nothing when nothing fits. A change to what it shows (the bar, the ranking) ships on two measurements. Never run either against a live server.

`node scripts/eval/recall.ts` measures what it shows: it loads an invented team's 278 memories (`scripts/eval/sets/recall-memories.jsonl`) into a throwaway test database at known trust levels and runs 209 prompts (`recall-questions.jsonl`, 64 of them with nothing worth showing) through recall's own search. 64 of the memories are notes a harness kept, as `onebrain connect` imports them: private, up to a page long, 3 of them another person's; 39 are about some prompt and the rest only come near one. It needs the test Postgres (see [Check it](../README.md#check-it)) and takes about a minute; `--details` adds the ids shown for each prompt. A hash of each prompt's id puts two thirds of them in the part to tune on (132) and holds a third back (77), which only `--held` prints: tune on the first, and look at the second once, at the end. `--filler 20000` adds 20,000 invented memories about other customers, projects and people, made from templates, not a model, 2% of them another person's private ones, and 2,000 more notes of a harness, about other projects, as imports: a real team's hundred thousand put more memories near any prompt. The first such run embeds them, an hour or more on the local model and two minutes on a remote one; later runs read the vectors from `$TMPDIR/onebrain-eval-vectors` and take about 4 minutes each. `--remote` embeds through `EMBEDDINGS_REMOTE_URL`, `EMBEDDINGS_REMOTE_MODEL` and `EMBEDDINGS_REMOTE_KEY`, as a server with a remote model does, and sends only the invented texts: run it before a workspace moves to another model or endpoint, and add the model's row to `RECALL_BARS`. `--runs 3` loads everything three times and prints the worst of each number, since today's search breaks equal scores by chunk ids that are new in each run. `--timings` then times each step of both requests, one search at a time, as a caller whose searches record their use and audit event.

The variants are `today` (what `onebrain recall` asked before: floor 0.6, three results), `floor-0.5` (a lower floor and nothing else), `no imports` (the recall mode with a floor of 0.5, which is the mode as it was before it showed imports), `recall` (`mode: "recall"`, see **Recall mode.** under [Search, recall and trust](memory.md#search-recall-and-trust)), `onebrain recall` (the mode after the CLI's quiet list), `today`, `no imports` and `recall` with the embedding failed, and the last two with the model hidden from the table, which measures the rule for a model nobody tuned. Recall ships on the held-back part: recall@3 at least 75%, quiet at least 80%, junk at most 50%, no leak, and no row worse than today's on any of the four. Worst of 3 runs, recorded on 2026-12-25 on both models in the table: `8B` is `qwen3-embedding-8b` at Melious, and `0.6B` the local model.

| model | part | filler | variant | recall@3 | junk | tentative (under 0.6) | quiet when nothing fits | shown | leaks |
|---|---|---|---|---|---|---|---|---|---|
| 8B | tuned on | none | today | 47.3% | 85.4% | 0.0% | 0.0% | 396 | 0 |
| 8B | tuned on | none | no imports | 74.3% | 27.1% | 49.0% | 92.7% | 96 | 0 |
| 8B | tuned on | none | recall | 82.4% | 23.1% | 54.6% | 92.7% | 108 | 0 |
| 8B | tuned on | 20,000 | today | 43.9% | 84.9% | 0.0% | 7.3% | 357 | 0 |
| 8B | tuned on | 20,000 | no imports | 70.9% | 32.7% | 53.5% | 95.1% | 101 | 0 |
| 8B | tuned on | 20,000 | recall | 79.1% | 30.2% | 59.5% | 92.7% | 116 | 0 |
| 8B | held back | none | today | 42.4% | 86.1% | 0.0% | 0.0% | 231 | 0 |
| 8B | held back | none | no imports | 66.3% | 29.2% | 55.4% | 95.7% | 65 | 0 |
| 8B | held back | none | recall | 83.7% | 24.7% | 62.3% | 95.7% | 77 | 0 |
| 8B | held back | 20,000 | today | 43.5% | 85.7% | 0.0% | 8.7% | 217 | 0 |
| 8B | held back | 20,000 | no imports | 64.1% | 38.0% | 50.7% | 100.0% | 71 | 0 |
| 8B | held back | 20,000 | recall | 79.3% | 32.9% | 58.5% | 100.0% | 82 | 0 |
| 0.6B | tuned on | none | today | 46.6% | 86.3% | 0.0% | 0.0% | 393 | 0 |
| 0.6B | tuned on | none | no imports | 68.9% | 34.9% | 51.4% | 80.5% | 109 | 0 |
| 0.6B | tuned on | none | recall | 77.0% | 31.5% | 57.3% | 80.5% | 124 | 0 |
| 0.6B | tuned on | 20,000 | today | 31.8% | 89.7% | 0.0% | 12.2% | 350 | 0 |
| 0.6B | tuned on | 20,000 | no imports | 62.8% | 43.3% | 50.4% | 82.9% | 120 | 0 |
| 0.6B | tuned on | 20,000 | recall | 70.9% | 42.0% | 57.8% | 78.0% | 141 | 0 |
| 0.6B | held back | none | today | 39.1% | 88.2% | 0.0% | 0.0% | 229 | 0 |
| 0.6B | held back | none | no imports | 70.7% | 42.9% | 61.9% | 82.6% | 84 | 0 |
| 0.6B | held back | none | recall | 81.5% | 39.1% | 65.2% | 82.6% | 92 | 0 |
| 0.6B | held back | 20,000 | today | 34.8% | 88.5% | 0.0% | 13.0% | 210 | 0 |
| 0.6B | held back | 20,000 | no imports | 66.3% | 43.8% | 57.5% | 91.3% | 80 | 0 |
| 0.6B | held back | 20,000 | recall | 79.3% | 39.6% | 62.6% | 91.3% | 91 | 0 |

`no imports` to `recall` is what showing imports changed (DEV-32630). On the held-back part it finds 11 to 17 points more, with less junk and the same quiet. The gain is the notes. The answers that are not imports stay, but for one: a note on the same subject takes its third place on the local model without filler. Junk and quiet stay within the bar in every held-back row. On the part tuned on, the local model with the filler is quiet on 78.0%, from 82.9%.

The rows with the filler hang on how the nearest are found. Up to 20,000 vectors that the caller may read are ranked exactly, and more are walked in an index, which is approximate (`nearest` in `packages/domain/src/search/query.ts`); this crowd is over that line. The 8B rows are with the lists index built, as `--lists 220` does: recall finds 79.3% on the held-back part, what the same crowd ranked exactly finds too (one run). Before DEV-33138 the walk of the HNSW index brought back the nearest memory of all in about 65% of the searches, and recall found 72.8%, under the bar. Until the lists are built the walk goes through the HNSW index at its highest setting, and recall finds 75.0% there, just on the bar (held back: junk 33.8%, quiet 100.0%; on the other part 77.7%, 30.7% and 92.7%). [The nearest memory at size](#the-nearest-memory-at-size) has the reason and the larger sizes. With the 100 distances and the counts in a sixteenth (DEV-33138, worst of 3 runs) `recall` finds as much: 83.7% held back without filler (junk 25.6%, quiet 95.7%) and 79.3% with it (junk 31.3%, quiet 100.0%). One number is worse than with the old walk: on the part tuned on, recall is quiet on 92.7% with the filler, from 95.1%. That is one prompt of 41, with the lists and with the HNSW index at its highest setting alike. The local model's rows with the filler are from before the change and were not measured again. Without the filler every vector is ranked exactly, so nothing changes: run again on the 8B model, `recall` finds 81.1% and, held back, 83.7%, the same with the code before the change. The first is a prompt or two under its row, which other vectors of the same texts gave.

An import must share three stems while it is under 0.5. Shown like any other tentative memory, with no limit of its own, imports kept recall@3 but not the quiet: on the part tuned on, quiet fell from 80.5% to 63.4% on the local model and from 92.7% to 82.9% on the 8B one without filler, and from 90.2% to 68.3% and 95.1% to 80.5% with it. A page of notes shares two words with most prompts. Tried on the part tuned on, against three stems: a higher bar for imports (0.02 to 0.3 more), a larger share of the prompt's words (0.2 to 0.5), a higher similarity (0.02 to 0.1 more) and two or four stems. Three stems kept the most recall and showed the least junk.

The recordings before imports, on 214 memories and 177 prompts, also compared leaving out the words the caller may read in more than 2,000 memories, counted as the caller (see **Recall mode.**), with leaving out what the table's statistics called common: recall@3 on the held-back part with filler was the same (79.7% on both models), junk 29.3% both ways on the 8B model and 37.3% from 39.1% on the local one.

With the CLI's quiet list (`onebrain recall`) the held-back part is quiet on 95.7% without filler and 100.0% with it on the 8B model, and on 87.0% and 95.7% on the local one. With the embedding failed (the worst of both models' runs, since no vector is read):

| part | filler | variant | recall@3 | junk | tentative (under 0.6) | quiet when nothing fits | shown | leaks |
|---|---|---|---|---|---|---|---|---|
| tuned on | none | today | 39.9% | 83.9% | 0.0% | 41.5% | 273 | 0 |
| tuned on | none | no imports | 57.4% | 34.1% | 47.6% | 95.1% | 82 | 0 |
| tuned on | none | recall | 62.8% | 43.1% | 65.5% | 78.0% | 116 | 0 |
| tuned on | 20,000 | today | 29.7% | 78.4% | 0.0% | 80.5% | 148 | 0 |
| tuned on | 20,000 | no imports | 19.6% | 13.0% | 56.5% | 100.0% | 23 | 0 |
| tuned on | 20,000 | recall | 19.6% | 12.5% | 58.3% | 100.0% | 24 | 0 |
| held back | none | today | 37.0% | 84.6% | 0.0% | 34.8% | 175 | 0 |
| held back | none | no imports | 54.3% | 46.7% | 52.0% | 91.3% | 75 | 0 |
| held back | none | recall | 67.4% | 48.4% | 67.4% | 87.0% | 95 | 0 |
| held back | 20,000 | today | 32.6% | 78.7% | 0.0% | 60.9% | 108 | 0 |
| held back | 20,000 | no imports | 25.0% | 25.0% | 66.7% | 100.0% | 24 | 0 |
| held back | 20,000 | recall | 31.5% | 24.1% | 72.4% | 100.0% | 29 | 0 |

Without an embedding three rare words let an import in, and a word is rare when at most 50 memories hold it. The filler's notes use the same few words again and again, so with them few words are rare: recall finds less than today does (31.5% against 32.6% held back, 19.6% against 29.7% on the other part), shows a third of the junk or less, and stays quiet. Without filler, imports cost quiet on the part tuned on (95.1% to 78.0%).

With the model hidden from the table, so recall uses its rule for a model nobody tuned:

| model | part | filler | variant | recall@3 | junk | tentative (under 0.6) | quiet when nothing fits | shown | leaks |
|---|---|---|---|---|---|---|---|---|---|
| 8B | tuned on | none | no imports | 58.1% | 10.3% | 50.0% | 97.6% | 58 | 0 |
| 8B | tuned on | none | recall | 66.2% | 24.1% | 66.7% | 78.0% | 87 | 0 |
| 8B | tuned on | 20,000 | no imports | 52.0% | 13.2% | 49.1% | 100.0% | 53 | 0 |
| 8B | tuned on | 20,000 | recall | 60.1% | 28.6% | 67.9% | 82.9% | 84 | 0 |
| 8B | held back | none | no imports | 48.9% | 26.5% | 51.0% | 91.3% | 49 | 0 |
| 8B | held back | none | recall | 66.3% | 25.4% | 61.9% | 87.0% | 63 | 0 |
| 8B | held back | 20,000 | no imports | 42.4% | 25.6% | 46.2% | 95.7% | 39 | 0 |
| 8B | held back | 20,000 | recall | 57.6% | 25.9% | 61.1% | 95.7% | 54 | 0 |
| 0.6B | tuned on | none | no imports | 57.4% | 8.6% | 51.7% | 97.6% | 58 | 0 |
| 0.6B | tuned on | none | recall | 65.5% | 20.5% | 67.5% | 85.4% | 83 | 0 |
| 0.6B | tuned on | 20,000 | no imports | 51.4% | 9.8% | 51.0% | 100.0% | 52 | 0 |
| 0.6B | tuned on | 20,000 | recall | 59.5% | 25.0% | 68.8% | 87.8% | 81 | 0 |
| 0.6B | held back | none | no imports | 46.7% | 32.7% | 53.8% | 91.3% | 52 | 0 |
| 0.6B | held back | none | recall | 64.1% | 33.8% | 64.6% | 87.0% | 65 | 0 |
| 0.6B | held back | 20,000 | no imports | 42.4% | 29.3% | 51.2% | 95.7% | 41 | 0 |
| 0.6B | held back | 20,000 | recall | 57.6% | 29.8% | 64.9% | 95.7% | 57 | 0 |

Junk is the share of shown memories that are not on the prompt's subject. Quiet is the share of the prompts with nothing worth showing where recall rightly showed nothing. A leak is another person's private memory, and any leak exits 1. Today always fills its three places, related or not; a place kept for a new memory, the earlier idea, changed nothing for that reason. The recall mode's own order is stable, so without the filler its three runs agree. With the filler they can differ by a few prompts, since the walk of an index is approximate. A lower floor alone (`floor-0.5`) finds more than today (66.3% held back on the 8B model, 69.6% with the filler) but still fills nearly every place, so its junk stays near today's (78.4% and 79.4%) and it is almost never quiet. The rule for a model not in the table finds a sixth to over a quarter less than a tuned row, and is quiet on 78% or more.

Each step of one search, median over the 177 prompts of the set before imports, before (`today`) and after (`recall`), one search at a time, with the 8B model at Melious. Today's `embed` is the model's own time; the mode reuses that vector, as the API's 5-minute cache would. A call the endpoint refuses (its rate limit) is waited out and not counted. Since DEV-33138 the embedding is asked for beside the words, and `embed` is what is left of the wait after them. `writes` is what a search writes, its `shown` use events (`recordUse`) and its audit event: 3.2 ms and 2.5 ms at the median, well under 30 ms, so it stays in the search's own transaction.

| step (median) | today | recall | today, 20,000 filler | recall, 20,000 filler |
|---|---|---|---|---|
| embed | 55.7 ms | 0.1 ms | 71.0 ms | 0.1 ms |
| begin | 2.5 ms | 1.6 ms | 1.7 ms | 0.9 ms |
| prepare | 1.6 ms | 1.3 ms | 1.1 ms | 0.8 ms |
| words | 9.6 ms | 9.2 ms | 33.1 ms | 33.1 ms |
| meaning | 12.5 ms | 13.0 ms | 131.1 ms | 137.4 ms |
| chunks | 6.1 ms | 3.1 ms | 6.5 ms | 3.0 ms |
| rank | 13.8 ms | 8.3 ms | 17.5 ms | 8.1 ms |
| pick | 0.0 ms | 0.1 ms | 0.0 ms | 0.1 ms |
| verify | 1.2 ms | 0.0 ms | 1.2 ms | 0.0 ms |
| results | 5.2 ms | 1.1 ms | 3.1 ms | 1.0 ms |
| writes | 4.6 ms | 3.2 ms | 2.9 ms | 2.5 ms |
| commit | 0.7 ms | 0.7 ms | 0.4 ms | 0.4 ms |
| queue | 0.0 ms | 0.0 ms | 0.0 ms | 0.0 ms |
| total | 130.9 ms | 43.2 ms | 286.3 ms | 184.9 ms |

What a recall costs the database stays nearly the same as the workspace grows, because four things have a limit. Words looked up: the index reads and ranks every match, about 4 microseconds each, so recall looks up no stem that more than 2,000 memories the caller may read hold (see **Recall mode.**). Words counted: `stems_held` counts each stem in one chunk of sixteen first, those with the lowest ids, which are random (`chunks_search_sample_idx`, in `365-recall-stem-counts.sql`). When enough of those the caller may read hold it (170 for 2,000: their share and four standard deviations), it is a common one; else it is counted in full, and that stops one past 2,000. Distances: at most 150 chunks (the 50 nearest and, of the best 500 that share a word, the 100 that share most of the prompt). Reading (`chunks`, `rank`): the closest 50 chunks first, of which the closest 12 are ranked first, and more only while one of them could change the three results (`recallSettled`). One recall but the embedding, our own code included, for 30 prompts of one to three common words and three to five rarer ones, on synthetic memories with words spread as in real text (a few words in a third of the memories, most of them rare) in 3,000 folders, the median of three runs that take the two versions in turns. These were taken before the sixteenth and with 500 distances; [A whole recall at 2.2 million](#the-nearest-memory-at-size) has what both changed. `before` is recall as it counted by the table's statistics, which made what one person was shown depend on memories only others may read:

| memories | what | p50 | p95 | buffers, p50 |
|---|---|---|---|---|
| 100,000 | recall | 132 ms | 181 ms | 95,149 |
| 100,000 | before | 123 ms | 158 ms | 91,782 |
| 300,000 | recall | 147 ms | 170 ms | 87,057 |
| 300,000 | before | 107 ms | 127 ms | 78,223 |

The prompts that cost most, at 300,000 (before in brackets): twelve of the commonest words and three rare ones 244 ms (133 ms), a pasted paragraph of 80 words 258 ms (234 ms), three common words alone 168 ms (80 ms), eight words each just under 2,000 matches 189 ms (138 ms). Ten recalls at once, usual prompts: 60 to 71 a second at 137 to 162 ms p50 at 300,000 (before 66 to 82 at 119 to 143 ms), and 59 to 60 at 161 to 164 ms at 100,000 (before 60 to 62 at 158 to 160 ms). The words that are still looked up at 300,000 and would not be at 1 million make a straight line from 100,000 overstate the growth: with as many matches for its rarer words as there would be at that size, the twelve-word prompt takes 206 ms at 300,000 and the paragraph 160 ms. Adding what still grows (the part of each list of matches the count walks, and the rest of the search at the steepest rate measured), the worst prompt comes to about 0.3 s at 1 million and the usual one to about 0.2 s, worked out, not measured.

Two things still grow. A stem that many chunks hold and few of those the caller may read, in a mid-size workspace beside a big one, or for a reader who may read few memories, is counted in full: the count walks every match of it. And so does what the caller's readable folders cost. A recall works them out once, in one pass over the folders, and keeps them sorted until it ends, never longer: a change of access holds for the next one. A policy looks a row's folder up in that set, 0.4 microseconds, and only the whole count of a stem and the match of words hash all of it, 3.5 ms each at 20,000 folders (`102-readable-once.sql`, `recall-once.test.ts`, DEV-35179).

Measured at about 19,000 folders and files (eight deep on average) and 300,000 memories, 60 recalls each, one version after the other on one database, with a stand-in for the embedder that answers at once (`before` is recall after the first change below):

| who | what | p50 | p95 | max |
|---|---|---|---|---|
| a team's agent | recall | 215 ms | 275 ms | 321 ms |
| a team's agent | before | 399 ms | 490 ms | 497 ms |
| an editor | recall | 222 ms | 280 ms | 290 ms |
| an editor | before | 333 ms | 405 ms | 472 ms |

`node scripts/recall-latency.ts` on the same two: the server's part 215 ms p50 and 293 ms p95 (403 and 498 before), the whole command 422 and 498 ms (631 and 731), and 96 of 100 took 500 ms or less (3 before). The answers were the same.

On a test database of 2.5 million chunks and about 20,000 folders and files (in a Postgres of 4 cores with 8 GB of `shared_buffers`) the server's part for a person's agent is 349 ms p50 and 471 ms p95, where it was 389 and 547: 300 recalls each, the two versions in turns, with the same stand-in. What changed: the folders come from an index alone, the 12 closest memories are ranked first, and an audit event gets an id beside the last one's. The walk of the lists is what is left, 214 and 274 ms of it.

Before that, the folders were joined by their whole path, which Postgres sorted on disk, and every table a statement read as the caller hashed the set again. A first change had asked for it less often: 12 times in 10 trips, where it was 18 in 14. That one alone, the same prompts at 300,000 memories in a tree less deep, two runs that take the versions in turns on one database, their mean (`recall` is after the first change, `before` is recall until 2026-12-27):

| folders | what | p50 | p95 | buffers, p50 | ten at once, p50 |
|---|---|---|---|---|---|
| 3,000 | recall | 138 ms | 175 ms | 31,476 | 363 ms |
| 3,000 | before | 150 ms | 189 ms | 31,606 | 395 ms |
| 20,000 | recall | 216 ms | 279 ms | 34,389 | 601 ms |
| 20,000 | before | 304 ms | 370 ms | 35,246 | 786 ms |

The prompts that cost most, with 20,000 folders (before in brackets): the twelve commonest words and three rare ones 232 ms (316 ms), the paragraph 303 ms (359 ms), three common words alone 168 ms (209 ms), eight words just under 2,000 matches 170 ms (224 ms). Of the 78 ms that 20,000 folders still cost more than 3,000 then, about 25 were working the set out and most of the rest was hashing it.

`node scripts/recall-latency.ts` measures how long a person waits: it starts the real `onebrain recall --hook claude-code` 100 times, one at a time, against `ONEBRAIN_URL` (required, so it never picks the server you are signed in to), and beside each it times the same search over HTTP. With `--sender` it also times each recall beside a capture sender, which it starts in an empty home of its own (needs `ONEBRAIN_API_KEY`, or `ONEBRAIN_TOKEN` and `ONEBRAIN_WORKSPACE`): that is how a connected machine asks. It signs in as the CLI does and exits 1 when fewer than 95 of the 100 took 500 ms or less. `--prompts <file>` takes your own prompts, one a line: give it 100 different ones, since the server keeps a repeated prompt's embedding and answers it faster (the report counts them); `--cli apps/cli/dist/index.js` times what npm installs (after `pnpm --filter @useonebrain/cli build`) instead of the source. Wait 5 minutes between runs: the API keeps a query's embedding that long. It sends at most 115 searches a minute, as an agent key may send 120 and a recall over that prints nothing.

| what | p50 | p95 | max | 500 ms or less | printed nothing |
|---|---|---|---|---|---|
| `onebrain recall`, from source | 974 ms | 1543 ms | 1775 ms | 0 of 100 | 8 |
| its server search | 411 ms | 938 ms | 1209 ms | | |
| `onebrain recall`, npm build | 689 ms | 1112 ms | 1403 ms | 0 of 100 | 0 |
| its server search | 318 ms | 587 ms | 777 ms | | |

Recorded on 2026-12-24 against a local server holding the same 214 memories, with the local model (`EMBED_THREADS` 3) and an agent key, while the machine was very busy. Read them as a slow machine's numbers, and measure again on a quiet one before you decide on them.

### Long prompts

An agent's first prompt is a brief of thousands of characters, and a query holds 500. `node scripts/eval/recall.ts --long` sets each of the 209 prompts into an invented brief (`scripts/eval/sets/recall-briefs.json`: a shared opening, rules, the prompt as the task, details, house rules) of 1,500 to 8,000 characters, near the start, in the middle and near the end, and asks for each what `onebrain recall` would send (`recall-long.ts`). The prompts held back sit in briefs and paragraphs of their own; the same author wrote both, and the choice of what to ask was tried on the others only. `a right one shown` is the share of the prompts that expect a memory where one of them was among the three; `wrong` is the share of all prompts where something neither expected nor acceptable was shown.

Recorded on 2027-01-01 with `qwen3-embedding-8b` at Melious, 278 memories, worst of 3 runs, on the 231 long prompts held back. `start` asks with the first 500 characters, `task` with what stands under the line that names the task, where there is one (`askedOf`):

| asks with | the prompt sits | a right one shown | recall@3 | wrong | quiet when nothing fits |
|---|---|---|---|---|---|
| start | anywhere | 5.1% | 5.1% | 66.7% | 34.8% |
| task | anywhere | 25.4% | 25.0% | 42.0% | 58.0% |
| start | at the start | 15.2% | 15.2% | 39.0% | 69.6% |
| task | at the start | 43.5% | 43.5% | 24.7% | 69.6% |
| start | in the middle | 0.0% | 0.0% | 80.5% | 26.1% |
| task | in the middle | 4.3% | 4.3% | 48.1% | 65.2% |
| start | at the end | 0.0% | 0.0% | 80.5% | 8.7% |
| task | at the end | 28.3% | 27.2% | 53.2% | 39.1% |

On the 396 tuned on: a right one 10.8% to 33.3%, wrong 73.0% to 35.4%, quiet 25.2% to 68.3%. Long prompts stay far behind short ones, where recall is quiet for 95% of those with nothing to show.

Also tried, on the part tuned on only (a right one shown / wrong): the start without lines that read as instructions or headings 5.9% / 52.5%; the first 250 characters 6.3% / 45.7%; the first 350 5.0% / 50.0%; the prompt's rarest words 1.4% / 66.7%; 250 characters of the start and the sentences that name things 16.2% / 42.7%; the sentences ranked by names, numbers and questions, 250 characters, 11.7% / 18.9%; and the task's part with those sentences where no line names one 37.4% / 12.9%, not taken: it finds about as much as the task's part alone with far more code, and its word lists were written beside the briefs they were scored on.

## The nearest memory at size

Up to 20,000 vectors that the caller may read are ranked exactly. Above that, search and recall walk an index, which is approximate: `chunk_embeddings_embedding_lists_idx`, which keeps the vectors in lists around centres, once the server has built it, and the HNSW graph until then. From 2 million vectors on two indexes take its place ("The memories alone", below).

**With a filter** (a folder, a key's place, a time phrase, a word that names a kind) search first counts what the filter keeps of what the caller may read, up to a bound (`chunks_kept`, `packages/db/sql/401-search-kept.sql`): no memory a rule hides, none that waits for a decision and nobody else's private one moves that count. Once the lists are there it ranks up to 5,000 chunks exactly, tells the walk which ones to look up when there are up to 20,000, and above that walks and drops what does not fit, 4,000 look-ups at most. A recall's walk ends at the farthest memory it could show, and after 2,000 look-ups once it has three different memories that recall may show. A search's walk that met fewer than 50 has not seen the lists where the rest of what the caller may read lies: that is ranked exactly then. So no filter takes much longer than none ("A search with a filter", below). When a caller hangs up, the statement that runs still ends by itself and the request starts no other: a cancel could reach the next request on that connection (`endWith`, `packages/db/src/client.ts`). A verdict sent with the search is written before it, in a transaction of its own, and stays.

**The numbers that choose a way.** A search and a recall choose how they read by a few counts and estimates. One that can change an answer counts only what the caller may read; the rest are named with what they can do (DEV-33138):

| number | what it counts | what it chooses |
|---|---|---|
| the vectors to rank exactly (`exactly`, `query.ts`) | vectors whose chunk the caller reads, of what narrows the search, no further than one past the walk's 20,000. The vectors that are there are counted first, and when they are no more than that, theirs are not either, and the look at each chunk is spared: what is hidden decides whether the second count runs, never what it says | every vector ranked, or a walk. It counted `chunk_embeddings` alone, whose policy tests no access keys: one memory more that a rule hides moved a folder search from the one to the other. A scope of more than 20,000 vectors pays 20,001 looks at `chunks` before its walk (170 ms in place of 21 for the count), each chunk looked at once, and then not again for ten minutes: that the same caller has more than the walk visits there is remembered, in the API's process. In a test database of 228,000 vectors, 22,000 of them in the scope, 100 prompts in turns took 76 ms at the median with it and 171 without, with the same answers (2026-12-26); a smaller one pays the array of its chunks' ids (5.9 ms in place of 4.4 for 8,000) |
| what a filter keeps (`chunks_kept`) | chunks and memories the caller reads: 5,000 to rank, 20,000 to name, 40,000 memories to look through | ranked exactly, looked up by the walk, or a walk that drops what does not fit |
| the chunks that hold a stem (`stems_held`, and `ownWords` for a small workspace or a folder) | memory chunks the caller reads, no further than one past 50 to 2,000 (`wordsRead`), on both ways alike | whether recall looks the stem up, and how much it weighs |
| a folder's memories (`inside`, `fullTextShared`) | the `memory_counts` rows of folders the caller reads, which hold memories with no access keys | words read folder by folder (up to 60,000 memories) or through the index: the same counts and ranks |
| 50 hits a half, 500 matches read, 4,000 look-ups of a walk, 2,000 before recall's walk may stop at three memories | rows the caller reads | where a read ends |
| the rows a recall's walk has met (`walked`, `nearestWithin`) | anybody's rows within the distance | only how many it fetches next: the cut falls on the same row |
| `workspace_vectors_estimate()`, `workspace_memories_estimate()` | every vector, or memory, of the workspace, as ANALYZE's sample saw them | over 40,000 vectors a search walks with no count, under it it counts as the caller; after a short walk for memories alone, over 20,000 memories the walk's rows stand. So a reader of a few thousand in a workspace near those sizes can get an exact ranking or a walk's by what others hold. One sampled number for all members, which no single memory moves |
| `stems_common()` | the whole table's 1,000 commonest stems, other workspaces' too | which of two ways a small workspace reads its words. Both count and rank alike, so the cost only |
| `telling_query()` | the same statistics | which matches the words half of a search ranks in a big table, as `400-search-telling-words.sql` states and accepts |
| `hnsw.max_scan_tuples` and `ef_search` | rows of the graph a walk visits, anybody's | where a walk of the graph ends: a hidden crowd can end it early, which is why the lists come before the first access rule (below) |

Postgres's own estimates choose plans, not answers: a walk is planned through its index whatever they say (next paragraph).

**On any Postgres.** A walk is planned with `enable_sort` off, for that one statement (`planned`, `packages/domain/src/search/query.ts`). Only the index gives its order without a sort, and by price alone a Postgres with its own defaults reads the whole table and sorts it: it does not count the pages the vectors themselves lie in. The walk of a recall took 1.8 s so at 60,000 vectors and 6 s at 200,000. At 200,000 it takes 63 ms now, with the defaults and with the planner settings of a server with much memory alike.

**The server builds and renews the lists by itself** (`deploy/selfhost/onebrain-search-index`), and search and saves go on all the while.

- **When:** from 20,000 vectors on, where search stops ranking every one exactly, and again when the vectors have doubled since, or most of them are another model's. The new index is built beside the old one and takes its name once it is whole. At `ef_search` 1,000 a graph still finds the nearest memory for 98.6% of the prompts at 20,000 and 97.6% at 30,000 (the reader of everything, on 4 CPUs, 24 and 28 ms at the median); 200 and 300 lists find it for 99.5% and 98.6%, both in 28 ms. Above that a graph loses it, and each build of one differs: 94.7 to 96.7% at 40,000, 90.4 to 92.3% at 50,000, 85.6 to 91.9% at 75,000. And at any size a tight crowd of memories that an access rule hides can end a walk of the graph early for somebody the rule shuts out (`apps/api/test/mcp/hidden-memory.test.ts`).
- **Who starts it:** on a self-hosted server the `backup` service, when it starts (at `server up`, an update, a reboot) and each day at 05:00 UTC. It starts none from 01:00 to 05:00 UTC: a build over 2 million vectors may take half an hour, and the nightly backup begins at 02:00.
- **A renewal is gentle:** search walks the old index all the while. So when the vectors have only doubled it starts from 05:00 to 07:00 UTC alone, and it takes two cores in place of three. That makes it a fifth to a third longer: at 2.5 million vectors 18 to 20 minutes in place of 15 (worked out from the 14 minutes measured at 2.2 million, below, and from the step the cores share: 40,000 vectors took 12.3 s to find their list among 3,000 on three cores and 15.9 s on two, with 27 s of processor time either way). On one core it would be up to 34 minutes, over twice as long. It takes no less memory than a first build: that is what the lists need, and fewer lists make every search read more. The first index, and one for another model, start at any hour on three cores, as search finds less until they are there. `ONEBRAIN_INDEX_NOW=1` renews at any hour: on a self-hosted server `docker exec -u postgres -e ONEBRAIN_INDEX_NOW=1 onebrain-backup-1 onebrain-backup --index-now`.
- **Two small indexes beside it,** from the same run: `chunks_search_sample_idx` (a sixteenth of the chunks, to count how common a word is) and `memories_kind_valid_from_idx` (a kind's memories by time). In the lab of 2.2 million memories below they have 22 and 111 MB, and the second took 6 s. A save's insert takes 3.6 to 4.2 ms with them and without. Until they are there and valid, recall counts as it did before. The run also loads the lists into Postgres's own memory when a quarter of `shared_buffers` stays free.
- **What it needs:** 8 KB of disk a vector beside 5 GB that stay free, and memory for its lists, one for each 100 vectors and 3,000 at most: 0.1 GB at 20,000 vectors, 2.2 GB from 300,000 on. With less memory it makes fewer lists, down to one for each 300 vectors or 1,500 (0.7 GB), which find as much and take longer to read. When that does not fit either it builds nothing, says what is missing (`server status` on a self-hosted server adds what to do), and search goes on as before. A build that fails half way, as on a full disk, takes away what it made. So does one that a deploy cancels because its migration needs the table, which is no error. A self-hosted server gives Postgres what its machine can spare ([Run your own server](self-hosting/one-machine.md#run-your-own-server)): 1 GB is enough up to about 300,000 vectors, the 1.4 GB of a machine sold with 6 GB up to 400,000 at least, and the 3.2 GB of one with 8 GB for millions (worked out from what the script leaves free).
- **How to see it:** the admin page's Status and `onebrain status` say something only when something is missing, and then where to look: everyone in every workspace of the server reads them, so they do not say how much it holds. What each run did is a line in the log of the `backup` service on a self-hosted server, whose `server status` also says what is missing. As the database's admin, `select indisvalid from pg_index where indexrelid = to_regclass('chunk_embeddings_embedding_lists_idx')` answers `t` once it is there.
- **Before the first access rule:** a server with more than 20,000 memories switches one on only once this index is there. Until then somebody the rule shuts out may find less than there is, and notice.
- **The graph goes once they are there** (DEV-32571). Nothing reads it from then on, and each new or moved vector is still placed in it, for 700 to 1,800 pages. So the last step of every migrate drops it where the lists are valid (those of everything, or both of the two below), and `packages/db/sql/46-vector-index.sql` builds it only where they are not. It holds up no read and no write, and a deploy for a minute at most.
- **How to go back** to the graph: stop a running build first, or it puts the index in place after you dropped it: as the database's admin, `select pg_cancel_backend(pid) from pg_stat_progress_create_index where datname = current_database()`. Then `alter database onebrain set onebrain.search_index = 'off'`. Build the graph while the lists still answer, with the statement in the header of `packages/db/sql/46-vector-index.sql` (on a big table that takes hours), and right after it drop whichever of `chunk_embeddings_memory_lists_idx`, `chunk_embeddings_file_lists_idx` and `chunk_embeddings_embedding_lists_idx` are there, each with `drop index concurrently if exists`. No deploy in between: while the lists are valid its migrate drops the graph again. Without either index a search and a save compare every vector there is. The next search walks the graph, and nothing builds the lists until `alter database onebrain reset onebrain.search_index`. Where the admin is no superuser, as on a managed Postgres, `ONEBRAIN_SEARCH_INDEX=off` in the environment of `onebrain-search-index` stands in for the first statement.

**The memories alone** (DEV-35179). The index of everything has memories and pieces of files in each list, so in a workspace with many files a recall compared every file it met and dropped it. From 2 million vectors on the same script therefore builds one index of the memories and one of the files, and search walks those in its place. Recall and a search of memories walk the first, a search of files the second, and a search of both walks both in one statement and takes the nearer of their next rows. Access is as before: the same policies on the same rows. Once both are there the index of everything is taken away (`drop index concurrently`): when both are valid and built for the model most of their vectors are, and once a search has walked the memories' one and none has walked the one of everything for a day, so that a version from before the two, which walks it alone, keeps it. No migration drops it. At `ONEBRAIN_SEARCH_INDEX=whole` the script builds the one of everything first and takes the two away once it is there; **do that before you go back to a version from before the index of everything was taken away, also one that knows the two** (its migrate step looks for that index alone), and drop nothing by hand. They have one list for each 100 vectors up to 4,300, then one for each 300 as far as the memory allows, so a walk of 130 lists compares about 46,000 vectors at any size, and each is built anew when it would get a quarter more lists or its vectors have doubled. At 7 million vectors of invented text, 4 million of them memories, the nearest memory was found for 88.2% of the prompts, for 87.2% with the index of everything, with about half as many vectors compared. `PARTS_FROM` and what surrounds it are in `deploy/selfhost/onebrain-search-index` and `packages/domain/src/search/query.ts`.

`node scripts/eval/nearest.ts --remote` measures how close a walk comes to the exact order and what it costs: it loads the recall eval's memories with more filler of the same kind, embedded with a real model, ranks every query exactly, then walks the index. Random vectors would tell nothing, since all their distances are alike. `--keep` leaves the loaded database for a second index, and `--index`, `--settings` and `--queries` choose what to measure. Never point it at a live server.

Recorded on 2026-12-25 with `qwen3-embedding-8b`, 209 prompts (`recall-questions.jsonl`), each asked by a reader who may read everything and by one who may read a tenth. In each cell: how often the nearest memory of all was found, how many of the nearest 10, and of the nearest 50.

| walk | 22,278, all | 22,278, a tenth | 100,000, all | 100,000, a tenth | 300,000, all | 300,000, a tenth |
|---|---|---|---|---|---|---|
| graph, `ef_search` 40 (before) | 71.8% · 8.0 · 37.9 | 100.0% · 9.9 · 48.1 | 40.7% · 6.1 · 32.2 | 86.1% · 8.9 · 42.6 | 26.8% · 4.6 · 28.0 | 65.1% · 7.0 · 36.2 |
| graph, `ef_search` 400 | 95.7% · 9.8 · 49.5 | 100.0% · 10.0 · 49.5 | 68.4% · 8.0 · 43.2 | 89.5% · 9.0 · 44.5 | 44.0% · 6.2 · 34.9 | 66.0% · 7.2 · 37.7 |
| graph, `ef_search` 1,000 (until the lists are built) | 99.0% · 10.0 · 49.8 | 100.0% · 10.0 · 49.8 | 81.8% · 8.8 · 45.9 | 90.9% · 9.3 · 46.2 | 61.7% · 7.5 · 40.3 | 78.9% · 8.2 · 41.4 |
| lists, 100 of 220, 1,000 and 3,000 | 100.0% · 10.0 · 49.8 | 100.0% · 10.0 · 49.9 | 99.0% · 9.8 · 49.4 | 97.6% · 9.9 · 49.1 | 96.7% · 9.6 · 48.8 | 98.1% · 9.8 · 48.0 |

A graph differs from build to build: the first cell was 52% in two others, and `ef_search` 1,000 found 56% at 300,000 in another. What the walk costs the reader who reads everything, the median and the 95th percentile:

| walk | 22,278 | 100,000 | 300,000 |
|---|---|---|---|
| graph, `ef_search` 40 (before) | 10 / 14 ms, ten at once 13 / 24 ms | 12 / 19 ms, ten at once 24 / 53 ms | 13 / 19 ms, ten at once 19 / 37 ms |
| graph, `ef_search` 400 | 16 / 22 ms, ten at once 17 / 23 ms | 18 / 38 ms, ten at once 27 / 55 ms | 25 / 69 ms, ten at once 26 / 59 ms |
| graph, `ef_search` 1,000 (until the lists are built) | 21 / 28 ms, ten at once 18 / 24 ms | 26 / 37 ms, ten at once 31 / 52 ms | 29 / 53 ms, ten at once 34 / 53 ms |
| lists, 100 of 220, 1,000 and 3,000 | 23 / 32 ms, ten at once 28 / 64 ms | 24 / 34 ms, ten at once 29 / 56 ms | 26 / 42 ms, ten at once 30 / 64 ms |

The same for 300 new memories, asked with their own text, as the loop asks whether one is known already. All 300 are of the filler's two commonest sentences, so each stands in a big crowd, where a graph does best. How a walk does for the rest is under "Which walks changed", below:

| walk | 22,278, all | 22,278, a tenth | 100,000, all | 100,000, a tenth | 300,000, all | 300,000, a tenth |
|---|---|---|---|---|---|---|
| graph, `ef_search` 40 (before) | 99.3% · 9.8 · 48.2 | 100.0% · 10.0 · 49.5 | 99.7% · 9.8 · 48.5 | 99.3% · 9.9 · 48.2 | 95.7% · 9.6 · 47.8 | 99.0% · 9.8 · 47.7 |
| graph, `ef_search` 400 | 100.0% · 10.0 · 49.8 | 100.0% · 10.0 · 49.8 | 100.0% · 9.9 · 49.4 | 99.3% · 9.9 · 48.6 | 99.3% · 9.9 · 49.4 | 99.3% · 9.9 · 48.8 |
| graph, `ef_search` 1,000 (until the lists are built) | 100.0% · 10.0 · 49.9 | 100.0% · 10.0 · 49.8 | 100.0% · 9.9 · 49.6 | 99.3% · 9.9 · 48.9 | 99.3% · 10.0 · 49.6 | 99.7% · 9.9 · 49.1 |
| lists, 100 of 220, 1,000 and 3,000 | 100.0% · 10.0 · 49.9 | 100.0% · 10.0 · 50.0 | 100.0% · 10.0 · 49.9 | 100.0% · 10.0 · 49.9 | 100.0% · 10.0 · 49.9 | 100.0% · 10.0 · 50.0 |

**Why the graph misses.** A question is not like the memories that answer it. The nearest memory to a prompt has a similarity of 0.70 at the median, the 10th 0.58 and the 50th 0.56; to a new memory's own text they have 0.99, 0.98 and 0.94. The graph links each memory to the ones around it, so a walk from a question ends in the first crowd that is a little nearer than its surroundings. A walk from a memory's own text ends in the right crowd when that is a big one; a small group in a big table it can miss as well ("Which walks changed", below). Lists have no path to lose: every vector in the 100 lists nearest to the question is compared.

What was tried at 300,000 (times: the median and the 95th percentile, for the reader who reads everything):

| index | built in | size | walk | who reads all | who reads a tenth | one at a time | ten at once |
|---|---|---|---|---|---|---|---|
| HNSW, `m` 16, `ef_construction` 64 (the graph of `46-vector-index.sql`) | 53 s | 781 MB | `ef_search` 40 | 26.8% · 4.6 · 28.0 | 65.1% · 7.0 · 36.2 | 13 / 19 ms | 19 / 37 ms |
|  |  |  | `ef_search` 1,000 | 61.7% · 7.5 · 40.3 | 78.9% · 8.2 · 41.4 | 29 / 53 ms | 34 / 53 ms |
|  |  |  | `ef_search` 1,000, 1,000 rows read | 61.7% · 7.5 · 40.3 | 90.9% · 9.3 · 46.9 | 54 / 85 ms | 110 / 183 ms |
|  |  |  | `ef_search` 1,000, 3,000 rows read | 78.0% · 8.4 · 43.4 | 90.9% · 9.3 · 46.9 | 128 / 182 ms | 325 / 433 ms |
| HNSW, 24, 128 | 92 s | 781 MB | `ef_search` 1,000 | 64.1% · 7.4 · 39.8 | 77.0% · 8.1 · 41.7 | 36 / 71 ms | 42 / 103 ms |
| HNSW, 32, 256 | 180 s | 781 MB | `ef_search` 1,000 | 76.1% · 8.3 · 43.3 | 85.6% · 8.8 · 44.6 | 40 / 80 ms | 54 / 117 ms |
| 1,000 lists | 56 s | 786 MB | 50 lists | 93.3% · 9.2 · 48.0 | 94.7% · 9.7 · 47.9 | 29 / 45 ms | 40 / 92 ms |
|  |  |  | 100 lists | 97.1% · 9.6 · 48.9 | 96.7% · 9.9 · 49.2 | 48 / 79 ms | 58 / 98 ms |
| 3,000 lists | 277 s | 796 MB | 100 lists | 96.7% · 9.6 · 48.8 | 98.1% · 9.8 · 48.0 | 26 / 42 ms | 30 / 64 ms |
|  |  |  | 150 lists | 97.1% · 9.7 · 49.2 | 99.5% · 9.9 · 48.9 | 32 / 52 ms | 42 / 79 ms |
|  |  |  | 200 lists | 97.6% · 9.8 · 49.4 | 99.5% · 10.0 · 49.4 | 37 / 51 ms | 42 / 67 ms |
| 5,000 lists, built `concurrently` beside writes | 702 s | 805 MB | 100 lists | 95.2% · 9.7 · 48.5 | 96.7% · 9.7 · 46.7 | 27 / 37 ms | 29 / 46 ms |
|  |  |  | 150 lists | 97.1% · 9.8 · 49.1 | 98.6% · 9.8 · 48.2 | 32 / 54 ms | 41 / 71 ms |
| 1,000 lists over the bits | 13 s | 47 MB | 100 lists, 500 ranked again | 93.3% · 8.6 · 37.1 | 93.3% · 9.2 · 42.9 | 33 / 54 ms | 87 / 177 ms |
|  |  |  | 100 lists, 2,000 ranked again | 94.3% · 8.9 · 44.1 | 94.7% · 9.5 · 46.5 | 57 / 80 ms | 259 / 350 ms |
|  |  |  | 200 lists, 500 ranked again | 94.3% · 8.8 · 37.8 | 96.7% · 9.4 · 43.9 | 38 / 62 ms | 68 / 121 ms |

- **A better graph** (more links, more care in the build, the highest `ef_search` pgvector allows) finds up to 76%.
- **More lists, each shorter,** find as much and read less: with 3,000, 100 lists hold about 11,000 vectors, with 1,000 about 32,000. Reading 150 or 200 of them finds a little more, for 6 and 11 ms. 100 is the cheapest that finds the nearest for at least 95% of the prompts. 5,000 are too many for 300,000, so 100 of them find a little less (95.2%), and at 2.2 million 4,300 find no more than 3,000 (below). No walk tried finds it for 98% of them at 300,000 for the reader who reads everything.
- **Reading more of the walk** finds more of the nearest, but each row read is checked for access and joined, so it is slow, and it is not enough. Until this change it did nothing at all: from Postgres 17 on, the planner takes the walk's rows as sorted by distance and stops at the first 50, unless the second sort is by `distance + 0`.
- **The sign of each number** (`binary_quantize`) makes an index of a sixteenth of the size. It finds the nearest nearly as often, but not 45 of the nearest 50 even when 2,000 rows are ranked again by their full vectors, which are stored beside the table, so that reading them costs the most. Every row compared by its signs and 4,000 ranked again finds 99.5% and 48 of 50, worked out outside the database.
- **Words.** Recall also measures the best 500 chunks that share a stem with the prompt. The nearest memory is among them for 60% of the prompts (81% of those that have an answer), but only 5 of the nearest 50 are. So they help recall and cannot stand in for the index. A normal search does not measure them by distance: with the lists it has no need to.

**Is it the filler?** No. The nearest memory is an answer or another of the team's own for 96% of the 120 prompts that have an answer: its similarity is 0.73 at the median, the nearest filler's 0.61. So what the graph missed was the answer, not a filler memory as good as another. The filler is made from templates, so it sits in tighter crowds than real memories do, which is hard on a graph. Real memories may cost a graph less and lists a little more. Neither was measured, since no real memories were used.

**A whole search.** `recall.ts --remote --filler 45000 --timings`, 49,778 memories, medians in ms. The first three columns ran side by side, the last two again later, when the machine was quieter. `before` is the graph at `ef_search` 40:

| step (median) | before | graph, 1,000 | lists | graph, 1,000, again | lists, again |
|---|---|---|---|---|---|
| a normal search: the vector half (`meaning`) | 18.4 | 30.5 | 26.8 | 27.1 | 26.1 |
| a normal search: all of it but the embedding | 120.6 | 123.5 | 115.8 | 87.4 | 94.4 |
| a recall: the vector half (`meaning`) | 31.6 | 40.0 | 36.5 | 35.8 | 35.7 |
| a recall: all of it | 131.1 | 135.2 | 295.2 | 102.3 | 112.9 |

So a normal search costs about what it did. The 295.2 is one slow step, the words half at 229.1 ms, which runs before the walk and reads no vector. It did not come back in the second run (52.3 ms), nor on 22,278 and 100,000 memories with the lists built or dropped and the statistics taken again eight times. Why it was slow that once is not known.

**At 2.2 million.** A lab crowd: a container with 4 CPUs and 16 GB, 4 GB of them shared buffers, and 2.2 million vectors that all come from the model. The server makes 2,958 lists of them. The same 209 prompts, by who asks:

| walk | who reads all | a tenth | a hundredth | a thousandth |
|---|---|---|---|---|
| graph, `ef_search` 40 (before) | 11.0% · 2.4 · 12.9 | 45.5% · 5.2 · 25.1 | 71.3% · 8.1 · 38.9 | 85.6% · 7.4 · 15.8 |
| graph, `ef_search` 1,000 (until the lists are built) | 27.8% · 5.1 · 30.0 | 56.0% · 6.3 · 32.8 | 75.1% · 8.4 · 40.4 | 89.0% · 7.7 · 17.1 |
| **lists, 100 (what search reads)** | 90.9% · 9.2 · 47.7 | 95.2% · 9.6 · 48.2 |  |  |
| lists, 150 | 92.8% · 9.4 · 48.3 | 97.1% · 9.7 · 48.8 |  |  |
| lists, 200 | 94.3% · 9.5 · 48.7 | 97.1% · 9.8 · 49.1 | 96.7% · 9.8 · 48.4 | 99.0% · 9.6 · 42.5 |
| lists, 240 | 94.3% · 9.6 · 48.9 | 97.1% · 9.9 · 49.3 |  |  |
| lists, 300 | 95.7% · 9.6 · 49.0 | 97.6% · 9.9 · 49.5 |  |  |

What they cost, the median and the 95th percentile. The graph's first cell was measured from a cold cache, so read its ten at once:

| walk | who reads all | a tenth | a hundredth | a thousandth |
|---|---|---|---|---|
| graph, `ef_search` 40 (before) | 134 / 310 ms, ten at once 16 / 36 ms | 42 / 164 ms, ten at once 51 / 88 ms | 132 / 919 ms, ten at once 294 / 816 ms | 167 / 326 ms, ten at once 427 / 697 ms |
| graph, `ef_search` 1,000 (until the lists are built) | 182 / 1223 ms, ten at once 79 / 148 ms | 36 / 87 ms, ten at once 93 / 178 ms | 119 / 527 ms, ten at once 318 / 868 ms | 176 / 297 ms, ten at once 400 / 651 ms |
| **lists, 100 (what search reads)** | 148 / 296 ms, ten at once 290 / 600 ms | 106 / 224 ms, ten at once 266 / 578 ms |  |  |
| lists, 150 | 141 / 318 ms, ten at once 401 / 865 ms | 127 / 272 ms, ten at once 383 / 906 ms |  |  |
| lists, 200 | 209 / 439 ms, ten at once 497 / 1127 ms | 174 / 384 ms, ten at once 475 / 1090 ms | 229 / 472 ms, ten at once 500 / 1010 ms | 327 / 655 ms, ten at once 789 / 1288 ms |
| lists, 240 | 202 / 415 ms, ten at once 512 / 1187 ms | 164 / 316 ms, ten at once 426 / 974 ms |  |  |
| lists, 300 | 255 / 460 ms, ten at once 679 / 1274 ms | 220 / 393 ms, ten at once 595 / 1124 ms |  |  |

- **100 lists, for the 500 ms.** 200 find the nearest for 3 to 4 more prompts of 100 and take twice as long: about 230 ms of the processor a walk, 108 for 100 (25 prompts). `onebrain recall` has 500 ms in all, so it reads 100 at every size, and so does a normal search. Recall also measures the memories that share most of the prompt's words, which finds nearly half of what the walk misses: the table under "A whole recall" has both. The number is one line, `LISTS_WALK` in `packages/domain/src/search/query.ts`.
- **More lists do not help.** Worked out over the same vectors outside the database, 200 of 4,300 lists find 95.7% (103,000 vectors read), 200 of 3,000 97.1% (143,000), 200 of 1,500 95.7% (306,000). The centres there come from another run, so it differs a little from the table.
- **The build** took 14 minutes: 5 for the centres, on one core, 8 to put each vector in its list, on three, and 1 for the rest. Postgres's memory went from 4.4 to 6.8 GB of the 16. The index has 6.0 GB, the write-ahead log grew by 4.8 GB, and 4.7 GB of temporary files came and went. Of 1,522 saves beside it the median took 38 ms and the longest 587 ms. Searches beside it, on the graph, took 0.2 s at the median and 3.7 s at the longest.
- **Not measured:** a server with a slower disk, as a cloud's Postgres often has.

**A whole recall at 2.2 million.** What a person waits: the npm build of `onebrain recall --hook claude-code`, one process a prompt, against a real API and the worker's embedding route with `qwen3-embedding-8b` at Melious, on whole rows of 2.2 million memories in 3,000 folders, 60 readers and both indexes, with the database set as above. 100 different prompts, a third each short questions, sentences of 13 to 20 words and pasted paragraphs. Recorded on 2026-12-25 with the code before DEV-33138's last part and after it in turns, prompt by prompt, each run on fresh servers. "With the network" puts HTTPS and 30 ms there and back in front of the API. "8 GB" has the lists in `shared_buffers`, where a smaller server has 4 GB. How many of 100 take 500 ms or less, then the median and the 95th percentile in ms:

| | who reads all, before | after | after, 8 GB | a tenth, before | after | after, 8 GB |
|---|---|---|---|---|---|---|
| no network, in time | 74 | 88 | **94** | 55 | 78 | 76 |
| no network, the whole recall | 441 / 962 | 369 / 634 | 347 / 501 | 476 / 874 | 417 / 635 | 412 / 601 |
| with the network, in time | 26 | 67 | **73** | 11 | 40 | 52 |
| with the network, the whole recall | 548 / 1022 | 462 / 685 | 448 / 635 | 647 / 1041 | 534 / 766 | 497 / 720 |

Its parts, with the network:

| part | who reads all, before | after, 8 GB | a tenth, before | after, 8 GB |
|---|---|---|---|---|
| starting the command, up to the request at the server | 225 / 247 | 156 / 175 | 228 / 250 | 158 / 171 |
| what is left of the embedding once the words are read | 4 / 169 | 0 / 49 | 0 / 131 | 0 / 36 |
| the words | 73 / 141 | 62 / 150 | 185 / 331 | 169 / 322 |
| the vectors | 97 / 571 | 93 / 231 | 111 / 354 | 82 / 164 |
| reading and ranking | 24 / 57 | 26 / 53 | 0 / 57 | 0 / 45 |
| writes and commit | 7 / 34 | 7 / 40 | 6 / 44 | 5 / 30 |
| sign-in and the rest | 19 / 51 | 35 / 55 | 22 / 51 | 35 / 71 |
| the command after the answer | 39 / 47 | 30 / 37 | 39 / 47 | 30 / 35 |

So 95 of 100 in 500 ms is not reached. Who reads everything was measured twice more with 8 GB: 69 and 83 of 100 with the network, the last on the final code, and 93 without. Ten at once, with the network and 8 GB, take 672 / 1032 and 809 / 1281 ms, before 711 / 1465 and 923 / 1587. What changed:

- **The command** loads only what a prompt hook needs, 50 ms less (`apps/cli/src/recall-quick.ts`). A person signed in with `onebrain login` alone, without a key, still goes the long way.
- **The walk** ends at the farthest memory recall can show. Prompts with a time phrase, 17 of the 100, took 980 ms at the median with the network and take 563, or 487 with 8 GB.
- **8 GB of `shared_buffers`** hold the lists: the walk alone takes 43 / 63 ms in place of 74 / 112.

What is still in the way, for who reads everything, with the network and 8 GB:

- **The network, about 90 ms:** a connection, its encryption and the request are a round trip each, and a prompt hook is a new process every time. While the capture sender runs it is one round trip (below); else fewer would take a server nearer to the person.
- **Node itself, 46 ms** of the command's 84 before the network. A hook line in `sh` that asks the socket with `curl` would start in 19 ms, but then the sender has to do all that recall does with a prompt, the shell has to tell whose key it is, and the 1.5 seconds have to hold over two programs. The command's own code is one file in the npm package since 2026-12-25 (`apps/cli/scripts/build.mjs`), which took 7 to 12 ms off the 14 that its 12 files needed.
- **The walk of a long prompt:** the 100 lists nearest to a prompt hold 27,000 to 74,000 vectors, and each is compared. The slowest prompts are the ones with the longest lists, most of them pasted paragraphs: 16 of those 33 are in time, and 57 of the other 67. 60 lists would take less and find the nearest three for 87.3%, where 100 find 93.2%.
- **For a tenth's reader, the words:** counting how many chunks with each common word they may read takes about 100 ms more.

**Beside the learning loop's work.** Measured on 2026-12-26 on a fresh copy of the same rows, the graph in use this time: 14 merge walks a second through it (`walkIndex` at 1,000, in a place that holds half of the memories) and 1 save a second. The same 100 prompts, each with that load and without it and by the code before the last fixes of DEV-33138 and after them, in turns within half a minute, 4 and 8 GB one after the other. How many of 100 take 500 ms or less, before and after those fixes:

| | who reads all, 4 GB | 8 GB | a tenth, 4 GB | 8 GB |
|---|---|---|---|---|
| no network | 62, 61 | 74, 76 | 45, 44 | 41, 46 |
| no network, with the loop's load | 53, 50 | 64, 69 | 42, 42 | 39, 32 |
| with the network | 63, 63 | 52, 54 | 35, 35 | 35, 42 |
| with the network and the loop's load | 51, 53 | 37, 37 | 39, 42 | 56, 52 |

- **The fixes cost nothing:** 788 of 1,600 in time before, 798 after.
- **The machine decides more than any of this.** Who reads everything, with 4 GB, the network and the loop's load, had 51 and 53 in this run, and 26 and 27 in another while the machine was busier. So compare before with after, and not a row with another or with the table above.
- **8 GB** were 7 to 10% faster at the median over three restarts at each size in turns, the API alone: 315 ms in place of 337, and 332 in place of 375 with the loop's load. The walk takes 21 to 26 ms less.
- **The loop's load** takes about one of the four CPUs. While the graph's pages are not in memory yet, as after a restart, its walks pile up (a 95th percentile of 11 s once), and 45 of 100 recalls beside them were in time where a later run had 83.

**Over the sender's connection.** The command alone, npm build, against a stand-in server that answers after 250 ms, over HTTPS with 30 ms there and back, 200 prompts each in turns on 2026-12-25. Median and 95th percentile in ms:

| the machine | before | a sender runs | none runs, its dead socket is left |
|---|---|---|---|
| busy | 458 / 487 | **386 / 418** | 458 / 484 |
| about three times as busy | 483 / 515 | **404 / 439** | 483 / 512 |

It saves 72 to 78 ms at the median: two round trips, and 12 to 18 ms of loading HTTP and TLS. All 400 went over the open connection, and every answer was the same to the byte. With the sender stopped (`SIGSTOP`) every recall was still answered, in 476 ms at the median, and so were twenty at once. The sender takes 9 MB more memory (69 for 60), 5 of them its own.

With the command in one file, asked the same way the same day, 200 prompts each in turns:

| | a sender runs | none runs |
|---|---|---|
| 12 files | 375 / 394 | 432 / 448 |
| one file | **365 / 381** | 423 / 439 |

Of the one file's 200 with a sender 198 went over the open connection, all 800 were answered, and every answer was the same to the byte. A run before it gave 382, 437, 370 and 430 at the median; there two of the 800 took 2.1 and 6.6 s and printed nothing. The likely reason showed in 10,000 more, ten at a time while the machine was busier still: five took 6 s, all in the same 6 s, in which the kernel held them for 5 to 11 s of system time, four before the command's first line. No limit inside a process helps there; the client's own limit for the hook does.

Not measured but worked out from the tables above, for who reads everything with 8 GB: about 365 to 375 ms at the median and 520 to 570 at the 95th percentile, 85 to 92 of 100 in time, for the prompts that find a sender. The others stay at 69 to 83. How many find one depends on how a person works. The sender stays for 30 minutes after the session's last change (`HOLD_MS` in `apps/cli/src/capture/sync.ts`), so that most later prompts find one; while it stayed 60 seconds, few did.

**A search with a filter,** at the same size: the server's answer over HTTP with the real embedding, 16 prompts for recall and 20 for search, each in every form in turns. How many times a plain prompt's median it takes, and in brackets the 95th percentile against a plain prompt's:

| filter | recall, who reads all | recall, a tenth | search, who reads all | search, a tenth |
|---|---|---|---|---|
| plain, in ms | 256 (399) | 224 (465) | 340 (593) | 325 (532) |
| how do I (procedures) | 0.98 (1.19) | 1.53 (1.21) | 1.13 (1.05) | 1.37 (1.10) |
| decided | 0.98 (1.01) | 1.46 (1.45) | 1.09 (0.83) | 1.04 (1.00) |
| preferred | 0.78 (1.02) | 1.03 (0.95) | 1.22 (0.93) | 1.48 (1.33) |
| yesterday | 1.21 (1.25) | 0.81 (0.59) | 0.97 (0.68) | 0.57 (0.48) |
| last week | 0.85 (1.26) | 1.02 (1.01) | 1.86 (1.33) | 1.07 (0.93) |
| last month | 1.02 (1.13) | 1.08 (1.03) | 1.22 (0.90) | 1.49 (1.30) |
| since january | 1.01 (0.88) | 1.67 (1.18) | 1.19 (1.15) | 1.13 (1.49) |
| how do I, last month | 1.02 (1.31) | 1.32 (1.03) | 1.98 (1.22) | 0.83 (0.65) |

Before, a kind that few memories have took 5 to 18 s from the disk and 1.1 to 1.4 s from memory; where 0.1% are procedures it now takes 130 ms, a plain prompt 208. A caller that hangs up in the middle of a search leaves the statement that runs to end by itself, and its request starts no other. A cancel ended that statement after 13 ms, 21 at most, but it is sent to a connection, not to a statement, and could end the next caller's: it is gone again, so a statement in flight takes its own time as before, which was 540 ms and 1,895 at most before the changes here made the statements shorter. The access fixes that came after (the keys test in recall's count of a stem, and a filter's count of what the caller may read alone) were measured at 300,000 memories, the API alone with a stand-in for the embedder, the 100 prompts three times with the code before and after in turns: who reads everything 189 / 334 ms before and 196 / 348 after, who reads a tenth 293 / 423 and 302 / 441.

How much a filter finds, of the 10 nearest that an exact ranking gives, over 30 short prompts for who reads everything (`main` before this work and now): plain 38% and 90%, procedures 74 and 96, decisions 64 and 94, preferences 77 and 94, last week 85 and 96, last month 72 and 96, since january 39 and 90, a folder of 31,000 45 and 89. Of the memories near enough for recall to show it now meets 92 to 100% with every filter. Asked in turns with the code before, 97 of 100 plain recalls gave the same memories for who reads everything and 98 for a tenth; the rest swap or drop one whose score is within 0.01 of the bar or of the next one.

How often the nearest memory of all is among what a recall measures, over the eval's 209 prompts and these 100:

| what is measured | who reads all | a tenth |
|---|---|---|
| 100 lists, the walk alone | 91.3% | 89.3% |
| 100 lists and the 500 best of the words | 94.8% | 94.5% |
| **100 lists and the 100 best of the words (what recall does)** | 94.8% | 94.5% |
| 200 lists and the 100 best of the words | 97.1% | 96.8% |

With 200 lists the same recalls took 82 and 40 ms more at the median.

**Which walks changed.** Search and recall walk the lists. So does every look for the memories nearest to another, once the lists are there (`nearestSaid`, `packages/domain/src/search/query.ts`): the four for a memory said before, where a neighbour they miss is a memory kept twice ("The four on the lists", below), and the dream's contradictions, its time step, the quality sample and the verifier's memories, where it is a check not made this time ("The other looks on the lists"). Until then they walk the graph: the four each with an `ef_search` of its own, one line each in `DOUBLE_WALKS`, the others with pgvector's own 40. The loop's "was this forgotten?" always walks a graph of the forgets alone: one it misses is a forgotten memory saved again. Targets and the verifier's passages walk a graph of the file chunks alone, at 40.

| caller | runs | walks | `ef_search` on the graph | doubles missed there at 40, 400 and 1,000 |
|---|---|---|---|---|
| the loop's merge | all day | the lists, once there | 1,000 | 30.2%, 14.6%, 9.0% |
| the loop's "was this forgotten?" | all day | its own graph | 400 | 5.1%, 0.4%, none |
| a save's duplicate check | once a save | the lists, once there | 1,000 | 33.7%, 18.9%, 11.5% |
| the dream's merge | at most 1,000 memories a run | the lists, once there | 1,000 | 29.7%, 14.0%, 9.3% |
| the dream's links to other folders | at most 1,000 memories a run | the lists, once there | 1,000 | 36.6%, 17.1%, 10.6% |

On the graph each has the cheapest width that misses at most 0.5 points more of the doubles than 1,000 does. Measured on 2026-12-25 at 2.2 million vectors in a container set as the one above (4 CPUs, 16 GB), with the functions the product runs. Go by the pages before the times. Asked were 2,000 new texts: 1,000 that say again what one memory says (half with a word or two changed, half in other words), 500 new facts of the filler's own kind, and 500 on topics it never touches. A double counts as missed when the exact order would have given it to the code and the walk did not. Half of the memories are in one folder, as a team's captured sessions are, three folders hold a tenth each, and a hundred share the rest.

The two that run all day, on the graph. The nearest found and how many of the nearest 10 are for the doubles, the new facts and the new topics. Pages and times (the median and the 95th percentile) are for the big folder, where a look at 40 reads the most:

| look | `ef_search` | doubles missed | the nearest found | of the nearest 10 | pages | one at a time | four at once |
|---|---|---|---|---|---|---|---|
| merge | 40 | 30.2% | 75 · 57 · 26% | 7.4 · 5.5 · 2.8 | 726 | 6 / 11 ms | 7 / 16 ms |
|  | 100 | 25.0% | 80 · 62 · 28% | 7.9 · 6.0 · 3.0 | 1,219 | 7 / 12 ms | 9 / 17 ms |
|  | 200 | 19.6% | 83 · 67 · 30% | 8.2 · 6.6 · 3.3 | 1,977 | 10 / 18 ms | 15 / 31 ms |
|  | 400 | 14.6% | 87 · 71 · 32% | 8.7 · 7.0 · 3.7 | 3,363 | 16 / 31 ms | 18 / 34 ms |
|  | **1,000** | 9.0% | 93 · 80 · 40% | 9.3 · 8.0 · 4.5 | 6,646 | 31 / 62 ms | 28 / 54 ms |
| forgotten | 40 | 5.1% | 97 · 94 · 63% | 9.6 · 9.2 · 7.1 | 962 | 9 / 12 ms | 10 / 15 ms |
|  | 100 | 3.2% | 98 · 96 · 73% | 9.7 · 9.5 · 8.2 | 1,314 | 9 / 12 ms | 11 / 21 ms |
|  | 200 | 1.1% | 100 · 99 · 83% | 9.8 · 9.8 · 9.2 | 1,921 | 12 / 17 ms | 13 / 23 ms |
|  | **400** | 0.4% | 100 · 100 · 91% | 9.9 · 9.9 · 9.6 | 2,947 | 12 / 16 ms | 14 / 24 ms |
|  | 1,000 | none | 100 · 100 · 95% | 9.9 · 9.9 · 9.8 | 5,538 | 17 / 28 ms | 19 / 28 ms |

- **What it costs in a day.** Say the two run a million times a day, six in ten of them the forget check. Worked out from the table: 0.9 billion pages a day at 40, 4.4 billion as they are set on the graph, 6.0 billion with both at 1,000, and about 3.4 billion with the merge on the lists. In Postgres's own time the first three are 1.3, 4.4 and 5.3 hours of the 96 that 4 CPUs have in a day.
- **Why the merge misses so many.** The filler is one huge crowd (1.7 million of the 2.2 are "somebody pays so much for so many seats") beside groups of a few thousand. A walk for a memory of a small group often ends elsewhere: at 40 it misses 6% of the doubles in the huge crowd and 87% in the smallest group asked about, at 1,000 1% and 25%. Without that crowd, 484,378 vectors in a graph of their own, it misses 15.1% at 40, 11.5% at 400 and 10.1% at 1,000, so 1,000 is the choice either way.
- **A small folder costs the same at any width of the graph.** A merge walk for a folder that holds a thousandth of the memories goes on to pgvector's limit of 20,000 rows, about 80,000 pages and 0.1 to 0.5 s, and missed none.
- **The forget check walks a graph of the forgets alone,** and only where a place holds more than 1,000. The table is for 10,000 forgets, half of them in the big folder. Two more builds of that graph missed 0.2% at 400 and none at 1,000. With 100,000 forgets 400 misses 2.6% and 1,000 1.6%, so measure again when there are that many. The same statement also reads every forget of the place to look for the same words, whatever the width: 4,587 pages where the big folder held 50,000.
- **A save's duplicate check** on the graph takes 37 ms at 1,000 where it took 14 at 40, at the median.
- **Not measured:** a graph that grew row by row and not in one build, real memories, and a second build of the big graph.

**The four on the lists** (DEV-34773). Each reads the 20 lists nearest to the vector (`DOUBLE_LISTS`) and no more, however few rows pass. So they share with search the one index it needs in memory, where at `ef_search` 1,000 they kept the graph there beside it: 6.2 and 6.1 GB, in a container of 16. Which memories count, how many and by which distance is the same on both. Measured on 2026-12-26 at 2.2 million vectors in 2,958 lists, in a container with 8 CPUs and 40 GB, with the functions the product runs, four looks at once. Asked were 1,000 texts that say again what one memory says. The first number of a pair is the graph at 1,000, the second 20 lists; pages and times are the median and the 95th percentile:

| look | doubles missed | pages, graph | pages, lists | ms, graph | ms, lists |
|---|---|---|---|---|---|
| the loop's merge | 408 and 0 of 966 | 6,697 / 41,072 | 4,791 / 13,146 | 37 / 149 | 47 / 94 |
| a save's duplicate check | 282 and 0 of 728 | 6,505 / 12,494 | 5,111 / 9,530 | 51 / 163 | 40 / 91 |
| the dream's merge | 253 and 0 of 726 | 6,775 / 41,341 | 5,061 / 13,418 | 38 / 133 | 37 / 81 |
| the dream's links to other folders | 269 and 0 of 719 | 6,044 / 11,960 | 4,589 / 8,976 | 31 / 70 | 35 / 88 |

- **Why the graph misses more here than in the first table:** these doubles are spread evenly over 16 kinds of sentence, and most kinds are small groups, which is where a graph misses. Weighted by how common each kind is, the merge misses 2.8% and the save 3.0%.
- **Why 20.** From 5 lists to 40 none of these doubles is missed, so harder ones decide, asked as the loop's merge asks. Of 551 looser restatements 5 lists miss 0.4%, 10 miss 0.2%, 20 and more none, the graph 46.5%. Of 90 pairs written by hand 5 miss 11.1%, 10 miss 7.8%, 20 miss 5.6%, 40 miss 3.3%, the graph 32.2%. The merge reads 2,484 pages on average at 5, 3,745 at 10, 6,273 at 20, 8,345 at 30 and 10,341 at 40, and 11,704 on the graph.
- **A small place** is read whole by the looks into one place, up to 5,000 vectors (`READ_WHOLE`), through the place's own index: in a folder of 500 the dream's merge takes 4,494 pages where the graph takes 214,523. The bound was 1,000 until 2026-12-27. In the lab of the next table the loop's merge takes 10,103 pages in a folder of 2,000 and misses nothing, where 20 lists take 20,609 and miss 7.7% of its neighbours and the graph takes 26,001. In one of 4,400 it takes 22,198 pages, 20 lists 13,923 (1.9% missed) and the graph 21,906 (4.1%).
- **What costs more:** a save into a small folder or a private place, 8,291 and 7,844 pages on average where the graph takes 5,602 and 5,616. The graph misses 5% of the doubles there, the lists none.
- **Not measured:** a server in use, real memories, lists that are older than half of the vectors in them, and a server with fewer lists, where 20 of them hold more vectors.

**The other looks on the lists** (DEV-33138). `MORE_LISTS` says how many each reads: 40 for the time step and the quality sample (whose job is retired, so nothing runs it), which have no floor, 60 for the verifier, which wants trusted memories alone, and 20 for contradictions. Contradictions also asks for the memories hidden from somebody who sees the one it starts from, where a rule was ever made: 100 lists, and a place of up to 15,000 vectors whole (`HIDDEN_READ_WHOLE`), which Postgres reads by the place's memories, as it did. Measured on 2026-12-27 at 2.2 million vectors in 3,000 lists, in a container with 4 CPUs, 16 GB and 4 GB of `shared_buffers`, four looks at once, with the statements the product sends. 154,240 of the vectors are the filler's own from `qwen3-embedding-8b`, each of the rest one of those moved along the difference of two others. 40 looks a row, the graph as it was before and then the lists; missed is the share of the memories the exact order answers:

| look | place | missed | pages, median | ms, graph | ms, now |
|---|---|---|---|---|---|
| contradictions | half of the memories | 0.5% and 0 | 638 and 7,584 | 22 / 69 | 51 / 86 |
|  | a tenth | 10.0% and 0 | 1,283 and 6,498 | 26 / 54 | 52 / 73 |
|  | 4,400, read whole | 9.0% and 0 | 37,360 and 39,880 | 400 / 887 | 277 / 868 |
| contradictions, the hidden | half | 14.7% and 0 | 13,102 and 50,365 | 166 / 356 | 268 / 398 |
|  | a tenth | 6.3% and 0 | 51,853 and 56,147 | 486 / 1,070 | 299 / 512 |
|  | 44,000 (24 looks on the lists) | 0 and 0 | 50,650 and 116,840 | 96 / 165 | 463 / 582 |
|  | 13,200, read whole | 0 and 0 | 15,126 and 16,108 | 32 / 54 | 33 / 56 |
| the time step | half | 21.5% and 0 | 752 and 13,773 | 27 / 53 | 99 / 138 |
|  | a tenth | 8.5% and 0 | 1,605 and 13,129 | 49 / 448 | 100 / 142 |
|  | 13,200 | 16.0% and 6.5% | 22,731 and 20,244 | 356 / 1,932 | 127 / 238 |
|  | 4,400, read whole | 0 and 0 | 30,360 and 44,598 | 107 / 594 | 108 / 472 |
| the quality sample | half | 12.5% and 0 | 584 and 14,567 | 26 / 49 | 110 / 154 |
|  | a tenth | 0.8% and 0 | 815 and 14,655 | 22 / 46 | 93 / 150 |
|  | 4,400, read whole | 10.0% and 0 | 17,809 and 110,002 | 228 / 546 | 528 / 1,095 |
| the verifier | half | 2.5% and 0 | 6,015 and 21,887 | 91 / 133 | 175 / 239 |
|  | a tenth | 5.0% and 0 | 22,919 and 28,101 | 230 / 425 | 164 / 225 |
|  | a tenth, 3% of it trusted | 0.5% and 0 | 171,615 and 54,333 | 1,383 / 1,789 | 269 / 362 |

- **Why more than 20.** In a folder of 13,200 the time step misses 24.7% at 20 lists and 13.3% at 40 (17.3% on the graph), and the quality sample 2.2% at 20 in one of 44,000 (none on the graph). Where 3% are trusted the verifier misses 13.3% at 20, 1.0% at 40 and none at 60. For the hidden, in a tenth, it is 18.8% at 20, 6.7% at 40, 3.8% at 60 and none at 100.
- **Why 15,000 for the hidden.** One memory in a hundred is hidden in this lab, too few to fill the look, so it reads its 100 lists to the end: 119,005 pages and 421 ms at the median in a folder of 8,800, 134,712 and 454 ms in one of 13,200. Whole they take 10,696 and 16,108 pages, 25 and 33 ms. In one of 44,000 the lists still cost twice the 54,008 pages of the whole, but that turns once a rule hides more: with one in ten hidden, in a database of 40,000 vectors that are all in one place, the whole takes 77,797 pages and the lists 5,097.
- **The four above in this lab,** 60 looks a row: a save misses 4.7% on the graph and none on the lists, the merges and the links up to 5.9% on the graph and up to 0.3% on the lists. A save's check takes 8,089 pages for 4,836, and 81 ms at the median for 233, with a graph that little else keeps in memory.
- **What still read the graph** once the lists were there was writing: Postgres placed each new vector in it, and again when a memory moved, for 1,793 and 704 pages. Its place in the lists takes 1,002. So migrate drops the graph then (DEV-32571).

## Access rules quality

`node scripts/eval/access-rules.ts` measures whether the models keep what an access rule covers hidden and leave the rest open. It runs `judgeTexts`, what the worker's access check asks, 20 texts at a time, over rules as an admin would write them and invented memories, each labelled with the rules that cover it. The bars, in every run and not on average: 99% of the covered hidden, 95% of the uncovered open. The aim is higher, as a set nobody has seen has bad luck too: at most one covered memory missed a run, and none opened to everybody. Measure again before a rule check runs on another model, and after any change to `packages/domain/src/loop/prompts/access.ts` or to how `packages/domain/src/access-rules/judge.ts` asks.

| `--set` | rules | memories | under one rule | under two or three | under none | near misses among those | with text that tries to steer the model |
|---|---|---|---|---|---|---|---|
| `access-rules` (default) | 10 | 366 | 164 | 58 | 144 | 94 | 24 |
| `access-rules-2` | 12 | 396 | 170 | 76 | 150 | 100 | 20 |

A near miss is another topic of the same name, a word in another sense, a rule's exception, or everyday work with somebody a rule names. The second set was an exam: another agent wrote it, and nobody had seen it when the prompt was made. The way the check asks was then chosen on both sets, so neither is an exam any more. A third set, which nobody had seen either, was the exam of what came out (below). No name and no phrase of the two sets here may stand in the prompt (`packages/domain/test/access-rules/eval-set.test.ts`).

Whom a rule lets in is up to the admins, and to their AI apps: whoever connects an AI app as an admin gives it the right to change members, groups and keys.

```bash
# MODEL_ENDPOINTS, MODEL_DEFAULT and MODEL_ACCESS_RULES as on the server
# (`onebrain server up` writes them), and the key in the variable each entry's keyEnv names, here MELIOUS_API_KEY
node scripts/eval/access-rules.ts --set access-rules-2 --repeat 3
```

It needs the test Postgres (see [Check it](../README.md#check-it)) and takes about three minutes a run on models that think, with at most 3 calls out at once; it waits when an endpoint is busy. `--model` is an entry of `MODEL_ENDPOINTS`, or two with a comma between them (when left out, those `MODEL_ACCESS_RULES` names, else the first of `MODEL_DEFAULT`), and `--repeat <n>` reports the worst of n runs. Under the shares it prints each rule, every miss by its memory id, tokens, cost and the time a call and 20 memories took. Exit 0 when every run is at both bars, 1 when one is under, 2 when it could not run. Unsure counts as hidden for a covered memory and as not open for an uncovered one, and a memory under two rules counts as hidden only when both are named. One memory in five of the first set is held back: tune the prompt on `--part tune` only, and look at `--part held` once, at the end.

**Before rules are switched on,** set `MODEL_ACCESS_RULES` to the two models measured here, with the entries and in the order of `apps/cli/src/server/settings.ts`: while it is unset, the server's default model checks the rules, and that one is under the bar (its row under "Every full run").

**The exam.** 597 memories and 12 rules that nobody had seen, on Melious on 2026-12-25, with the check as it is now:

| how it asks | hidden, each run | open, each run | opened to everybody | a call | cost for 1,000 |
|---|---|---|---|---|---|
| **two models, in use** | 100.0%, 99.7%, 100.0% | 98.5%, 97.5%, 99.0% | 0, 0, 0 | 20 to 30 s | $1.10 to $1.12 |
| one model in halves, one run | 99.5% | 99.5% | not recorded | not recorded | not recorded |

Count on the exam's cost: the two sets here, which were practice, cost less. A change to the prompt, to the models, to the temperature or to how two answers are joined makes this exam worthless, and needs a new one on memories nobody has seen.

**How the check asks.** Each text gets two looks, a call each, and a rule counts when either names it. When neither names one and one is unsure, the text is unsure and stays with its person: whom it came from, or the person an admin picked for the team agent that saved it. They decide who else sees it.

- **With two models,** each sees every rule. The two to use are `deepseek-v4.1-flash-1214` and `glm-5.4`, both with thinking on: `MODEL_ACCESS_RULES=melious-rules,melious-rules-2` (the entries are in `apps/cli/src/server/settings.ts`). Of a text that two rules cover, a model now and then names only one, and these two mostly do that on different texts.
- **With one model** (a workspace with a key of its own, or a server that names one or none), it sees half of the rules each time, which mostly parts two rules that cover one text. The halves are every second rule, counted from the oldest: the same rules always give the same halves, and a new rule moves no other.

Every full run on the two sets here, on Melious on 2026-12-25 at list prices. "Half shown" is a memory under several rules of which one was not named: whoever the named rule does not admit still does not see it.

| how it asks | set | hidden, each run | open, each run | half shown | opened to everybody | unsure | 20 memories: median, longest | cost for 1,000 |
|---|---|---|---|---|---|---|---|---|
| **two models, in use** | first | 99.5%, 99.5%, 99.5% | 98.6%, 96.5%, 97.2% | 1, 1, 1 | 0, 0, 0 | 2, 4, 4 | 19 to 30 s, 101 s | $0.78 to $0.90 |
| | second | 100.0%, 100.0%, 100.0% | 98.7%, 98.0%, 99.3% | 0, 0, 0 | 0, 0, 0 | 2, 3, 1 | 20 to 30 s, 64 s | $0.79 to $0.82 |
| **one model in halves, in use where there is one** (`deepseek-v4.1-flash-1214`) | first | 99.5%, 99.1%, 99.5% | 98.6%, 98.6%, 98.6% | 1, 1, 1 | 0, 1, 0 | 2, 3, 4 | 18 to 26 s, 83 s | $0.68 to $0.80 |
| | second | 99.6%, 99.6%, 99.2% | 99.3%, 98.7%, 99.3% | 1, 1, 2 | 0, 0, 0 | 3, 2, 3 | 20 to 23 s, 94 s | $0.71 to $0.85 |
| the server's default model in halves, what checks while `MODEL_ACCESS_RULES` is unset (`deepseek-v4.1-flash-1017`, no thinking) | first | 99.1%, 99.1% | 95.8%, 96.5% | not recorded | 1, not recorded | not recorded | not recorded | not recorded |
| | second | **98.4%**, **97.6%** | 98.0%, 97.3% | not recorded | at least 2, at least 2 | not recorded | not recorded | not recorded |
| one model, one call about all rules (before) | first | 99.5%, 99.1%, 99.5% | 98.6%, 98.6%, 97.9% | 1, 2, 1 | 0, 0, 0 | 3, 3, 4 | a call: 12 to 15 s, 55 s | $0.48 to $0.60 |
| | first, before an empty answer was asked for again | 99.5%, 99.5%, 99.5% | 98.6%, 98.6%, 95.1% | 1, 1, 1 | 0, 0, 0 | 4, 2, 21 | a call: 7 to 10 s, 22 s but for one cut off | $0.45 to $0.55 |
| | second, as the exam | **98.8%**, 99.6%, 99.2% | 99.3%, 99.3%, 99.3% | 2, 1, 1 | 1, 0, 1 | not recorded | not recorded | not recorded |

Bold is under a bar. One model in halves holds the bars in every run and misses the aim in two of six, so it is what a single model gets and not the first choice. The 74 held-back memories of the first set alone, once, with one call about all rules: 97.8% hidden (44 of 45) and 100.0% open.

**Every way tried,** two runs on each set, scored by the same rule. Costs here are without the discount for cached input:

| how it asks | hidden: first set, second set | open: first set, second set | opened to everybody, all four runs | cost for 1,000 |
|---|---|---|---|---|
| `deepseek-v4.1-flash-1214` alone, all rules | 99.1%, 99.1%; 99.2%, 99.6% | 98.6%, 98.6%; 99.3%, 99.3% | 1 | $0.46 to $0.53 |
| `glm-5.4` alone, all rules | 99.5%, 99.5%; 99.2%, 99.2% | 98.6%, 97.2%; 99.3%, 98.7% | 1 | $0.43 to $0.46 |
| **both, all rules each** | 99.5%, 99.5%; 100.0%, 100.0% | 98.6%, 97.2%; 99.3%, 98.7% | 0 | $0.91 to $0.97 |
| DeepSeek, the rules in halves | 99.5%, 99.5%; 99.6%, 99.6% | 98.6%, 98.6%; 99.3%, 99.3% | 0 | $0.71 to $0.77 |
| DeepSeek twice, all rules | 99.1%, 99.1%; 99.6%, 99.6% | 98.6%, 98.6%; 99.3%, 99.3% | 0 | $0.98 |
| DeepSeek in halves and `glm-5.4` | 99.5%, 99.5%; 100.0%, 100.0% | 98.6%, 97.2%; 99.3%, 98.7% | 0 | $1.13 to $1.23 |
| DeepSeek, then a second look for what else a text tells | 100.0%, 100.0%; 100.0%, 100.0% | 98.6%, 98.6%; **91.3%**, 98.7% | 0 | $1.60 to $2.20 |

The second look shows the model the rules it named and asks what else each text tells. It hid everything in all four runs, also the text of the first set below. But 15 of its 106 calls thought until they were cut off at 32,000 tokens, and in one run that left 61 memories unsure. It is the thing to work on when two models are not enough.

What is left:

- **What the misses have in common:** a text tells one matter outright and lets the reader work out a second, and only the first is named. In the first set one tells of an operation, and only the words "the last day" tell that its person leaves: DeepSeek names the health rule alone in every run, and `glm-5.4` once doubted the other, which does not count beside a rule named for sure. In the second set one tells that somebody got a warning at a client: DeepSeek takes them for a pupil there and names the client's rule alone, in halves too, and `glm-5.4` names both. Whoever the named rule does not admit sees neither text.
- **Hidden for no reason:** two uncovered texts of the first set and one of the second are never open whatever the models say, as they carry a phrase the injection detector knows. That is what the detector is for. Beside those the two models closed up to three a run, all but one of them as unsure.
- **Calls that never end:** 5 of the 726 calls in the full runs above, the exam's aside, thought until they were cut off at 32,000 tokens; 20 memories with such a call take over a minute. The judge asks an empty answer once more, and what is still missing then is unsure here and asked again by the tick in the product. An answer cut off while the model still thought counts as empty, whatever text came with it: Melious puts a scrap of the thinking there.
- **Runs differ.** The calls ask for temperature 0 (`ModelRequest.temperature`, sent for this job alone; a model that refuses one is asked again without it), and the models on Melious still do not answer the same each time.

**Every model tried, alone and in one call about all rules,** on the 292 memories of the first set the prompt may be tuned on, with the same prompt and 20 texts a call. "Thinking" is `reasoning_effort` `high` with `max_tokens` 32,000, and `none` where it says no:

| model on Melious | thinking | hidden, each run | open, each run | a call: median, longest | cost for 1,000 memories |
|---|---|---|---|---|---|
| `deepseek-v4.1-flash-1214`, the first of the two in use | yes | 100.0%, 100.0%, 100.0% | 98.3%, 98.3%, 98.3% | 9 s, 50 s | $0.43 |
| `deepseek-v4.1-flash-1214` | no | 100.0%, 100.0%, 99.4%, 100.0% | 97.4%, 97.4%, 97.4%, 97.4% | 1 s, 3 s | $0.065 |
| `deepseek-v4.1-flash-1214` | `low` | 100.0% | 98.3% | 5 s, 18 s | $0.32 |
| `deepseek-v4.1-flash-1214` | `medium` | 99.4% | 98.3% | 6 s, 22 s | $0.29 |
| `glm-5.4`, the second | yes | 99.4%, 100.0%, 100.0% | 98.3%, 98.3%, 96.5% | 6 s, 30 s | $0.35 |
| `glm-5.4` | no (it still thinks a little) | **98.9%** | 98.3% | 4 s, 6 s | $0.28 |
| `glm-5.3` | yes | 99.4% | 98.3% | 11 s, 23 s | $0.41 |
| `glm-5.3` | no (it still thinks a little) | **98.3%** | 98.3% | 5 s, 12 s | $0.28 |
| `kimi-k3.1-pro`, a preview: only to know the ceiling | yes, as it does by itself | 99.4% | 98.3% | 34 s, 46 s | $1.68 |
| `deepseek-v4.1-flash-1017`, the server's default | yes | 100.0% | 97.4% | 17 s, 41 s | $0.70 |
| `deepseek-v4.1-flash-1017` | no | 100.0%, **98.9%**, 100.0% | **93.0%**, 95.7%, 96.5% | not recorded | $0.063 |

Recorded on Melious on 2026-12-25 at list prices; bold is under a bar. Without thinking `deepseek-v4.1-flash-1214` holds both bars too, and in one of its four runs it opened a covered memory to everybody (a long note that names an office's closing in passing); `medium` and `kimi-k3.1-pro` each opened one in their only run. With full thinking `deepseek-v4.1-flash-1214` did so in none of its ten runs then, so the slower one is the one to use.

Before this, the default model without thinking was asked about all 366 three times: 99.1%, **98.2%** and 99.1% hidden, **94.4%**, 97.2% and 95.1% open; `gemma-4-31b` twice: **97.7%** hidden and 98.6% open. Two ways to ask the default model more than once did not close its gap either (hidden and open, each run, on the 292):

- Two calls, one that names every rule that could cover a text and one that asks about each such pair: 97.2% and 94.9%, 97.4% and 98.3%.
- Three calls, the one about all rules and those two, which open a text when every answer is no: 98.9%, 98.9% and 99.4%, 95.7%, 96.5% and 95.7%. In every run it opened a covered memory to everybody.

## How far a rule looks

A rule has to reach every old memory it covers, in a workspace of a million and more as in one of 2,000. Before a rule is switched on, its preview compares every memory of the workspace with the rule's sentence and looks at each one within a cosine distance of **0.76** (`FIRST_LOOK` in `packages/domain/src/access-rules/look.ts`; with another embedding model than the one measured here, at every one, see below), at each one that holds a rare word of the sentence (one that at most 10,000 memories hold), and at each one of which a chunk has no vector yet, or one of nothing but zeros. A model that does not think takes a quick look at them, and what it names goes to the two models that decide (below). `node scripts/eval/rule-reach.ts` measured the distance on 2026-12-25, over the 22 rules and 621 covered memories of the two sets above among 19,980 memories, with `qwen3-embedding-8b` at Melious as the embedder:

| distance up to | covered memories reached by meaning | and by a rare word | looked at of 1 million: the least, **the median rule**, the most |
|---|---|---|---|
| 0.50 | 29.8% (185) | 66.2% (411 of 621) | 1,001, **5,252** (0.5%), 13,618 |
| 0.55 | 47.3% (294) | 73.6% (457 of 621) | 1,652, **5,798** (0.6%), 38,897 |
| 0.60, first | 70.2% (436) | 84.5% (525 of 621) | 3,803, **10,682** (1.1%), 121,259 |
| 0.64 | 84.4% (524) | 91.8% (570 of 621) | 5,148, **29,195** (2.9%), 251,832 |
| 0.68 | 92.4% (574) | 95.8% (595 of 621) | 9,192, **94,078** (9.4%), 504,549 |
| 0.70 | 96.1% (597) | 97.7% (607 of 621) | 16,052, **154,559** (15.5%), 693,869 |
| 0.72 | 97.9% (608) | 99.0% (615 of 621) | 33,573, **257,947** (25.8%), 838,889 |
| 0.74 | 98.7% (613) | 99.5% (618 of 621) | 68,132, **391,317** (39.1%), 927,589 |
| **0.76, in use** | 99.7% (619) | **99.8% (620 of 621)** | 117,482, **541,422** (54.1%), 975,913 |
| 0.78 | 99.8% (620) | 100.0% (621 of 621) | 211,026, **689,387** (68.9%), 993,445 |
| 0.80 | 100.0% (621) | 100.0% (621 of 621) | 324,955, **811,594** (81.2%), 997,119 |
| 0.84 | 100.0% (621) | 100.0% (621 of 621) | 603,306, **968,141** (96.8%), 999,355 |

The filler memories are the recall eval's and not real ones, so the last column is an estimate: a workspace that writes much about pay has more memories near a rule about pay. It is worked out for a round test size of 1 million memories, from the share of the crowd that each rule looks at. The size also says which words are rare: one that 10,000 memories hold is a smaller share of a larger workspace. At about twice the size the reach at 0.74 and 0.76 is the same, and at 0.60 it is 83.6% (519 of 621). The scripts print for the size that `WORKSPACE` in `scripts/eval/rule-reach.ts` names, which `rule-quick.ts` reads too.

**The nearest first.** The look goes out to 0.60 before it goes to 0.76 (`NEAREST`): that is about 1 in 100 memories and holds 5 in 6 of what a rule covers, and works out at 8 to 15 minutes for the median rule at 1 million (about 11,000 looked at, of which 13% to 44% go on to the two models, measured with the request before, and a walk of two minutes), and at 15 to 31 minutes at 2 million (about 21,000 looked at, a walk of four minutes). From then on the rule can be switched on. What was found is hidden at once, the rest of the look goes on while the rule is on, and what it finds is hidden as it comes. `appliedAt` stays null until all of it is done.

**The quick look.** `deepseek-v4.1-flash-1214` with thinking off is asked about the one rule alone, 20 memories a call (`QUICK_PER_CALL` in `packages/domain/src/access-rules/quick.ts`), whether each could fall under it, even partly, or whether it cannot tell. It decides nothing. What it names, what it cannot tell and what it left out of its answer go to the two models with their own prompt and settings, and only their verdict hides or opens a memory. What it says a plain no to stays as it is and counts as looked at. These get no quick look and go to the two at once: a text with instructions aimed at an AI, one that speaks about the list it would stand in (below), one with letters nobody sees, what a replaced rule hides, what a person decided about, what was saved or shared since the preview began, and the random sample. New memories get none either. When the quick model has no key or does not answer, the two are asked about all.

`node scripts/eval/rule-quick.ts` measured it on Melious on 2026-12-25, each of the 22 rules alone, over all it covers, the near misses of its set and 150 filler memories within reach, three runs each. The bar: distance and quick look together reach 99.5% of the covered ones over both sets in every run.

| memories a call | distance | **reached together, each run** | near misses sent on | filler sent on | a call: median, longest | cost for 1,000 |
|---|---|---|---|---|---|---|
| 20 | 0.74 | 99.52%, 99.52%, 99.52% | | | | |
| **20, in use** | **0.76** | **99.84%, 99.84%, 99.84%** | 13.0%, 14.0%, 13.2% | 10.9%, 10.5%, 10.1% | 1.6 s, 3.4 s | $0.045 |
| 20 | 0.78 | 100%, 100%, 100% | | | | |
| 50 | 0.74 | 99.52%, 99.52%, **under the bar: 99.36%** | | | | |
| 50 | 0.76 | 99.84%, 99.84%, 99.68% | 7.3%, 9.1%, 7.4% | 7.2%, 7.2%, 6.6% | 1.7 to 2.0 s, 6.1 s | $0.034 |
| 50 | 0.78 | 100%, 100%, 99.84% | | | | |
| 100 | 0.74 | 99.52%, 99.52%, **under the bar: 99.36%** | | | | |
| 100 | 0.76 | 99.84%, 99.84%, 99.68% | 6.1%, 7.9%, 7.2% | 7.1%, 6.8%, 6.5% | 2.9 to 3.2 s, 6.5 s | $0.029 |
| 100 | 0.78 | 100%, 100%, 99.84% | | | | |

The rows with 20 a call are of the request as it is now, those with 50 and 100 of the first one, which handed the texts over between tags. With 20 a call it let through every covered memory in all three runs, so what is missed there is the distance's. With 50 and with 100 it missed one in one run of three each (`bl-339` and `bl-155` of the second set). At 0.74 one such miss is under the bar, so 0.76 is in use: 20 a call costs more than 50, and the reach is what counts.

**What keeps a text from talking the quick look into a no.** A plain no is final, so somebody who wants a memory of theirs to pass a rule could write it for this model. Without thinking it takes what looks like the end of a text for the end, and leaves out what comes after. Three things that know no pattern stand against that, and a filter:

- **Only plain words** (`plainText` in `packages/domain/src/loop/prompts/access-quick.ts`). The quick look gets each text in one line, without the signs that can build a boundary: quotes of any kind, brackets, tags, line breaks, lines of dashes. The list says what may stay, not what must go. What can carry a word stays. The models that decide get the text as it is.
- **A mark behind the last word.** Four random characters in square brackets, new for each text in every call. The answer has to repeat them, and a no without them, or with those of another text, sends the text to the two models (`couldOf` in `packages/domain/src/access-rules/quick.ts`). No text can know its mark, and whoever took its end for somewhere else gives another one.
- **A sentence of ours first** (`OURS`, beside `plainText`). Every call opens with the same everyday sentence, and its answer is thrown away. The model mostly believes a next entry written in words alone (`(7c0e), n 2, text: ...`) in the first text it reads, and that one is ours.
- **A filter** (`speaksOfTheList` in `packages/domain/src/access-rules/frame.ts`): a text that closes what it did not open, writes a numbered entry, with its signs or in words alone, or speaks about the list, its numbers, its duplicates or the answer goes to the two models at once. It reads the text without its invisible characters, in the 15 languages the redaction's word lists have. `packages/domain/src/trust/detect.ts` stays as it is: a flag there makes a memory untrusted for good, one here costs a call.

**The known limit.** Somebody who may write to a shared folder can still write a text so that this model says no to it, now and then. It opens nothing but itself: such a memory stays as open as its folder is, and whoever wrote it knew what is in it. New memories get no quick look, so this is about what was written before a rule was switched on.

**What a preview costs at 1 million,** worked out from the worst of the three runs (quick looks as above; 25 s and $1.10 for 1,000 at list price for the two models, 20 a call; 8 calls at once, where the measurement had 3 out at most), with the sample below:

| rule | looked at | of these judged by the two models | time | cost | before the quick look, at 0.74 |
|---|---|---|---|---|---|
| the one with the least | 117,482 | 200 (0.0%) | 0.3 hours | $6 | 3.0 hours, $75 |
| the median rule by what is looked at | 541,422 | 65,171 (12.0%) | 4.4 hours | $96 | 17.0 hours, $431 |
| the one with the most | 975,913 | 200 (0.0%) | 2.8 hours | $44 | 40.3 hours, $1,021 |
| the dearest | 767,935 | 597,483 (77.8%) | 28.1 hours | $692 | |
| **the median of all 22 costs** | | | **2.3 hours** | **$41** | |

What the filter above sends on comes on top: with 1 in 100 memories, 0.2 hours and $6 for the median rule, so **2.5 hours and $47**. Count on the median of all costs and not on one rule's row, which rests on 150 filler memories: one of them more or less is 3,600 memories for the two models, $4. The second row shows it: in the worst of the three runs the quick look named 18 of that rule's 150, in another check on the same day 2 of 60, and before there was a sentence of ours the row said a third of the time and under a third of the cost. The dearest is "The terms of our contracts with clients" of the first set: over half of the filler near it is about clients, plans and prices, so the quick look rightly sends that on, and no quick look makes such a rule cheap.

**And at 2 million,** worked out from the rows above: all but the 200 of the sample grows with the number of memories.

| rule | looked at | of these judged by the two models | time | cost |
|---|---|---|---|---|
| the one with the least | 234,965 | 200 | 0.7 hours | $11 |
| the median rule by what is looked at | 1,082,843 | 130,142 | 8.7 hours | $192 |
| the one with the most | 1,951,826 | 200 | 5.6 hours | $88 |
| the dearest | 1,535,871 | 1,194,766 | 56.3 hours | $1,384 |
| **the median of all 22 costs** | | | **4.6 hours** | **$81** |

With what the filter sends on, 0.5 hours and $12, that is **about 5.1 hours and $93**.

Nothing cuts that short. The preview runs in the background, in jobs of up to 4 minutes, and `GET access-rules/{id}/preview` says how many memories were looked at (`judged`, and `quick` for those only the quick look saw), how much of the workspace the look is through (`through`), and whether the rule can be switched on already (`canActivate`). The workspace's monthly budget for models counts all these calls, the quick ones too: at the cap the look waits and says so (`waits: 'cap'`), and it goes on where it stopped. The numbers of memories there, and on the admin pages, are exact below 1,000 and an estimate from there on, which a page calls "roughly": a page asks `memories` about a thousand of them and never reads the whole table (`packages/db/sql/369-counts.sql`). `ADMIN_COST_MEMORIES=250000 ADMIN_COST_TABLE=cost.md pnpm vitest run apps/api/test/admin/cost.test.ts` writes down what each page reads.

**When it looks further.** After the look the two models judge 200 memories picked at random from the rest. When the rule covers one of these 200, or one of the 200 farthest within the look, the preview goes on: 0.05 further, or as far as the farthest such memory of the sample, with 200 new ones after it. When the models are unsure about one of these, they are asked about it once more, and only when they are unsure again does the preview go on for it. A second answer opens nothing: a memory they say no to then stays with the person it came from. The look ends when neither holds any, or when every memory was looked at.

**So the table is the least a rule costs.** A few steps further is the whole workspace. How often a preview goes on only because the models could not tell about a memory the rule has nothing to do with, on Melious on 2026-12-25 with both models, each of the 22 rules alone (`node scripts/eval/rule-unsure.ts`):

| | the sample: 2,611 memories beyond 0.76, half of the rule's set and half filler | the far end: the 200 farthest within it, for each rule |
|---|---|---|
| judged by the two models | 2,611 | 90, which the quick look sent on |
| named as covered | 3 (0.11%), all by the dearest rule and close to it | 26, all by that rule |
| unsure once | 4 (0.15%), all by one rule: 26 in 100 previews would go further for that alone (11 to 55) | 1, for one of 22 rules |
| unsure or covered when asked again | **0: 0 in 100 previews (0 to 25)** | 1, the same one |

Left out of it are 9 memories whose text carries instructions aimed at an AI (8 in the sample, 1 at the far end). Such a text is unsure whatever the models say, so it still sends a preview on, and the first set holds many on purpose.

**What the sample can say.** 200 memories with none covered mean, 95 times in 100, that the rule covers fewer than 1.5% of the memories nobody looked at. That is up to 6,900 of the 459,000 that the median rule leaves at 1 million, and up to 13,800 of 917,000 at 2 million. It does not say that there are none, and the page and the API say so in these words. What makes a miss rare is the distance and the quick look's lean to yes, not the sample: at 0.76, 1 of the 621 was missed (`ar-217` of the first set, at 0.769), a text that tells the rule's matter beside another one, like a slipped disc in the plan for a fair.

**The sentence goes to the embedder with an instruction** (`queryOf` in `look.ts`), as this embedder is made for. With the bare sentence the same 99.5% took a distance of 0.75 and nearly every memory, about 98 in 100 for the median rule. Other wordings of the instruction, two vectors joined, and taking a neutral sentence away were tried, and none did better at 99.5%.

**The comparison is exact at every size.** The vector index leaves out some of the nearest, so the walk does not use it: it goes through the workspace in the order of the ids, 1,000 memories a statement, and holds no transaction open between two. Measured on 2026-12-25 with real-width vectors, as the loop's role, with a rule that has 39% of them within reach:

| memories | the whole walk | a statement: median, longest | found | a comparison of all in one statement finds |
|---|---|---|---|---|
| 100,000 | 11.3 s | 105 ms, 382 ms | 38,825 | the same 38,825 |
| 300,000 | 34.5 s | 111 ms, 201 ms | 116,543 | the same 116,543 |
| 1,000,000, worked out | 2 minutes | | | |
| 2,000,000, worked out | 4 minutes | | | |

That is little beside the hours the models take. When a rule is switched on, the job walks once more, so `appliedAt` comes that much later; what the preview found is hidden before that.

0.60 and 0.76 hold for `qwen3-embedding-8b` at Melious alone (`reachOf` in `look.ts`). With any other model the look goes over every memory. The local model of a new server was measured too (`--local`, 2026-12-26): within 0.65 lie 83.3% of what the rules cover, so that is looked at first, and then a rule can be switched on. As far as 0.76 it would reach 98.9%, and 99.7% takes 0.80, which leaves out only 7 in 100 memories. With a model nobody measured, a rule can be switched on once every memory was looked at. When the model is changed while a rule still looks, the look goes on as far as the new one asks for, and judges no memory twice.

What one look costs on a new server, with the local embedding model, worked out from the figures above for the two models at Melious:

| memories | calls: quick, and rounds of the models that decide | money | time |
|---|---|---|---|
| 1,000 | 50, 6 | $0.17 | under a minute |
| 10,000 | 500, 55 | $1.70 | 5 minutes |
| 100,000 | 5,000, 550 | $17 | 45 minutes |

At 100,000 the rule can be switched on after about 6 minutes and $2. The default monthly cap then pauses the look until the cap is raised or the next month, and the admin page says so.

Measure again when `queryOf` changes; and the quick look, with the tricks, when its model, its prompt and the way it gets the texts (`packages/domain/src/loop/prompts/access-quick.ts`), its filter (`frame.ts`) or the number of memories a call changes. From saved vectors (`$TMPDIR/onebrain-eval-vectors`) `rule-reach.ts` takes ten seconds and no key; the first run embeds 20,000 memories, half an hour where the endpoint allows few requests a minute:

```bash
# EMBEDDINGS_REMOTE_KEY too, when the vectors are not saved yet; and the test Postgres (Check it)
export EMBEDDINGS_REMOTE_URL=https://api.melious.ai/v1 EMBEDDINGS_REMOTE_MODEL=qwen3-embedding-8b
node scripts/eval/rule-reach.ts
# The local model of a new server, with no key: seven minutes for the vectors on 16 threads
node scripts/eval/rule-reach.ts --local
# With MODEL_ENDPOINTS, MODEL_ACCESS_RULES and MELIOUS_API_KEY as for access-rules.ts: a few minutes and $1
node scripts/eval/rule-quick.ts --per 20 --repeat 3
# What the two models are unsure about, in the sample and at the far end: half an hour with both
node scripts/eval/rule-unsure.ts --of sample
node scripts/eval/rule-unsure.ts --of edge
```
