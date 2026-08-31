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
- **Unique readers** are approximate counts produced with HyperLogLog, for the window you select and for each calendar year. They are never summed across years. The `≈` marker is deliberate. A count below the 25-reader floor is withheld rather than shown.
- **AI fetches** count retrieval through the MCP tool. Raw-document requests are counted separately and are not part of this figure.
- **Reader actions** group lightweight interactions with a doco, such as copying a code block or the Markdown, opening the raw or source view, starting an edit, opening the discussion, or paging to an adjacent doco.
- **Searches** count one settled search each, whether a person typed it or an AI client sent it. **Impressions** count a doco appearing in a search's top five results, and a doco is **opened** when someone picks it from those results. See [Counting a search](#counting-a-search).
- **Reading depth** and **active reading time** use broad bands. Precise scroll positions and timelines are never stored. The time bands run past an hour, because a guide is often followed along with rather than merely read.
- **Referring hosts** store only a hostname. A referrer path and its query never reach analytics storage.
- **Countries** are coarse page-request totals at site and project scope. No row in docolin's database holds a country alongside a doco or a reading session. Cloudflare's own event buffer keeps timestamps for about three months, so until a page view ages out of it the country event and the page-request event written for it can be matched by time.
- **Pango history** records verification scores when the evidence changes. A version is plotted from its first recorded score, so a version nobody has verified yet is not drawn at all.

The public pages are available at three scopes:

- `/stats` for the whole commons
- `/stats/{org}/{project}` for one public project
- `/stats/{org}/{project}/{doco-path}` for one doco's evidence and analytics

## Privacy floors

Plain totals can appear immediately. A breakdown is published only when three things hold: some calendar year reached 25 unique readers, the subject has at least 25 reads, and the individual row has at least 25 of its own.

The reader condition is the strongest of the three, because 25 repeated requests are 25 reads but a single reader. It is not unforgeable, and it would be dishonest to say otherwise: a reader is counted per address prefix per day, IPv6 addresses are counted a /64 at a time, and one home internet connection is handed hundreds of those. So someone willing to spend an afternoon can be 25 readers of a doco nobody reads.

That is why the counts inside a published breakdown are approximate, and read high. Each bucketed figure is moved upward by a fixed hidden offset, between zero and one less than the floor, drawn from a secret docolin holds, so that padding a doco's numbers and subtracting your own contribution does not leave you with anyone else's. Upward only: a figure moved down could land under the floor it had cleared, and the next correction of that day would withdraw it. The offset never changes for a given subject, metric, bucket and day, so a figure does not drift between revisions.

Totals are exact. Reads, page requests, per-version rows and every metric's own total are the real numbers, which means a breakdown's buckets do not sum to the total printed beside them, and the difference is how much that whole set was moved by. So what the offsets protect is any one bucket within a set, not the size of the set itself.

This raises the cost of the attack rather than closing it, and it is worth being exact about how far it does not go. It is not differential privacy and carries no budget. Someone who collects a great many days can average the offsets out. The number of readers a doco has is published exactly, so what is protected is what those readers did rather than how many of them there were. And a set with a single published bucket is not protected at all, because its total is that bucket.

A fourth rule covers what the first three would still give away. Breakdowns whose buckets come from a fixed list published in docolin's source, such as the reading-depth bands or the versions of a doco, are published whole or not at all. Publishing most of a list beside its total would state each missing entry's count by subtraction and its name by elimination, so one short band withholds the whole band set. Breakdowns whose buckets nobody can enumerate, such as referring hosts, publish what clears the floor and show the rest as an unnamed remainder.

All four rules gate the open-data export and the pages alike, but they are not measured over the same period, so the two do not publish the same set. A page floors a breakdown over all the traffic a subject has ever had; the export floors each day against that day alone. A bucket that reaches 25 across a month appears on the page and in none of that month's daily objects, so summing daily objects will not reproduce a page's numbers.

It runs the other way too, in one case. A referring host earns its name only after sending traffic on three separate days, and that is counted across a table that ages out, so a reissue cannot re-apply it: a host that has earned its name keeps it in objects already published, even where today's page would show it as unnamed.

