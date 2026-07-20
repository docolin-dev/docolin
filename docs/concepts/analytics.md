---
title: Analytics
description: How docolin measures human reading, AI use, and public evidence without creating visitor or session records, plus how to download the open data.
authors:
  - handle: imgajeed
  - name: Claude
    url: https://claude.ai

docolin:
  schema_version: 1
  kind: tools/docolin/concepts/analytics
  type: explanation

  applies_to:
    - docolin

  language: en
  difficulty: beginner
  time_estimate: 7m

  status: stable

  aliases:
    [
      analytics,
      public analytics,
      statistics,
      metrics,
      open data,
      CC0 export,
      search analytics,
      impressions,
    ]

  prev: ./verification.md
  next: ./attribution.md
---

# Analytics

!!! info "In one line"
    docolin publishes how its commons is used while refusing to build a database of who used it.

Documentation analytics usually answer one question: how much traffic did this page receive? docolin needs a more honest answer. A human reading a guide, an AI fetching it for an answer, and a crawler indexing it are different events. Reach also does not prove that a guide worked.

That is why docolin presents analytics beside [verification and the Pango score](./verification.md), and why usage counts never affect ranking.

## What the numbers mean

- **Page requests** count delivery of a public page. They include human browsers and identified crawlers, so they are reach rather than readership. Doco requests are attributed to the exact published version that was served.
- **Reads** count browsers that remained actively engaged long enough to cross the reading threshold.
- **Unique readers** are approximate annual counts produced with HyperLogLog. The `≈` marker is deliberate. A count below the 25-reader floor is withheld rather than shown.
- **AI fetches** count machine retrieval through docolin's AI-facing surfaces, including MCP and raw document access where applicable.
- **Reader actions** group lightweight interactions with a doco, such as copying a code block or the Markdown, opening the raw or source view, starting an edit, opening the discussion, or paging to an adjacent doco.
- **Searches** count one settled search each, whether a person typed it or an AI client sent it. **Impressions** count a doco appearing in a search's top five results, and a doco is **opened** when someone picks it from those results. See [Counting a search](#counting-a-search).
- **Reading depth** and **active reading time** use broad bands. Precise scroll positions and timelines are never stored. The time bands run past an hour, because a guide is often followed along with rather than merely read.
- **Referring hosts** store only a hostname. A referrer path and its query never reach analytics storage.
- **Countries** are coarse page-request totals at site and project scope. A country is never stored with a doco or reading session.
- **Pango history** records verification scores when the evidence changes. An unverified version appears on the zero baseline, which means unproven rather than broken.

The public pages are available at three scopes:

- `/stats` for the whole commons
- `/stats/{org}/{project}` for one public project
- `/stats/{org}/{project}/{doco-path}` for one doco's evidence and analytics

## Privacy floors

Plain totals can appear immediately. A breakdown is published only when both the subject and the individual row meet the 25-read floor. This double gate prevents a quiet subject or one rare row from leaking through an otherwise busy total.

Unique-reader counts clear the floor twice over. A daily or windowed figure appears only when it reaches 25 readers **and** the subject was read at least 25 times over those same days. The two are counted differently, a reader is counted on every page request while a read needs the dwell threshold, so a subject can reach 25 readers while barely being read; requiring both keeps a subject that quiet from publishing an audience figure. The public pages, the API, the MCP tool, and the open-data export all call the same predicate, so a figure withheld from one is withheld from all of them. Per-year totals have no read total to be measured against and clear the reader floor alone.

Raw HyperLogLog sketches are never exported at all, because a sketch can permit membership inference in circumstances where a cardinality cannot.

The complete design is described in [Privacy by design](./privacy.md), and the binding policy is in [docolin and your privacy](../privacy.md).

## Counting a search

Results appear as you type. Counting waits.

A reader looking for `linux` passes through `l`, `li`, `lin`, and `linu` on the way, and counting each of those would report five searches where one person asked one question. So a search counts once it settles: a second passes with no typing, or the reader acts on what they see. Whichever comes first, a settled search counts once. Someone typing slowly enough to pause a second mid-word is counted more than once, which is a reminder that these are population figures rather than a precise tally.

Only the top five results of that settled search count as shown. A result further down was probably never looked at, so counting it would report an audience a doco did not really have.

What a search leaves behind is that it happened, on which surface, under which kind filter, which docos it turned up, and which one was opened. What anyone typed is never stored, not as text and not as a hash.

An AI client's search over MCP is counted the same way and appears in the same breakdown, so the two are directly comparable. What it opens afterwards is not counted: connecting a search to a later fetch would mean recording a session, so opens come from the website only.

## The open-data feed

Every completed export is an immutable, gzip-compressed NDJSON object under CC0. Pick a UTC day and this page builds its link, and every command below:

!!! inputs "Build a download link"
    - day: Export day { type=date default="2026-07-20" }
    - object\_url := "https\:/" + "/media.docolin.com/analytics/cc0/" + day + ".ndjson.gz"

```text
{{ object_url }}
```

The exporter runs with a two-day lag, so late Analytics Engine observations have another full day to arrive before an object becomes immutable. The newest available day is {{ dateformat(dateadd(today(), -2, "days")) }}.

Each line is an independent JSON object with a `table` and `row`. The first line is a manifest:

```json title=""
{
  "table": "manifest",
  "row": {
    "date": "{{ day }}",
    "license": "CC0-1.0",
    "format": "docolin-analytics-v1",
    "breakdownFloor": 25
  }
}
```

Following lines can contain:

- `analytics_counters`, privacy-floored totals and breakdowns
- `doco_uniques_daily`, privacy-floored doco cardinalities
- `doco_version_uniques_daily`, privacy-floored per-version cardinalities
- `project_uniques_daily`, privacy-floored project cardinalities
- `site_uniques_daily`, privacy-floored site-wide cardinalities
- `pango_history`, public verification history

There is no request log, session identifier, visitor hash, raw unique-reader sketch, search query, account identifier, or private owner-only field in the file.

## Download and inspect an export

Two things are worth doing with an object: preview the first lines to see its shape, or parse every line as JSON to validate the whole file. An HTTP 404 means that date has not been exported. There is no listing endpoint, so you fetch each day's object directly by its URL.

=== "Linux / macOS"
    ```sh title=""
    # Preview the first lines
    curl -fsS "{{ object_url }}" | gzip -dc | head
    ```

    ```sh title=""
    # Validate every line as JSON
    curl -fsS "{{ object_url }}" | gzip -dc | jq -c . >/dev/null
    ```

=== "Windows"
    PowerShell cannot stream a bare `.gz`, so decompress that day's object into your temp folder first, then read the plain file:

    ```powershell title=""
    curl.exe -fsS "{{ object_url }}" -o "$env:TEMP\{{ day }}.ndjson.gz"

    $src = [System.IO.File]::OpenRead("$env:TEMP\{{ day }}.ndjson.gz")
    $gzip = [System.IO.Compression.GZipStream]::new($src, [System.IO.Compression.CompressionMode]::Decompress)
    $dst = [System.IO.File]::Create("$env:TEMP\{{ day }}.ndjson")
    $gzip.CopyTo($dst)
    $gzip.Close(); $dst.Close()
    ```

    ```powershell title=""
    # Preview the first lines
    Get-Content "$env:TEMP\{{ day }}.ndjson" -TotalCount 10
    ```

    ```powershell title=""
    # Validate every line as JSON
    Get-Content "$env:TEMP\{{ day }}.ndjson" | ForEach-Object { $_ | ConvertFrom-Json | Out-Null }
    ```
