---
title: How sync works
description: docolin keeps a live mirror of your repo's docs. Pushes become new versions, deletions become tombstones instead of dead links, and validation errors hold the sync until fixed.
authors:
  - handle: imgajeed
  - name: Claude
    url: https://claude.ai

docolin:
  schema_version: 1
  kind: tools/docolin/hosting/how-sync-works
  type: explanation

  applies_to:
    - docolin

  language: en
  difficulty: intermediate
  time_estimate: 4m

  status: stable

  aliases: [how sync works, syncing, webhook, polling, versions, tombstone, deleted docs]
---

# How sync works

!!! info "In one line"
    docolin keeps a live mirror of your repo's docs: every change you push becomes a new version, and a file you delete becomes a tombstone, not a dead link.

Once a [project is connected](./connect-repo.md), you never open docolin to publish, and Pango never does either. You push to your repo, and docolin reconciles its copy with yours.

## When it syncs

```mermaid
flowchart TD
  A[You push to your repo] --> B[docolin notices and syncs]
  B --> C[Diff against the last synced commit]
  C --> D[Changed files become new versions]
  C --> E[Deleted files become tombstones]
```

A sync runs in two cases today:

- **The first sync**, the moment you create the project.
- **The scheduled poll**, docolin re-checks every connected repo on a schedule. This is the default and needs no setup. The polling window is **about a day**: a project that hasn't synced in 24 hours gets picked up on the next pass, so a quiet repo refreshes roughly once daily.

Each sync compares your repo against the last commit docolin saw, and only processes what changed. To pull a new commit sooner than the next poll, hit **Refresh** on the project page, or turn on [auto-sync on push](./auto-sync-on-push.md) so a webhook syncs the moment you push. The poll (plus Refresh) is the fallback that keeps everything current.

## When syncing keeps failing

If a sync fails, docolin tries again after about 15 minutes, then waits longer each time, up to a day. After a day of failures, the owner gets a message in their docolin inbox.

After 30 days, docolin **pauses** the sync. The docos stay online with a note that says when they last synced. Once you've fixed the problem, push a change (with auto-sync on) or hit **Refresh**. The first sync that works turns everything back on.

A repo that goes private, moves, or gets deleted works the same way. Its docos stay online. To take them down, [delete the project](./manage-project.md).

## Every change is a version

When a doco file changes, docolin writes a **new version** instead of overwriting the old one. So every guide carries its full history, labelled by your git tags (or the commit it came from), and [verification](../concepts/verification.md) is tracked per version: a fresh edit starts earning its own confirmations while keeping the lineage's standing.

## Deleting doesn't break links

Remove a doco from your repo and docolin does not 404 it. The doco becomes a **tombstone**: its URL keeps serving the last version with a banner marking it removed, so every inbound link and AI citation still resolves. Rename a file and docolin follows it to the new path. Nothing a reader or an agent relied on quietly vanishes.

## When a file won't publish

docolin validates every changed file before publishing any of them. If a file fails validation (for example, invalid frontmatter), the sync stops without writing partial changes and records the error on the project; your previously published docs stay live as they were. Fix the error, push again, and the whole batch lands on the next sync.