Unique-reader counts clear the floor twice over. A daily or windowed figure appears only when it reaches 25 readers **and** the subject was read at least 25 times over those same days. The two are counted differently, a reader is counted on every page request while a read needs the dwell threshold, so a subject can reach 25 readers while barely being read; requiring both keeps a subject that quiet from publishing an audience figure. The public pages, the API, the MCP tool, and the open-data export all call the same predicate, so a figure withheld from one is withheld from all of them. Per-year totals have no read total to be measured against and clear the reader floor alone.

Raw HyperLogLog sketches are never exported at all, because a sketch can permit membership inference in circumstances where a cardinality cannot.

One limit is worth stating plainly. Each subject is floored on its own, and subjects nest: a project's numbers are the sum of its docos'. Someone who subtracts a project's published docos from the project itself is left with whatever the rest of it contributed. That residual covers every doco the project did not publish at once, so it separates a single one only when exactly one falls below the floor, and what it yields is a coarse distribution rather than anything about a person. docolin accepts this instead of withholding a project's breakdowns until every doco in it clears the floor, which would leave the commons-wide page empty indefinitely.

The complete design is described in [Privacy by design](./privacy.md), and the binding policy is in [docolin and your privacy](../privacy.md).

## Counting a search

Results appear as you type. Counting waits.

A reader looking for `linux` passes through `l`, `li`, `lin`, and `linu` on the way, and counting each of those would report five searches where one person asked one question. So a search counts once it settles: a second passes with no typing, or the reader acts on what they see. Whichever comes first, a settled search counts once. Someone typing slowly enough to pause a second mid-word is counted more than once, which is a reminder that these are population figures rather than a precise tally.

Only the top five results of that settled search count as shown. A result further down was probably never looked at, so counting it would report an audience a doco did not really have.

What a search leaves behind is that it happened, on which surface, under which kind filter, which docos it turned up, and which one was opened. What anyone typed is never stored, not as text and not as a hash.

An AI client's search over MCP is counted the same way and appears in the same breakdown, so the two are directly comparable. What it opens afterwards is not counted: connecting a search to a later fetch would mean recording a session, so opens come from the website only.

## The open-data feed

Every completed export is a gzip-compressed NDJSON object under CC0, at a stable URL per UTC day. Pick a day and this page builds its link, and every command below:

!!! inputs "Build a download link"
    - day: Export day { type=date default="2026-07-20" }
    - object\_url := "https\:/" + "/media.docolin.com/analytics/cc0/" + day + ".ndjson.gz"

```text
{{ object_url }}
```

The exporter only writes a day once the rollup will no longer touch it, which is two days after the newest completed day, so late Analytics Engine observations have arrived before anything is published. The newest available day is {{ dateformat(dateadd(today(), -3, "days")) }}.

A published day almost never changes, but it can. If something turns out to have been published that should not have been, that day is republished with the offending rows removed. A reissue filters the published day again rather than rebuilding it from the database, so nothing is ever recomputed: rows are removed, and the only figure that can change is one where two rows sharing a key are folded into their sum.

A withdrawal is a real withdrawal. There is no archive of superseded versions, deliberately: keeping the old rows at a permanent address would mean nothing was ever actually taken back. A day has one address, and what is at it is what docolin currently stands behind.

The manifest carries two keys for this on every object:

- `revision`, counting from 1.
- `revisedBecause`, why it was reissued. `null` on revision 1.

There is no listing endpoint and no feed of changes, so to notice a day you already hold has been reissued, re-fetch it and compare `revision` against the one you recorded. The objects are served with `must-revalidate`, so a conditional request is cheap and will not hand you a stale copy.

Each line is an independent JSON object with a `table` and `row`. The first line is a manifest:

```json title=""
{
  "table": "manifest",
  "row": {
    "date": "{{ day }}",
    "license": "CC0-1.0",
    "format": "docolin-analytics-v1",
    "breakdownFloor": 25,
    "breakdownOffsetBound": 24,
    "revision": 1,
    "revisedBecause": null,
    "incomplete": null,
    "note": "Daily aggregate rows only: ...",
    "breakdownNote": "Rows carrying a bucket are approximate and read HIGH: ..."
  }
}
```

`incomplete` says why a day's rows are short, and is `null` when nothing was lost. A day docolin
failed to record and a day nobody read are both an object with no counter rows, so without this key
they are the same file. If you build a time series on this feed, treat a day with `incomplete` set
as missing rather than as zero, or a data-loss event becomes a dip in your trend.

Following lines can contain:

- `analytics_counters`, plain totals plus privacy-floored breakdowns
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
