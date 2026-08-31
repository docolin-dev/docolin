---
title: docolin and your privacy
description: What docolin collects, the boundaries around public analytics, what it never does, and how your setup profile stays on your device.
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

Pango is a private creature, and docolin is built privacy-first to match. Anonymous reading must not create visitor or session records. Account data exists to operate features you choose to use. Public analytics must remain safe to publish, and personal data is never sold or traded. Here is what that means in practice.

## What we collect

docolin collects three deliberately separate kinds of data: public aggregate analytics, public contributions, and private account data needed for signed-in features. They are not joined into a reader profile.

- **Reading docolin needs no account.** You can browse, search, and read every doco anonymously.
- **If you create an account**, we store what is needed to run it: your sign-in identity (handled by our authentication provider, WorkOS), your profile, and the things you create, like discussions, verifications, and access tokens.
- **If you verify a doco**, the stamp records your verdict. For abuse resistance it also stores a coarse, one-way code derived from your network neighborhood, never your address, so a burst of fake anonymous confirmations from one network counts as one voice instead of many. The code cannot be reversed into an address and is not used to identify or follow you.
- **Standard server logs** may briefly record requests to keep the service running and secure. They are not used to build a profile of you.

## What we never do

- **No fingerprinting.** We do not try to identify you across sessions by your device, browser, or network.
- **No third-party trackers or ad networks.** None. Any third-party integration is opt-in, never opt-out.
- **No selling or licensing your personal or account data.** Not to advertisers, not to AI labs. docolin is funded by [sponsors](/sponsor), not by your data. Privacy-floored aggregate analytics are released separately as public CC0 data.

## Your setup stays on your device

docolin tailors search to your setup, your distribution, version, and hardware, so you see guides that fit your machine. That profile is built and kept **entirely in your browser**. It is inferred locally from what you read, it is never synced to an account, and the only moment any of it leaves your device is when a small capped set of tags rides along with a search to rank the results. That tuning starts on, and you can turn it off on the search page, which stops the tags being sent.

## Account data

If you sign in:

- Authentication runs through [WorkOS](https://workos.com), a third-party provider, so docolin never sees your password.
- Your inbox and notifications are private to you. Everything else you publish on docolin is public by design (see the [terms](./terms.md)).
- API access tokens are stored hashed; we cannot read them back.
- **You can delete your account yourself**, from your account page. Your sign-in identity, email, name, inbox, and tokens are erased for good, and your handle is retired and shown as "deleted account" everywhere it appeared. Your published contributions, docos, discussions, and verifications, stay in the commons, de-attributed, because published knowledge is public by design and you licensed it that way (see the [terms](./terms.md#leaving-docolin)). Projects you owned stop syncing but their guides are kept; if you want specific guides gone instead, delete those projects first.

## Analytics

docolin runs its own anonymous, all-public analytics. It records aggregate reach, AI usage, coarse engagement bands, and how often searches find and open a doco. It does not store sessions, search queries, visitor hashes, or a private owner-only tier. Every number is available to readers, on the [public analytics page](/stats) or in the open-data export.

Plain totals appear immediately. Breakdowns such as referrer hosts, reading depth, and active reading time stay hidden until a doco has had at least 25 unique readers in a calendar year, and each row must reach 25 on its own. Unique-reader estimates are held to the same floor, and additionally require that the doco was read 25 times over the same period, on the public pages, through the API and the MCP tool, and in the open data alike. Per-year totals have no matching read total to check, so they clear the reader floor alone. Country is never broken out for one doco. Counts never influence search ranking.

Unique readers are estimated with HyperLogLog. A keyed visitor hash exists only briefly at the edge, is converted immediately into one shared register and rank, and is never stored. The key rotates annually, so unique counts are published by calendar year and never combined into a misleading all-time figure.

Privacy-floored aggregate rollups are released daily under CC0. Raw HyperLogLog sketches are never exported because they could permit membership inference. The implementation, export format, and detailed privacy model are described in [Analytics](./concepts/analytics.md) and [Privacy by design](./concepts/privacy.md).

## Cookies

docolin uses only the cookies it needs to work, such as keeping you signed in. No advertising or cross-site tracking cookies.

## Your control

- You can read everything without an account.
- You can delete your account and the personal data attached to it.
- Public contributions may remain, and stay attributed, as part of the commons, the same way an edit history works on any wiki.

## Questions

Privacy questions or requests? Email us at <support@docolin.com>.
