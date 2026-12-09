---
title: Tables & more
description: A GFM table, an image, a horizontal rule, and the heading levels that feed the table of contents.
---

## Snack menu

| Snack        | Crunch | Pango's rating |
| ------------ | ------ | -------------- |
| Black ants   | high   | `5/5`          |
| Termites     | medium | 4/5            |
| Mystery grub | ???    | 3/5            |

## Alignment & numbers

| Region      | Category | Daily count | Growth |
| :---------- | :------: | ----------: | -----: |
| Canopy East |   ants   |       1,240 | +12.4% |
| Moss Ridge  | termites |      18,900 |  +3.1% |
| River Bend  |   grubs  |         405 |  -1.8% |

## Reference table (two-column prose)

| Attribute        | Meaning                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type=`          | Validation: `text` (default), `number`, `url`, `hostname`, `color`, `date`, `select`, or `boolean`. Color takes any CSS color and carries a live swatch wherever the value lands. |
| `secret`         | Password-masked with a reveal toggle. Never stored on disk, memory only, and automatically scrubbed on navigation.                                                                |
| `options="a\|b"` | Pipe-separated choices for `type=select`, shown in authored order. Pairs cleanly with `default="..."` when one choice should be pre-selected for readers.                         |
| `accent`         | Inline color swatch like `#d97706` and link to [Charts](/pangos/jungle-gym/charts) plus inline code `urlencode(api_key)` to verify prose inline styles inside cells stay intact.  |

## Wide comparison matrix (9 columns)

| Provider     | Region       | Free tier |   Rate limit | Latency (p50) | Latency (p99) | Streaming | Auth method             | Notes                                                               |
| ------------ | ------------ | :-------: | -----------: | ------------: | ------------: | :-------: | ----------------------- | ------------------------------------------------------------------- |
| Canopy Edge  | `eu-central` |    Yes    | 10,000 req/m |         14 ms |         42 ms |    Yes    | `Bearer` token          | Primary edge cluster with automatic regional failover and caching.  |
| Moss Direct  | `us-east-1`  |    Yes    |  2,500 req/m |         28 ms |         89 ms |    Yes    | `X-API-Key` header      | Good default for North American traffic with burst allowance.       |
| Ridge Relay  | `ap-north-1` |     No    | 50,000 req/m |         19 ms |         61 ms |    Yes    | Mutual TLS + `JWT`      | Dedicated enterprise relay with strict audit logs and IP allowlist. |
| Hollow Batch | `eu-west-2`  |    Yes    |    500 req/m |        140 ms |        410 ms |     No    | OAuth2 client cred      | High-throughput offline queue for large nightly ingestion jobs.     |
| Pebble Sync  | `us-west-2`  |     No    | 25,000 req/m |         22 ms |         74 ms |    Yes    | `HMAC-SHA256` signature | Signed webhook delivery with idempotent retries and dead-letter DB. |

## Unbreakable tokens & swatches

| Key              | Endpoint                                                                        | Accent    | Token example                                        |
| ---------------- | ------------------------------------------------------------------------------- | --------- | ---------------------------------------------------- |
| `primary_ingest` | <https://ingest.canopy-edge-cluster-01.example.com/v2/streams/telemetry/events> | `#ea580c` | `dcln_live_9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a` |
| `fallback_sync`  | <https://sync-replica-eu-central-02.example.com/v2/snapshots/incremental>       | `#16a34a` | `dcln_test_0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b` |

## Nested tables (collapsible, cards, tabs)

??? info "Wide table inside a collapsible"
    | Stage     | Command         | Duration | Exit code | Artifacts                | Owner   | Notes                                               |
    | --------- | --------------- | -------: | --------: | ------------------------ | ------- | --------------------------------------------------- |
    | Lint      | `bun run lint`  |    1.8 s |       `0` | none                     | CI      | Runs ESLint with flat config across all packages.   |
    | Typecheck | `svelte-check`  |    4.2 s |       `0` | none                     | CI      | Full strict TypeScript check across routes and lib. |
    | Build     | `bun run build` |    9.6 s |       `0` | `.svelte-kit/cloudflare` | Release | Produces edge worker bundle and static assets.      |

!!! cards { cols=2 }
    - **Card with wide table**

      | Metric | Jan | Feb | Mar | Apr | May |
      | ------ | --: | --: | --: | --: | --: |
      | Reads  | 120 | 240 | 310 | 480 | 690 |
      | Stamps |  14 |  29 |  41 |  63 |  88 |

    - **Companion card**

      A regular card beside the table card so grid column blowout is immediately obvious if `min-w-0` is missing.

=== "Table tab"
    | Flag     | Default     | Env var | Description                                   |
    | -------- | ----------- | ------- | --------------------------------------------- |
    | `--port` | `5173`      | `PORT`  | Port to bind the local development server on. |
    | `--host` | `127.0.0.1` | `HOST`  | Interface address for local preview access.   |

=== "Notes tab"
    Switching tabs keeps table scrolling intact without shifting layout.

## Annotated table

| Step | Action               | Result                      |
| ---- | -------------------- | --------------------------- |
| 1    | Push to branch (1)   | Triggers webhook sync       |
| 2    | Edge cache purge (2) | Next read serves fresh HTML |

{ .annotate }

1. Only commits touching tracked doc paths trigger a sync.
2. Uses the renderer version key so stale markup is never served.

## Chart from table (must stay a chart, not a visible table)

| Month | Ants | Termites |
| ----- | ---- | -------- |
| Jan   | 186  | 80       |
| Feb   | 305  | 200      |
| Mar   | 237  | 120      |

{ .chart type=bar title="Snacks per month" }

## Mascot shot

![Pango mid-somersault off the high bar](https://placehold.co/720x240/png)

## Closing time

Lights above the rule.

---

Lights below the rule. Pango is asleep in a ball.

## Equipment depth

### A side rung (level 3, shows in the table of contents)

#### A bolt on the rung (level 4, too small for the table of contents)
