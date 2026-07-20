---
title: Privacy by design
description: docolin collects only public aggregates, never stores a visitor hash, and keeps your personalized setup profile on your own device.
authors:
  - handle: imgajeed
  - name: Claude
    url: https://claude.ai

docolin:
  schema_version: 1
  kind: tools/docolin/concepts/privacy
  type: explanation

  applies_to:
    - docolin

  language: en
  difficulty: beginner
  time_estimate: 3m

  status: stable

  aliases: [privacy, setup profile, anonymous reading, no tracking, privacy by design]

  prev: ./attribution.md
---

# Privacy by design

!!! info "In one line"
    docolin collects nothing that cannot be published. Reading analytics are anonymous aggregates, and your personalized setup stays on your own device.

Pango curls up at the first sign of being watched, and docolin is built with the same instinct. Privacy here is not a setting you switch on. It is the shape of the system.

Five rules govern every measurement:

1. docolin collects nothing that cannot be published.
2. No stored row describes one reading session.
3. Reach is shown beside outcomes, such as whether the doco worked.
4. View and usage counts never affect ranking.
5. Breakdowns stay hidden until a doco has at least 25 reads.

## Read without an account

You never need to sign in to read. And the page docolin serves for a given guide is identical for every reader, so it can be cached at the edge and carries no identity with it. There is nothing to log you into, and nothing personal baked into what comes back.

## Your setup stays on your device

So how does docolin know to show an Ubuntu reader the UFW guide and a Fedora reader the firewalld one (the trick behind [soft links](./soft-links.md))?

It watches which guides you actually spend time reading and infers your likely setup (tags like `ubuntu`, `wayland`, `postgres`) from them. That profile lives only in your browser's local storage. It is never synced to an account, and it is not a fingerprint. When you search, a tiny capped slice of those tags rides along as a ranking hint, and that is the only moment any of it leaves your browser.

The result is personalization that can't follow you around, because it never leaves you in the first place.

## Public analytics without visitor records

docolin counts page requests, active reads, AI fetches, reading-depth bands, reading-time bands, code copies, searches, and a small set of other product interactions. Every aggregate is public on the [analytics page](/stats). Authors and platform operators see exactly what readers see.

The edge groups precise values before storage. It stores a band such as `50-75%`, not a precise scroll position. Country is available only at site and project level, never for one doco. Search queries are never stored, not even as hashes: a search leaves behind that it ran, where, which docos it turned up, and which one was opened, never a word of what was typed.

This means there is no private audience database to sell. If a metric cannot safely appear on the public page, it does not get collected.

## Unique readers without a stored hash

To estimate unique readers, the edge briefly computes a keyed hash from the network address, a coarse browser class, the doco, and the calendar year. It immediately converts that hash into one HyperLogLog register and rank, then discards the hash. Only the small shared register value is stored. It cannot be used to follow one reader across docos.

The key rotates by calendar year, and we remove the previous year's key at rotation, after which its sketches cannot be tested against any address. Unique-reader figures are therefore published per year. docolin never adds years together and calls the result an all-time unique count, because that would count returning readers again.

## The 25-read floor

Plain totals can appear from the first read. Breakdowns such as referrer host, reading depth, reading time, tab choice, and search position appear only after 25 reads. A country breakdown never appears for one doco at any audience size.

Unique-reader counts clear the floor twice: the count itself must reach 25, and the subject must have been read 25 times over the same days. The public pages, the API, the MCP tool, and the open data all apply that one rule, so a figure withheld from one is withheld from all of them. Per-year totals, which have no matching read total, clear the reader floor alone.

## Open data

The aggregate rollups are exported nightly under CC0 as compressed NDJSON at `https://media.docolin.com/analytics/cc0/YYYY-MM-DD.ndjson.gz`. The export contains privacy-floored daily aggregate counters, privacy-floored unique-reader cardinalities, and Pango score history. Raw HyperLogLog sketches are never exported because they could enable membership inference. The export contains no request rows, session identifiers, visitor hashes, search queries, or account identifiers.

## What it never does

No fingerprinting. No third-party trackers. No selling your data. The full account of what docolin collects and what it refuses to do is in the [privacy policy](../privacy.md).
