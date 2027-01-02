# How fast the reads are

The web app makes the same sixteen reads on every page. This file says how they are measured, at what size, what the last measurement was, and what is proposed but not done.

The sizes are synthetic: the load script invents every row. The timings were taken on a shared machine under load, so they compare with each other and are no promise for another machine.

## The goal

Each read answers in 300 ms or less: the median of 10 warm runs, timed at the domain function with its whole transaction, on the test Postgres of `pnpm db:up`. Three callers: a workspace admin; a member in two groups with three grants of their own, who reads about half the restricted folders; and an agent key limited to a folder of about 1,000 nodes.

Hybrid search has its own bar, the search bar: p50 at most 150 ms and p95 at most 300 ms at 200,000 memories with embeddings, over 100 runs for each caller ("Hybrid search at 200,000 memories" below).

## The size

One workspace, as large as a big team's gets:

| What | How many |
|---|---|
| Nodes | 20,000: 1,500 folders up to 6 deep, 300 of them restricted; 40 skills of 5 files; 2,000 nodes under 50 people's `me/` |
| File versions | 54,700, three a file on average |
| Memories, improvements, sources | 5,000; 2,000 (200 pending); 300 |
| Audit events | 200,000 over 90 days |
| People, groups, grants | 60 members in 8 groups, 400 grants |
| Agents | 25 with a key each, 5 keys limited to a path prefix |
| Loop | 30 locks, 90 days of `model_usage` |
| A second workspace in the same organization | 2,000 nodes |

## Run it

```sh
pnpm db:up
node apps/api/scripts/perf-reads.ts --json after.json            # about 4 minutes
node apps/api/scripts/perf-reads.ts --compare before.json        # adds Before and Change columns
node apps/api/scripts/perf-reads.ts --only "7 POST" --explain "7 POST"   # one read, with each statement's plan
node apps/api/scripts/perf-reads.ts --search-scale --only hybrid --keep perf.json   # the search bar: 200,000 memories with vectors, about 4 minutes to load
node apps/api/scripts/perf-reads.ts --attach perf.json --only hybrid --busy         # a write committed about every millisecond beside it
node apps/api/scripts/perf-reads.ts --attach perf.json --migrate --only hybrid      # after a change to a SQL file
```

The script (`apps/api/scripts/perf-reads.ts`, the load in `perf-load.ts`) is not a test and not in CI. It creates a database of its own with a random name on the local test Postgres, applies the schema as the tests do, loads it, analyzes, runs each read once to warm up and then ten times for each caller through the domain function, prints one table, and drops the database, also when it fails or is stopped. It refuses a server that is not local, and it never touches a database it did not create: each one carries its mark.

`--keep state.json` leaves the database, `--attach state.json` measures it again without loading, `--drop state.json` ends it. `--stale` stops after the two reads made before any analyze, and `--never-analyzed` loads a database nothing has analyzed. The two writes are timed once at the end of a whole run.

What the load does:

- It writes as the admin connection, set-based: one `insert` for each level of the tree (a parent is always there before its children), one statement for 200,000 audit events through the hash-chain trigger. About 60 seconds in all.
- Encrypted columns hold real ciphertext wherever a read decrypts them: `encryptField` for the bodies of the files the reads open (1,637 file versions), every memory, source, improvement title and reason, skill release, and each chunk the search query matches (about 2,300). Every other file body and chunk text reuses one real ciphertext: its bytes are real, its row is not, and no read decrypts it.
- Search chunks: 32,000 rows (one or two for each live file, one for each memory), each with the `tsvector` of its own words. No embeddings, unless --search-scale (below).
- The database is analyzed once while the first workspace holds twenty files and the second its 2,000 nodes, then loaded with autovacuum off, so the two reads made before the script's own `analyze` meet the statistics an import into a new workspace leaves. With that `analyze` the script also merges the pending list of every GIN index (`settle` in `perf-load.ts`), as autovacuum does on a server and a plain `analyze` does not: left unmerged, the list of `nodes_ancestors_idx` alone made the set of nodes a caller may read 3.4x to 5.1x slower in every read measured here (177 to 567 ms a call against 35 to 166, with 16,000 new nodes in it). A database kept before 28 December 2026 gets the same with `select gin_clean_pending_list('nodes_ancestors_idx')`, once, as its admin.

## The last measurement

18 November 2026, after the fixes of task 24b (`packages/db/sql/102-readable-once.sql`, `102-search-words.sql`). Before: 55 of 76 answered reads over 300 ms. After: 2, both the same read (see below).

