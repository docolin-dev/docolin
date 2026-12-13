# Analytics release and checks

Analytics collection and the scheduled rollup default to off. The foundation, events, public stats and restricted breakdowns ship together. Merge the feature branch once. Keep the code release separate from data collection.

For a local review, use a separate development branch with analytics data and the migrations below. Put its `ANALYTICS_DB_TARGET_ID` and `ANALYTICS_ALLOWED_DEV_TARGETS` in the ignored file `.env.stats.local`. With the Neon CLI authenticated, run `bun run dev:stats`. It verifies the branch and starts the normal app at <http://localhost:5173/>. It never seeds or resets data. Open a doco and select **Public stats** to try the desktop drawer. On phones, tap **Pango Score** in the bottom bar, then **Public stats** in the panel to open the full stats page. The full dashboard is at <http://localhost:5173/stats>.

ESLint checks the stats views and doco charts with @shadcn/lint for raw palette colors and unknown Tailwind classes.

## Local checks

On a fresh checkout, run `bun install` and then `bun run build` once before running the checks. The build generates the Paraglide runtime in `src/paraglide` that the URL purge smoke test imports.

Run `bun test` for the credential-free suite and `bun run check` for repository checks.

Run `node scripts/analytics-workerd-smoke.mjs` for a local SQLite Durable Object exercise. This uses disposable Miniflare storage, a controlled clock and a low pruning threshold. It also checks both Worker health handlers, scheduled dispatch and URL purges. Local stubs simulate Neon and Cloudflare responses, including redirects that both clients must reject. It does not verify a deployed binding.

## Development database

Use only a disposable development branch with its own compute. Record the exact Neon project ID, branch ID, database and direct endpoint hostname. Never commit connection strings or tokens.

1. Authenticate the Neon CLI and confirm the project, branch, database and endpoint. Supply `DATABASE_URL` for that branch via the shell. Set `ANALYTICS_DB_TARGET_ID` to `projectId/branchId/databaseName/directEndpointHost`. The owner must include this exact tuple in `ANALYTICS_ALLOWED_DEV_TARGETS`. The verifier rejects default and protected branches, production names, mismatched endpoints and database overrides.
2. Use PostgreSQL 18. For a new, empty database, run `bun scripts/db-bootstrap.ts`. It verifies development ownership and the exact database before installing HLL and the search function, running migrations and registering the target marker. The initial migration also installs vector and ltree. If the first migration rolls back, rerun the bootstrap command. It accepts an otherwise empty database containing only Drizzle’s empty default migration journal and its owned sequence. A database with application tables and no `public.meta` is refused. Use a new empty database or a migrated development template in that case.
3. For a template already migrated through 0032 with an unmarked `public.meta`, first run `bun scripts/verify-analytics-target.ts --mode=dev --action=bootstrap-dev-target`. A conflicting inherited marker stops setup. On a marked development database run `bun scripts/db-bootstrap.ts` to refresh prerequisites including HLL before migration. Run `bun run db:migrate` to apply remaining migrations.
4. Run `bun run test:db`. The dedicated preload verifies the control plane and marker before opening a test connection. Migration 0033 uses the extension's `hll(11,5,0,1)` modifier. Check future generated SQL because quoting the entire type with its modifiers creates an invalid PostgreSQL type name.

## Scale checks

Run `bun scripts/analytics-benchmark.ts --pr1-caps` against the verified direct development endpoint. Each of three days has 200,000 headline counters, 100,000 version counters and 100,000 sketches. The second and third days update the same subjects. The benchmark checks lifetime counts, annual reads and sparse and dense sketches. Omit the flag for the original two-day stress run with 300,000 counters and 300,000 sketches per day.

Use `bun scripts/analytics-benchmark.ts --integrated` for the combined workload, adding 100,000 contributor sketches and 40,000 breakdown rows to the headline fixture. The script rolls back day two after the terminal write and retries the same stage. Require repeated runs on representative compute before enabling. Transaction timeout 25P04 closes a session. Statement cancellation 57014 reports the failing phase and retries a rolled-back stage. Neither proves permanent capacity.

Use `bun scripts/analytics-benchmark.ts --full` to exercise a catalogue of 300,000 docos with three versions each. The fixture indexes versions by both version ID and doco ID. Use `--history` for the same workload with two million additional inactive lifetime totals. The fixture loads those totals immediately before the run, so the index may still be cached. Check cold starts separately on a development database with existing history. Day one inserts new keys into that index. The next two days update the same keys. Each day includes 300,000 counters, 100,000 public reader sketches, 200,000 contributor sketches and 50,000 breakdown rows. The fixture uses scroll buckets to reach the combined fold limit. This synthetic workload exceeds both the individual doco breakdown cap and the daily write budget.

