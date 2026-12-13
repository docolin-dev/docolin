---
title: How we count readership
description: How to read docolin's public stats, coverage gaps, readership estimates and engagement breakdowns.
authors:
  - name: OpenAI Codex
    url: https://openai.com/codex/

docolin:
  schema_version: 1
  kind: tools/docolin/concepts/analytics
  type: explanation
  applies_to:
    - docolin
  language: en
  difficulty: beginner
  time_estimate: 3m
  status: stable
  aliases: [analytics, public stats, reader counts]
  prev: ./privacy.md
---

# How we count readership

Open [public stats](/stats) for the whole site or open **Public stats** beside the Pango score on a doco. Select a metric and a period. The daily table gives the same values as the chart. All dates are in UTC.

## What counts

A view starts when your browser opens a doco. A jump to a heading stays in the same visit. A read counts once after 20 seconds with the tab visible. Reader actions include copying code, navigating to another page and opening discussions. Engagement ranges account for the time and scroll position up to the first time you hide or leave the page.

A search counts after the results settle for a second. Only the first five results get impressions. A click on an alternate version counts for its doco. An AI fetch counts when an MCP client successfully retrieves a doco. Requests for discussions and requests for statistics do not count as AI doco fetches. A client initialization is a request, not a measure of how many clients are online.

If a day is missing from the reporting period, all-time counts show **≥** (at least). We hide reader action percentages when the total is incomplete. The daily chart still shows the days we measured.

Public counts can start at one event. Automated requests, replayed public tokens and browser blocking can affect them. The numbers do not determine search rankings or verification scores.

## Estimates and ranges

We estimate networks with HyperLogLog, using a separate input for each site, project, doco and contributor group. An IPv4 address or IPv6 /64 prefix is processed in memory. The secret changes in January. We cannot combine estimates across different annual keys. Several people may share one address and one reader may change networks.

On a doco, the activity chart compares versions for reads, page views, AI fetches and actions. Each split must account for the complete daily total, with at least 25 events for every active version. If no day qualifies, the chart shows the doco total. Unique readers are estimated for the whole doco.

The chart estimates unique readers separately for each day. The selected period counts a returning network once across the period, so adding the daily estimates would overcount. Days below the reporting thresholds appear as gaps.

A reader estimate requires 25 estimated networks and 25 reads in the period. We round down in steps of five below 1,000 and to three significant digits above that. Windows stop at the beginning of the year, the start of collection or the retention boundary.

If the key changes midyear, we can’t estimate unique readers for that whole year or for any period that spans the change. After seven full days with the new key, the 7-day estimate can return while the 30-day estimate is still unavailable.

A breakdown requires at least 25 readers in one continuous year and 25 lifetime reads. A new or changed snapshot also needs at least 25 contributing networks and 25 events for that metric. Counts are lower bounds in steps of 25. Small buckets may be combined. We withhold at least 25 events from the visible sum and suppress distributions with too few categories, too little uncertainty or a dominant child. A published bucket can therefore decrease on refresh. Look at each breakdown's own date.

## Gaps and deletions

An empty day before collection started has no data. A gap means a day is missing or still being processed. A partial value is a lower bound. A measured zero on a healthy day means there were no accepted events. The Pango history records changes on a separate schedule.

Project and site totals include historical contributions from removed docos. A soft-deleted doco can still have public version history. Hard deletion removes access to fresh doco results. Caches and already downloaded public data have separate lifetimes. See the [privacy policy](../privacy.md) for details.

The JSON download and the MCP `analytics` tool use the same publication rules as this page. The site endpoint is [available here](/api/stats/site). Project and doco endpoints use the subject's UUID.