The machine was overloaded while this ran, so every number is several times what a quiet server gives. Compare the columns, do not read them as a server's latency. Reads of a few milliseconds move by a millisecond or two between runs.

| Read | Caller | Before ms | After ms | Rows | Statements |
|---|---|---|---|---|---|
| 1 GET /v1/me | admin | 5.6 | 7.6 | 1 | 4 |
| 1 GET /v1/me | member | 7.6 | 6.2 | 1 | 4 |
| 1 GET /v1/me | agent | 4.5 | 4.5 | 1 | 3 |
| 2 GET tree, a folder with 200 children | admin | 999 | 150 | 200 | 6 |
| 2 GET tree, a folder with 200 children | member | 1046 | 163 | 200 | 6 |
| 2 GET tree, a folder with 200 children | agent | 937 | 142 | 200 | 6 |
| 2 GET tree, the top level | admin | 491 | 119 | 14 | 5 |
| 2 GET tree, the top level | member | 520 | 141 | 14 | 5 |
| 2 GET tree, the top level | agent | 739 | 141 | 31 | 6 |
| 3 GET tree counts=true, a folder with 200 children | admin | 1865 | 196 | 200 | 7 |
| 3 GET tree counts=true, a folder with 200 children | member | 3046 | 195 | 200 | 7 |
| 3 GET tree counts=true, a folder with 200 children | agent | 8515 | 160 | 200 | 7 |
| 3 GET tree counts=true, the top level | admin | 1637 | 199 | 14 | 6 |
| 3 GET tree counts=true, the top level | member | 2818 | 208 | 14 | 6 |
| 3 GET tree counts=true, the top level | agent | 8358 | 151 | 31 | 7 |
| 4 GET tree recursive, kind=file, sort=updated, limit=50 | admin | 751 | 196 | 50 | 5 |
| 4 GET tree recursive, kind=file, sort=updated, limit=50 | member | 1937 | 197 | 50 | 5 |
| 4 GET tree recursive, kind=file, sort=updated, limit=50 | agent | 9153 | 160 | 50 | 6 |
| 5 GET tree recursive, kind=folder, first page | admin | 586 | 189 | 500 | 5 |
| 5 GET tree recursive, kind=folder, first page | member | 748 | 208 | 500 | 5 |
| 5 GET tree recursive, kind=folder, first page | agent | 1613 | 146 | 51 | 6 |
| 5 GET tree recursive, kind=folder, every page | admin | 2173 | 744 **over** | 1546 | 20 |
| 5 GET tree recursive, kind=folder, every page | member | 2162 | 596 **over** | 1260 | 15 |
| 5 GET tree recursive, kind=folder, every page | agent | 1692 | 150 | 51 | 6 |
| 6 GET files, one file | admin | 466 | 128 | 1 | 6 |
| 6 GET files, one file | member | 513 | 120 | 1 | 6 |
| 6 GET files, one file | agent | 507 | 120 | 1 | 6 |
| 6 GET files/versions | admin | 502 | 120 | 5 | 6 |
| 6 GET files/versions | member | 532 | 127 | 5 | 6 |
| 6 GET files/versions | agent | 523 | 123 | 3 | 6 |
| 7 POST search, mode words, two words | admin | 2084 | 295 | 10 | 15 |
| 7 POST search, mode words, two words | member | 2209 | 279 | 10 | 15 |
| 7 POST search, mode words, two words | agent | 1793 | 172 | 10 | 15 |
| 8 GET improvements, status=pending | admin | 1312 | 166 | 200 | 6 |
| 8 GET improvements, status=pending | member | 1146 | 154 | 132 | 6 |
| 8 GET improvements, status=pending | agent | 2730 | 130 | 5 | 6 |
| 8 GET improvements, status=all, limit=50 | admin | 2394 | 241 | 50 | 6 |
| 8 GET improvements, status=all, limit=50 | member | 2582 | 200 | 50 | 6 |
| 8 GET improvements, status=all, limit=50 | agent | 2849 | 129 | 42 | 6 |
| 9 GET memories, first page | admin | 2273 | 192 | 100 | 5 |
| 9 GET memories, first page | member | 3743 | 168 | 100 | 5 |
| 9 GET memories, first page | agent | 1135 | 141 | 100 | 5 |
| 10 GET readers, a restricted folder | admin | 247 | 31.1 | 52 | 6 |
| 10 GET readers, a restricted folder | member | 266 | 29.9 | 52 | 6 |
| 10 GET grants, a restricted folder | admin | 709 | 124 | 14 | 4 |
| 10 GET grants, a restricted folder | member | 749 | 119 | 14 | 4 |
| 11 GET access/history, a restricted folder | admin | 291 | 70 | 16 | 7 |
| 11 GET access/history, a restricted folder | member | 307 | 68 | 16 | 7 |
| 12 GET audit, no filter | admin | 8.9 | 9.3 | 50 | 3 |
| 12 GET audit, actor and a 7-day window | admin | 10.0 | 11 | 50 | 4 |
| 13 GET loop/overview | admin | 2521 | 165 | 1 | 5 |
| 13 GET loop/overview | member | 2332 | 163 | 1 | 5 |
| 13 GET loop/activity, days=30 | admin | 3271 | 246 | 30 | 4 |
| 13 GET loop/activity, days=30 | member | 3511 | 209 | 30 | 4 |
| 13 GET loop/usage, days=30 | admin | 15.3 | 11.8 | 90 | 3 |
| 13 GET loop/locks | admin | 238 | 113 | 30 | 3 |
| 14 GET members, activity=true | admin | 136 | 151 | 60 | 4 |
| 14 GET members, activity=true | member | 8.3 | 9.4 | 60 | 3 |
| 14 GET groups | admin | 5.0 | 4.3 | 8 | 3 |
| 14 GET groups | member | 5.1 | 4.2 | 8 | 3 |
| 14 GET agents | admin | 7.3 | 7.1 | 26 | 3 |
| 14 GET agents | member | 7.2 | 6 | 26 | 3 |
| 14 GET keys | admin | 7.1 | 7.4 | 25 | 3 |
| 14 GET keys | member | 4.2 | 5.7 | 1 | 3 |
| 15 GET skills | admin | 1018 | 233 | 40 | 45 |
| 15 GET skills | member | 975 | 233 | 40 | 45 |
| 15 GET skills | agent | 6.9 | 6.4 | 0 | 4 |
| 15 GET skills/{name} | admin | 1052 | 170 | 5 | 12 |
| 15 GET skills/{name} | member | 1098 | 165 | 5 | 12 |
| 15 GET skills/{name} | agent | 230 | 107 | 0 | 3 |
| 15 GET skills/{name}/releases | admin | 1056 | 141 | 3 | 7 |
| 15 GET skills/{name}/releases | member | 1115 | 141 | 3 | 7 |
| 15 GET skills/{name}/releases | agent | 231 | 105 | 0 | 3 |
| 16 GET sources, first page | admin | 426 | 119 | 100 | 4 |
| 16 GET sources, first page | member | 426 | 137 | 100 | 4 |
| 16 GET sources, first page | agent | 396 | 120 | 5 | 4 |