Both runs check 100,000 version chart rows at the 25-read threshold, lifetime totals, annual estimates and 1,000 changed public breakdowns per day. The remaining 48,000 subjects retain pending cohorts. Both foreign keys on dominance bounds reference the fixture's own parent tables. Automatic analysis is disabled only for the two disposable stage tables in this run. Day one has no stage statistics, day two has fresh statistics and day three retains day two's statistics.

Compare runs with the same workload, compute and instrumentation. Use query plans to inspect scans, disk spills and write volume separately from uninstrumented timings. The lifetime upsert probes the primary key for each active counter. Scattered keys can still touch most index pages and generate more write-ahead log traffic than a merge. Check first inserts separately from updates. A recovered timeout still fails the run. Repeat both workloads on representative development compute and check concurrent reads, denser sketches and older years before activation.

Migration 0037 reserves half of each new heap page on the lifetime totals, annual readers, dominance bounds and breakdown snapshots tables. This uses more storage to let PostgreSQL update rows on the same page without rewriting indexes. Existing pages are left in place. The benchmark verifies the migration and copies these settings into the fixture.

All modes use isolated logged tables and remove their own fixture schema. A dropped connection during cleanup may leave the named schema on the disposable branch. Limits remain five seconds from requesting the frontier lock through commit, ten seconds per statement and twenty seconds per transaction. The fixture starts from a completed stage on a connected client. It excludes connection setup, ingestion and paging. The integrated fixture measures accumulation of new cohorts. The full fixture also exercises publication.

Run `node scripts/analytics-ack-benchmark.mjs` to time acknowledgements with disposable local SQLite storage at the PR 1 caps. The probe excludes seeding and measures the first acknowledgement and its replay. It does not measure deployed network latency.

## How a day becomes visible

A completed stage has immutable counts, cursors and bitmaps. Migration 0035 permits daily version counts of at least 25 for the four activity metrics. Migration 0034 adds a nullable coverage summary to the progress row. Under the frontier lock, retention records the generation-specific decision once before expiring raw canary samples. A concurrent promotion must retry if this changes the progress row. A delayed settlement still updates lifetime and yearly aggregates for a healthy day and removes expired daily rows before publication.

The rollup verifies the target on the transaction connection before preparing the aggregates. It records eligible subjects in one temporary table, including only versions referenced by the seal. A single SQL statement uses the same sorted set of eligible counters to insert daily counts and update lifetime totals. Both writes share the 10-second statement timeout and roll back together if it expires. Raw breakdown buckets stay in query parameters. The rollup prepares these aggregates before taking the shared frontier lock.

Before publication, the same transaction takes the frontier lock and rechecks the database marker, hold, pause, epoch, object pin, generation, earliest unfinished day, breakdown settings and sealed stage. It locks the progress row and compares the PostgreSQL row version, seal, counts, sketch key, degradation flags and loss decision. A changed input that invalidates the work aborts the transaction. The terminal day, aggregates and staging cleanup commit together. The Durable Object receives an acknowledgement only after that commit.

Migration 0036 records a confirmed accumulator wipe on the matching completed stage. This blocks exports and invalidates earlier preparations. The next promotion skips the missing breakdowns and atomically pauses recovery-sensitive work and retires the acknowledgement. If publication wins first, the observer pauses and retires the matching acknowledgement without changing totals. A `browser_token_secret_unconfigured` alarm means browser collection needs immediate attention, even if MCP still works.

All staging writers must change the matching progress row in the same transaction as the page. Recovery must clear progress and staged data together. These rules let a concurrent reset invalidate a prepared promotion even when a new stage uses the same seal.

## Schema rollout safeguards

Use `bun run db:migrate` for development schema changes. The installed Drizzle Kit reads HLL columns as bare user-defined types and generates invalid type alterations even on a migrated branch. It can exit successfully after a failed alteration. The verifier refuses `db:push` before connecting or starting Kit and checks the 15 tables, four HLL modifiers, version constraint, retained coverage and wipe flag after migration.

Before migration 0033, a human operator must ensure the `hll` extension is installed in the verified database and visible on the migration search path. The migration verifier checks for the type and constructor before starting Drizzle Kit.

Production operations are reserved for a human operator. Agents must never run them. The operator must independently verify the exact target and provide the matching confirmation as the final argument. The argument order for the verifier is shown below, with `<id>` standing for the verified tuple.

```text
--mode=production --expect-target=<id> --action=migrate --confirm-production=<id>
--mode=production --expect-target=<id> --action=bootstrap-production-target --confirm-production=<id>
```

An activated deployment also requires the object, generation and start day to match the stored activation. A matching object name alone cannot establish continuity after storage loss.

## Single release to main

