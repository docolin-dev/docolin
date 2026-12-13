---
title: docolin and your privacy
description: What docolin collects (the minimum), what it never does (no fingerprinting, no trackers, no selling data), and how your setup profile stays on your device.
authors:
  - handle: imgajeed
  - name: Claude
    url: https://claude.ai

docolin:
  schema_version: 1
  kind: tools/docolin/privacy
  type: reference

  applies_to:
    - docolin

  language: en
  status: stable

  sitemap: []

  aliases:
    - privacy
    - privacy policy
    - data collection
    - tracking
    - cookies
---

# docolin and your privacy

Pango is a private creature, and docolin is built privacy-first to match. The rule is simple: collect the minimum needed to run the platform, default to anonymous, and never sell or trade what little we hold. Here is what that means in practice.

## What we collect

As little as possible.

- **Reading docolin needs no account.** You can browse, search, and read every doco anonymously.
- **If you create an account**, we store what is needed to run it: your sign-in identity (handled by our authentication provider, WorkOS), your profile, and the things you create, like discussions, verifications, and access tokens.
- **If you verify a doco**, the stamp records your verdict. For abuse resistance it also stores a coarse, one-way code derived from your network neighborhood, never your address, so a burst of fake anonymous confirmations from one network counts as one voice instead of many. The code cannot be reversed into an address and is not used to identify or follow you.
- **Operational logs** can include IP addresses, timestamps and request URLs, including search queries and optional setup tags in the search URL. These logs support reliability and abuse prevention. We keep them separate from public stats.

## What we never do

- **No fingerprinting.** We do not build individual profiles from browser or device characteristics.
- **No third-party trackers or ad networks.** None. Any third-party integration is opt-in, never opt-out.
- **No sale of your personal data.** Not to advertisers, not to AI labs. docolin is funded by [sponsors](/sponsor), not by your data.

## Your setup stays on your device

docolin tailors search to your setup, your distribution, version, and hardware, so you see guides that fit your machine. That profile is built and kept **entirely in your browser**. It is inferred locally from what you read, and it never leaves your device unless you choose to send a few tags along with a search to improve ranking.

## Account data

If you sign in:

- Authentication runs through [WorkOS](https://workos.com), a third-party provider, so docolin never sees your password.
- Your inbox and notifications are private to you. Everything else you publish on docolin is public by design (see the [terms](./terms.md)).
- API access tokens are stored hashed; we cannot read them back.
- **You can delete your account yourself**, from your account page. Your sign-in identity, email, name, inbox, and tokens are erased for good, and your handle is retired and shown as "deleted account" everywhere it appeared. Your published contributions, docos, discussions, and verifications, stay in the commons, de-attributed, because published knowledge is public by design and you licensed it that way (see the [terms](./terms.md#leaving-docolin)). Projects you owned stop syncing but their guides are kept; if you want specific guides gone instead, delete those projects first.

## Analytics

Our [public stats](/stats) count doco views, reads, reader actions, searches and successful AI doco fetches. A read means at least 20 seconds of visible page time. Browser requests use signed content identifiers. They contain no account ID, tracking cookie, search text or full referring URL. We classify the referring site in the browser and send a broad category. We count MCP tool names and a short list of client families. Self-hosted Plausible may run alongside this system for the first one to two weeks for comparison. Its page reports omit the query string.

For reader estimates, the edge service processes a network address (an IPv4 address or an IPv6 /64 prefix) with a secret key for the calendar year. It updates a statistical sketch for each subject. Our analytics stores keep no raw address, list of visitors or per-person browsing history. Shared networks, address changes and blocked requests affect estimates. One network can contribute to a sketch on more than one day. This is aggregation without a formal differential privacy guarantee. Someone with access to sketches and an active key could test a guess about a particular network.

The edge normally keeps daily aggregates for 14 days. We retain daily reader sketches for 90 days and daily counters for 395 days in Postgres. Yearly estimates, lifetime counters, contributor sketches, published ranges and coverage records can persist longer. Restoring from backups can recover earlier aggregates. Comparing snapshots may reveal changes even for quiet docos. Public headline counts can show a single event. Breakdowns and estimates have additional publication thresholds. Eligible daily totals, verification history and coverage may later be released under CC0. Copies already downloaded cannot be recalled.

A removed doco may still appear in an edge cache for 15 minutes after the last cached response was written, including an in-flight fill after a purge. A cached page's signed token can still contribute to project and site totals while its signing key remains accepted. A hard-deleted doco is excluded from fresh public results. See [how we count](./concepts/analytics.md) for details.

## Cookies

docolin uses only the cookies it needs to work, such as keeping you signed in. No advertising or cross-site tracking cookies.

## Your control

- You can read everything without an account.
- You can delete your account and the personal data attached to it.
- Published contributions can remain in the commons after account deletion, with account attribution removed.

## Questions

Privacy questions or requests? Email us at <support@docolin.com>.