Refused by role or by the key's prefix, which is the answer those callers get:

- 10 GET grants, a restricted folder: agent (forbidden)
- 10 GET readers, a restricted folder: agent (forbidden)
- 11 GET access/history, a restricted folder: agent (forbidden)
- 12 GET audit, actor and a 7-day window: agent (forbidden), member (forbidden)
- 12 GET audit, no filter: agent (forbidden), member (forbidden)
- 13 GET loop/activity, days=30: agent (insufficient_scope)
- 13 GET loop/locks: agent (forbidden), member (forbidden)
- 13 GET loop/overview: agent (insufficient_scope)
- 13 GET loop/usage, days=30: agent (forbidden), member (forbidden)
- 14 GET agents: agent (forbidden)
- 14 GET groups: agent (forbidden)
- 14 GET keys: agent (forbidden)
- 14 GET members, activity=true: agent (forbidden)

Measured once:

| What | Caller | Before ms | After ms |
|---|---|---|---|
| Read 2, a folder with 200 children, before any analyze (statistics from before the load) | member | 865 | 205 |
| Read 2, the top level, before any analyze (statistics from before the load) | member | 440 | 132 |
| Read 2, a folder with 200 children, on a database never analyzed | member | over 17 minutes (stopped: 4.3 minutes for each statement that read nodes) | 137 |
| `PUT files`, one file | admin | 2,126 | 894 |
| `POST nodes/move`, a folder of 1,000 nodes | admin | 2,516 | 670 |

Still over 300 ms: read 5 when every page is fetched. It is three or four requests of 500 folders, each about 190 ms. Each request computes the caller's readable set once; nothing carries it from one request to the next.

## Hybrid search at 200,000 memories (the search bar)