1. A human operator prepares a verified database and applies the reviewed migrations before the app uses the new reads. Deploy the separate cron Worker with its SQLite migration, version metadata and dedicated accumulator binding first. Keep ANALYTICS\_CRON\_ENABLED, ANALYTICS\_INGEST\_ENABLED and both copies of ANALYTICS\_EXPORT\_ENABLED false. Leave ANALYTICS\_DO\_RECOVERY\_FENCE unset during normal operation.
2. Match the canonical origin, object namespace and instance on both Workers. Set CANONICAL\_ANALYTICS\_ORIGIN and DOCOLIN\_BASE\_URL to <https://docolin.com> and ANALYTICS\_DO\_INSTANCE to prod-v1 only on production. Pair the exact ANALYTICS\_DB\_TARGET\_ID with the database marker. Keep previews unpaired. Turn off Pseudo IPv4 overwrite or set ANALYTICS\_PSEUDO\_IPV4\_OVERWRITE on the app. Use separate secrets for CRON\_SECRET, ANALYTICS\_CANARY\_SECRET (both Workers) and ANALYTICS\_TOKEN\_SECRET (app only). Retain the previous token key as ANALYTICS\_TOKEN\_SECRET\_PREVIOUS for at least one year after rotation.
3. Merge once after review. Record both deployed version IDs. Confirm the renderer bump and that the privacy policy and analytics explanation have synced. Run the post-deploy command below with the target and both expected version IDs. Check both authenticated health endpoints, namespace and object. Confirm a same-origin text/plain sentinel POST to /api/e with the dedicated canary bearer returns 503, X-Docolin-Canary 1 and code disabled.
4. Require repeated integration, staging and scale checks on representative non-production compute. Resolve timeouts before activation. Turn on the cron chain and verify the version and disabled canary outcome again. The operator posts an activate action to /api/cron/analytics-activate using the cron bearer. Activation schedules tomorrow UTC and pairs breakdown publication with collection. Verify the new pin, start day and generation before turning ingestion on. Check the new release IDs, expect-activated true and expect-cron-enabled true. Expect pre\_activation until the start day and recorded or already\_recorded thereafter. Monitor coverage, oldest unsettled day, failures, cap warnings and acknowledgement backlog.
5. To stop collection, turn ingestion off. A restore or wipe requires the documented operator recovery protocol. Record the original object ID before restoring. Fence the cron Worker with the incident operation ID, begin recovery, reassert the hold as needed, complete recovery using the same ID and verify the saved start, generation, epoch, object and both breakdown keys. Only then clear the fence and resume. Never lower a previously saved start day. Never resolve a generation mismatch by editing the marker.
6. After one to two weeks of comparison set PLAUSIBLE\_RETIRED on the app to true, invalidate cached HTML and check the script is absent. Keep public exports disabled until at least two to four clean weeks have elapsed.

The human operator runs the first command after preparing cron and marking the target, before deploying the app. Run the second after each deployment with the current serving IDs. Set `--expect-cron-enabled=true` when cron is enabled and `--expect-activated=true` after activation. The helper module `analytics-deployment.ts` alone cannot verify a deployment.

```text
bun scripts/verify-analytics-target.ts --phase=preflight
bun scripts/verify-analytics-target.ts --phase=post-deploy --expect-target=<id> --expect-docolin-version=<app-id> --expect-cron-version=<cron-id> --expect-activated=false --expect-cron-enabled=false
```

## Cache withdrawal and optional exports

Existing project deletion is a soft deletion. The native revival path captures localized URLs before detaching a git source, then purges after commit. For any hard removal use captureStatsUrls inside the transaction before deleting a doco or its parent. Retain its result until commit and then check purgeCacheUrls. Reissue failed purges. Browser responses revalidate. In-flight edge fills can remain for 900 seconds from their last fill.

The optional daily CC0 feed requires ANALYTICS\_EXPORT\_ENABLED on both Workers, a paired target, a pinned object and the configured media bucket at <https://media.docolin.com>. After enabling, the 06 UTC ticks attempt the day two days earlier. A repeated first publication is a no-op. The human operator can submit an explicit UTC day to /api/cron/export-analytics with the cron bearer for a missed day within the 90-day public window. The response names analytics/v1/YYYY-MM-DD.json. Verify the JSON contains only public headlines, coverage and eligible Pango observations.

For a withdrawal, stop scheduled exports, remove public eligibility, capture the current R2 ETag and choose a fresh UUID. Send day, revision and oldEtag to the same endpoint. The revision and original ETag are reserved before conditional replacement. After 90 days a withdrawal replaces the expired file with an empty document marked `withdrawn`, even if the original rows are gone. A new publication still requires a day within retention. If a purge fails or a response is lost, retry the same request and revision. Check the new ETag, revision metadata, public URL, Cloudflare purge result and clearance of the matching marker before resuming. Do not clear a pending marker by hand or overwrite a competing revision. An already downloaded copy cannot be recalled.