`--search-scale` grows the first workspace to 200,000 accepted memories in its shared folders (the new ones older than the rest), each with one chunk, and gives every chunk of the workspace, 227,036, one 1,024-number vector of the model `perf-model`, then builds the HNSW index once. The vectors cluster around 500 random centers; every search's query vector is center 0, so the vector half has 418 near chunks to find among them, and the full-text half matches the two words of read 7 (about 5,400 chunks). Each chunk a search can return has its own ciphertext. The load took 206 s: 42 s for the usual load, 38 s for the memories and their chunks, 70 s for the vectors and 56 s for the index (two parallel workers, `maintenance_work_mem` 768MB, which fits the test Postgres container's 1GB `/dev/shm`).

Two reads, for the three callers, 100 timed runs each after one warm-up: S1, `POST search` with the two words and the near vector; S2, the same with "who knows" in front (task 30 parses the "who" and task 47 finds the experts; both were merged). Each time is `search()` with its whole transaction. Not in it: the query's own embedding, which the worker's model computes in about 170 ms a text and the API now keeps for repeated queries (up to 1,000 for 5 minutes), and the reranker (`RERANK=local`, task 53, measured in its PR).

The readable set: on a quiet server the statements of a search share one snapshot, and 102-readable-once.sql already reuses the set until the search records its `shown` events, whose insert gives the transaction an id and computes the set once more. On a busy one another transaction ends between two statements and the set is computed again, about 55 ms each time at 20,000 nodes here. `255-stier-latency.sql` keeps it for the whole search, its own writes included: `--busy` shows the difference.

24 November 2026: before is the harness alone, after has the readable set once per request. Numbers move by 10 to 20% between runs.

### With JIT on (the API's role before DEV-16067)

| Read | Caller | Before p50 | Before p95 | After p50 | After p95 | Busy before p50 | Busy before p95 | Busy after p50 | Busy after p95 | The search bar, after |
|---|---|---|---|---|---|---|---|---|---|---|
| S1 POST search, hybrid, two words and a near vector | admin | 1679 | 1969 | 1813 | 2024 | 2203 | 2348 | 1527 | 1752 | over |
| S1 POST search, hybrid, two words and a near vector | member | 1565 | 1950 | 1594 | 2004 | 1916 | 2244 | 1519 | 1706 | over |
| S1 POST search, hybrid, two words and a near vector | agent | 1897 | 2349 | about 477 (see below) | 1900 | 2410 | 2853 | 1562 | 1777 | over |
| S2 POST search, hybrid, a who question | admin | 3287 | 3539 | 3027 | 3511 | 4258 | 4461 | 3053 | 3393 | over |
| S2 POST search, hybrid, a who question | member | 3184 | 3442 | 3202 | 3709 | 4123 | 4545 | 2831 | 3283 | over |
| S2 POST search, hybrid, a who question | agent | 3219 | 3439 | 3001 | 3402 | 4345 | 4797 | 3019 | 3311 | over |

The search bar after both changes: 6 of 6 rows over (quiet), 6 of 6 (busy), by about ten times. The agent's S1 row is stale: for an agent key the statement of `loadFactors` is priced under JIT's optimize threshold, so S1 as the agent runs at about 477 ms p50, not 1669; its other after columns were not measured again. The time goes to JIT: the statement of `loadFactors` (`packages/domain/src/salience/factors.ts`, which `rankResults` calls) reads `improvements`, whose policy the planner prices in the millions, so Postgres compiles it on every search: `JIT: ... Total 1353.479 ms` of `Execution Time: 1432.056 ms` (`--explain`, S1 as admin). A "who" search calls `rankResults` a second time and compiles it again, which is most of what S2 costs over S1: 1.2 to 2.2 s. Turning JIT off for the API's role (DEV-16067) removes it; the table below measures that. Rechecked with `250-improvement-probe.sql`, which rewrites the improvements policy: the statement is still priced at 847,000 and still compiles (`Total 1190` to `1225 ms`), and S1 quiet p50 is 1446 to 1618 ms.

### With JIT off for the database (what the API's role setting does, DEV-16067)

The same database with `alter database ... set jit = off`, before (`102-readable-once.sql`'s function put back) and after (`255-stier-latency.sql`'s):

| Read | Caller | Before p50 | Before p95 | After p50 | After p95 | Busy before p50 | Busy before p95 | Busy after p50 | Busy after p95 | The search bar, after |
|---|---|---|---|---|---|---|---|---|---|---|
| S1 POST search, hybrid, two words and a near vector | admin | 334 | 380 | 293 | 342 | 719 | 882 | 274 | 364 | over (p50 and p95) |
| S1 POST search, hybrid, two words and a near vector | member | 309 | 376 | 237 | 254 | 752 | 816 | 293 | 341 | over (p50; busy p95) |
| S1 POST search, hybrid, two words and a near vector | agent | 375 | 455 | 290 | 362 | 873 | 991 | 376 | 507 | over (p50 and p95) |
| S2 POST search, hybrid, a who question | admin | 522 | 593 | 497 | 568 | 1301 | 1432 | 560 | 632 | over (p50 and p95) |
| S2 POST search, hybrid, a who question | member | 501 | 589 | 415 | 510 | 1285 | 1515 | 536 | 645 | over (p50 and p95) |
| S2 POST search, hybrid, a who question | agent | 500 | 689 | 398 | 436 | 1057 | 1130 | 518 | 596 | over (p50 and p95) |

With JIT off, the readable set once per request takes a busy search from 720 to 870 ms down to 270 to 380 ms (S1), and a quiet one from 310 to 375 ms to 240 to 295 ms: the set computed once instead of at every statement, and no second computation at the `shown` insert. The search bar is still missed: 6 of 6 rows over p50 150 ms, S1 by 90 to 225 ms. Where an S1 search's 240 to 300 ms go, from `--explain` with JIT off (each statement minus the set it computed for itself):

- The readable set, once: about 55 ms.
- Full text, about 130 ms for the admin and the member: `chunks_matching` finds about 5,400 chunks with either word, and each is joined to its node, file version and memory under row-level security before `ts_rank` keeps 50. Ranking inside `chunks_matching` and joining only the best few would cut most of it; since row-level security can drop rows after the ranking, it would have to keep walking until 50 pass, as the vector half does.
- The vector half, about 20 ms for the admin and the member, 185 ms for the agent: the agent reads few of the 418 near chunks, so the iterative scan walks toward its 20,000-tuple cap.
- Everything else (chunk facts, ranking, the `shown` insert, the audit event): about 50 ms.

So S1 can reach D31 with JIT off and a full-text half that stops joining every matching chunk; the agent's row also needs a vector half that gives up sooner. S2 adds the experts' second search (another full-text half, ranking and `rankExperts`): 110 to 290 ms over S1 with JIT off, 1.2 to 2.2 s with it on. No rollup for "who knows" is needed for that: the cost is the second full-text half, not the counting.

## Searches beside agents' messages (DEV-33894)

A search and a message share the API's one JavaScript thread, its ten connections and Postgres. The goal: beside 50 messages a second with 2,000 open lines, 95 of 100 searches take at most 1.1 times as long as alone, and a message keeps the thread busy for 8 ms at most. `node scripts/messages/load.ts --only 60 --profile` measures both (README, "Under load").

On 26 December 2026, the base and the changed code in turns within 17 minutes. Times are the median and the 95th of 100, in ms:

| Run | A search alone | Beside messages | Alone again | Beside / alone, 95th | A message, sent to there | Thread for a message | Load for each CPU |
|---|---|---|---|---|---|---|---|
| Before, 1 | 91 / 114 | 124 / 267 | 86 / 107 | 2.36 | 37 / 128 | 11.0 | 1.88 |
| After, 1 | 63 / 82 | 61 / 107 | 55 / 70 | 1.31 | 27 / 60 | 7.9 | 1.73 |
| Before, 2 | 88 / 114 | 137 / 412 | 82 / 119 | 3.54 | 40 / 222 | 10.1 | 1.84 |
| After, 2 | 69 / 83 | 69 / 322 | 57 / 71 | 3.93 | 32 / 267 | 9.2 | 2.04 |
| Before, 3 | 96 / 121 | 144 / 434 | 72 / 91 | 3.77 | 41 / 204 | 11.9 | 2.00 |
| After, 3 | 70 / 89 | 66 / 117 | 56 / 68 | 1.38 | 31 / 69 | 8.2 | 1.74 |

A message costs 16.0 statements and 5.1 to 5.3 commits, before and after. The thread's own work for it, counted in instructions and so whatever the machine does, went from 11.5 to 7.3 million (-36%). Three runs earlier that night, while the machine was calmer, gave 1.06, 1.26 and 1.14 at the 95th and 7.9 to 8.3 ms.

**So the middle search beside 50 messages a second takes 1.0 to 1.3 times its time alone, and the 95th comes near 1.1 only while the machine is calm.** In the three runs above it took 61 to 69 ms beside messages and 63 to 70 alone. One more run of the changed code, while the machine was busier, gave 77 ms beside messages and 60 to 64 alone, 1.2 to 1.28 times, and 1.48 at the 95th. The slowest searches fall into moments in which the whole machine stands still: in the second run after the change the API's thread stopped for 501 ms inside one string function, and a second process that only looks at Postgres was not run in the same half second. The same pauses made 22 of 6,000 messages later than a second in the first two runs after the change, and 24 of 3,000 in one run of the old code that night. Put in the order of how long that second process was held up, the six runs after the change read 1.14, 1.06, 1.26, 1.31, 1.38 and 3.93. Whether 1.1 holds is for `load.ts --full` on 8 CPUs that nobody else uses.

**Where a search's extra time went.** Before the change a search took 101 ms alone and 241 beside the messages, on average. Of the 140 ms more:

| What it waited for | ms |
|---|---|
| The busy thread, once after each of its about 36 answers from Postgres | 94 |
| The thread and the gate, before its first statement | 33 |
| The audit log's lock, which a send holds until its commit | 11 |
| A free connection | 1 |

Postgres itself had processors to spare (1.6 of them busy), and the API was never held back by its CPU limit. So the cure was fewer trips and a thread that is less busy, not a faster query.

**What was changed, each measured against the version before it in three turns:**

| Change | What it gave |
|---|---|
| A search waits for Postgres 7 times, not about 36: its statements go out together, `BEGIN` with the first and `COMMIT` with the last (`atOnce`, `packages/db/src/client.ts`) | A search alone 102 to 69 ms at the median, beside messages 140 - 245 to 77 - 91 |
| A send and a session's state go out with their commit; the audit event and the key's row are written as SQL, not built by Drizzle | 11.1 to 9.7 ms of the thread for each message (-12%) |
| The statement builder, small request bodies and the MCP server of one call: only what the call needs | 9.6 to 8.4 ms (-13%), 9.7 to 7.2 million instructions (-26%) |

**What is left of a message.** Of 8.4 ms a third is Node's own native code (writing to sockets, collecting garbage), 18% the Postgres driver, 16% Node's JavaScript, 16% our code, and 4% or less each Drizzle, Hono, zod and the MCP SDK. Known and not done, each below 5%: the sign-in of a confirmation in the same statement as the confirmation, a search's key read together with the statement before it, and an open line without a `TransformStream`.

## What the time goes to

- **The readable set.** Row-level security asks `readable_node_ids()` for every node the caller may read. It costs 100 to 130 ms at 20,000 nodes on this machine and grows with the number of nodes (since DEV-35179 it goes through the nodes once and sorts no path: 27 ms where it took 127, for an agent at 19,000 nodes eight folders deep). The policies a search passes look a row's node up in the sorted set, where they hashed all of it for each table (`102-readable-once.sql`, 3.). It is computed once for a caller (before: once for each table in each statement, at 230 to 325 ms) and kept until a transaction that changed nodes, grants, group members or workspace members commits, for the next statements of the request, a recall's too, and, in the table `readable_kept`, for every other connection: each such transaction leaves a row in `access_changes`, and the rows a statement sees are part of the name of its set, with the caller, the text of the functions that compute it and the files of the four tables (`440-readable-until-access-changes.sql`, DEV-35560). A new version of a file is no such change (DEV-35560, `437-readable-version-bump.sql`). Nor is a new file or folder that is neither restricted nor deleted (DEV-35179, `442-readable-new-nodes.sql`; a busy server gets one every 5 to 30 seconds): its id goes into `access_new_nodes`, and the next statement of each caller asks the rule about that one node, until 128 such notes (512 on a server with 20,000 nodes) or a statement with more than 64 nodes end every set and start the list anew. A caller who has not seen 100 of them (250 there, but for an admin) has the set worked out again: with 39,000 nodes looking takes 2 ms with nothing unseen, 0.05 to 0.1 ms for each unseen node of the caller's own workspace, 0.01 ms for one of another, and 10 ms once when the caller may read more than 24 of them, and working it out takes 51 ms for a viewer, 28 for an agent with a grant on 10,000 files and 30 for an admin. What that time tells a caller, a known limit (DEV-35179): it grows with the unseen new nodes of their own workspace, up to 250 (100 for an admin and on a smaller server), also with those they may not read, so a member can tell roughly how many came, but not which, where or whose. Those of other workspaces hardly show in it. A change to access counts for the next statement, as it did. Until then the set was kept for one snapshot, which any commit on the server ends: a read of two such statements paid twice on a busy server, a memory read by id about five times. Three things an operator should know. A write to those four tables that fires no trigger (`session_replication_role = replica`, a trigger switched off by hand) ends no kept set: run `insert into access_changes default values;` as the owner after it. No time ends a set, so waiting does not help. While a transaction holds one snapshot for long (the nightly dump), vacuum cannot take the sets that new ones replaced, so past 128,000 dead pieces (about 256 MB) no set is stored until it can: each request then computes once. And each connection writes one line to Postgres's log the first time it asks for a set, which says how sets are kept there: `readable sets: kept until access changes, for all connections (app.readable_keep is not set)`. Search keeps one set for its whole request (`255-stier-latency.sql`, from its full-text statement on); a recall checks at every statement, so one that a change overtakes shows nothing of what its caller lost. A transaction that writes nodes, grants, group members or workspace members itself computes the set again for every statement from then on (`342-readable-after-write.sql`, DEV-17160).
- **The kept sets, by hand.** Never lock, truncate or `vacuum full` `readable_kept`: under a share lock (a plain `create index`) every caller without a kept set waits in its store until the lock goes or the API role's 60 s statement timeout ends, and under an access exclusive lock (`truncate`, `vacuum full`, most `alter table`) every request that asks for its set waits. To end every set, run `insert into access_changes default values;` as the owner: later stores delete the old rows. Never delete from or truncate `access_changes` or `access_new_nodes` by hand: with a row of `access_changes` gone, a statement can see the rows it saw before a change and take the set that was kept then, and with a note of `access_new_nodes` gone, a kept set never learns of that new file or folder, so its callers, its maker among them, do not see it until the next change to access. A known limit (DEV-35560): a statement already running when a `truncate` of `nodes`, `grants`, `group_members` or `workspace_members` commits goes on with its kept set, which is what its snapshot saw, where a fresh computation reads the emptied table, as `truncate` is not MVCC-safe. Nothing in the product truncates them, and the next statement is right. Closing it would take an access share lock on the four tables in every request that takes a kept set. Measured at 65,000 nodes, that costs nothing while nothing else locks those tables (6.11 against 6.15 ms at the median), but behind an exclusive lock waiting on `grants`, as a deploy's trigger change can wait behind the nightly dump, such a request waited 1.8 s where it took 11 to 18 ms. So an operator empties those tables with `delete`, never `truncate`: then a running statement reads what its snapshot saw, kept set or not.
- **One node by its path** (`node_at`) and **the facts of listed nodes** (`node_details`) do not compute the set: they ask the access rule for the rows at hand.
- **A database without statistics** no longer matters to the set: the old function took minutes per statement before the first `analyze` (a new install, a restore, a test database).
- **Words search** reads the GIN index on `chunks.search` through `chunks_matching`. Under row-level security Postgres would not use it. The function also ranks the matches and gives search only its best 500 (DEV-16063): search's query ORs its stems, so a few common words match most of a workspace, and joining every match back as the caller took 11 s on a million chunks. It applies the caller's policies and search's whole filter before it cuts (memory status, expiry, the parsed time range and memory kinds, the file's current version), so its 500 are the best 500 search keeps and the words hits are the ones search gave before. Ranking reads every chunk it matches, so in a large table `chunks_telling` (`packages/db/sql/400-search-telling-words.sql`, DEV-32859) lets it match fewer: the chunks that hold one of the query's rare stems, or its rarest common stems together, about 40,000 of each at most by `ANALYZE`'s statistics. All the stems still rank them. When fewer than 50 come back, it lets twice as many in, then eight times as many (DEV-33138), and at last ranks every match as before, and so it does for a query of one common word.
- **A loop proposal's evidence.** The improvements policy looks up each memory an unshared loop proposal cites by its id, through the index on memories (workspace_id, id) (`packages/db/sql/250-improvement-probe.sql`). Before, the ref's cast to a uuid sat inside the lookup, which row-level security keeps out of an index on Postgres 17.12, so each citation read every memory of the workspace. In a large workspace a list of improvements then took minutes and more (DEV-15109). The API's role now ends any statement after a minute (`packages/db/src/migrate.ts`).
- **JIT.** Postgres compiled every statement that lists or counts improvements, for 1 to 2 seconds each, because their policy is priced in the millions. `listImprovements`, `getLoopOverview` and `getLoopActivity` turn it off for their transaction (`packages/domain/src/no-jit.ts`). `loadFactors` (search's ranking and every memory read) does not, and at 200,000 memories it compiled for 1.3 to 1.5 s a call ("Hybrid search at 200,000 memories") until the API's role ran without JIT (#575).

## Statements that go out together

On hot paths, statements that need nothing of each other go out at once, scoped, run and committed in one round trip: `asPrincipal` for one, `askAsPrincipal` for several, and `askWithKey` or `askWithCredentials` for reads that start with a sign-in (the key signs in with the first statement of the same transaction, and for a key that is refused that statement fails in Postgres with `OB401`, so nothing that was sent behind it runs). `withPrincipalReading` is `withPrincipal` whose first reads go out along with the scope, and whose last statements, given to `last`, go out along with the COMMIT: what it locks (the workspace's audit log above all) is then free as soon as Postgres is done, and not when this process, which has one thread, comes to it. A search, a send and a session's state use it. Statements of one transaction that go out side by side are awaited with `together`, not `Promise.all`: when one fails, Postgres answers those behind it 25P02, and `together` throws the error of the one that failed, the code that is logged. Every sign-in reads the key, its person's role, its pause and the messages switch again: no answer of it outlives its request, so what changed holds from the next one on. postgres.js asks Postgres for the type of what it is given bare, a trip of its own. Drizzle's client and what goes out at once type every string themselves (`oneTrip`, `packages/db/src/client.ts`); bytes go through `literal`, and a boolean is written into the statement as the word.

## Proposed, not done

No index is proposed: at this size no read misses the goal for want of one.

1. **Turn JIT off for the API's role.** Done in #575 (DEV-16067): `packages/db/src/migrate.ts` sets `jit = off` on `onebrain_app`, so a server gets it with its next update. It covers any statement of the API that crosses the threshold, `loadFactors` among them: 1.3 to 1.5 s off every hybrid search at 200,000 memories, twice that off a "who" search. The domain's own `withoutJit` calls stay: the worker's and the loop's roles still run with JIT. Undo: `alter role onebrain_app reset jit;`.

2. **Compute the readable set once for each request, not once for each statement.** Done for search (task 55, D31): a transaction that sets `app.readable_per_request` keeps one set until it ends, and `fullText` sets it, so a grant taken back during a search counts from the next request. The other reads, a recall among them since DEV-35179, keep the set until a transaction that changed access commits, for every connection (DEV-35560, `440-readable-until-access-changes.sql`), which leaves the moment a change counts where it was: the request's next statement. Undo, as a superuser: `alter role onebrain_app set app.readable_keep = 'snapshot';` (as before DEV-35560: computed again after every commit) or `= 'transaction'` (kept for one transaction, nothing stored), and `alter role onebrain_app reset app.readable_keep;` to go back. A connection that is open keeps the way it has: restart the API, or wait up to an hour until it has opened its connections again. Postgres's log then has, once for each connection, `readable sets: worked out again after every commit, as before DEV-35560 (app.readable_keep = snapshot)` or `readable sets: kept until access changes, for one transaction (app.readable_keep = transaction)`.

3. **Analyze after a restore.** A restore loads a dump and starts. Until autovacuum's first pass the tables have no statistics. Reads now survive that (the slowest took 1.3 s), but a bulk insert of 20,000 nodes took 67 s there against 2.4 s. One line after the load: `analyze;`

4. **More than one API process.** Not needed for searches beside messages: with a second process that answered all the searches and nothing else, 95 of 100 took 1.10 to 1.34 times as long as alone, against 1.06 to 1.26 with one process, in three turns each. What is left there is Postgres and the machine, not the thread. It becomes worth it when the thread itself is full: at 8 ms a message that is about 120 messages a second with nothing else to do. What stands in its way, because each process would keep its own:
   - who has an open line (`open`): a second line of a session closes the first only in the same process, and each process needs its own `LISTEN` connection;
   - the rate limits of a key and of an address, so a caller would get as many times the limit as there are processes;
   - the gate of 16 requests and the budget for request bodies, the limits for exports, uploads and long jobs, and the sign-in states that are used up;
   - ten connections and the pool for long work, for each process, against Postgres's `max_connections`.

   A server runs one API on one port, and what stands in front of it sends everything there, so something in front would have to share out the requests too.

The bulk writers (the CLI import, capture) all write through the HTTP API as `onebrain_app`. None can run `analyze`, and none needs to now. Granting the role `MAINTAIN` on `nodes` would let it, but it also allows `REINDEX`, `CLUSTER` and `LOCK TABLE`, which is more than an API role should hold.

## What grows

The readable set is one pass over the workspace's nodes, so its cost is linear in them: about 25 ms at 20,000 here since DEV-35179 (100 before), so some 125 ms at 100,000. Past that, the next step is to stop building the whole set for reads that touch a few rows, the way `node_at` does for one.

Hybrid search grows with the vectors the iterative scan walks before 50 rows pass row-level security: an agent whose key covers few of them walks up to 20,000 tuples (S1 as agent).
