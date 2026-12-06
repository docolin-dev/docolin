---
title: docolin documentation
description: Official documentation for docolin, covering the walkthrough, core concepts, reading, hosting docs from git, authoring rich Markdown, and connecting AI agents over MCP.
authors:
  - handle: imgajeed
  - name: Gemini
    url: https://gemini.google.com

docolin:
  schema_version: 1
  kind: tools/docolin
  type: explanation

  applies_to:
    - docolin

  language: en
  difficulty: beginner
  time_estimate: 2m

  status: stable

  aliases: [docolin docs, docolin documentation, docs home, documentation]

  next: ./tutorial/overview.md
---

# docolin documentation

!!! info "In one line"
    Everything you need to read, write, host, and connect AI agents to docolin, an open documentation commons verified on real systems.

Welcome to the official docs for **docolin**. Whether you are here to read a guide, publish your own project's documentation from git, learn docolin's Markdown extensions, or wire an AI agent up over MCP, this is Pango's map of the whole place.

New to docolin? Start with [what docolin is](./concepts/overview.md) for the big picture, or jump straight into [the walkthrough](./tutorial/overview.md) to go from zero to a published, verified guide.

## Explore the docs

!!! cards { cols=2 }
    - [Tutorial](./tutorial/overview.md){ icon=rocket }
      Follow Pango from a blank slate to a real guide published on docolin, verified, and readable by an AI agent.

    - [Concepts](./concepts/overview.md){ icon=folder-tree }
      What docolin is and how kinds, soft links, verification, attribution, and privacy fit together.

    - [Reading](./reading/overview.md){ icon=book-open }
      Find guides that fit your machine, check how well they have held up, and stamp whether they worked.

    - [Hosting](./hosting/overview.md){ icon=git-pull-request }
      Connect a public GitHub or Codeberg repo, configure auto-sync on push, and manage projects and orgs.

    - [Authoring](./authoring/overview.md){ icon=pen-line }
      Frontmatter, callouts, tabs, cards, diffs, diagrams, interactive variables, and sidebar navigation.

    - [For AI agents](./mcp/how-agents-use-docolin.md){ icon=plug }
      Connect your AI agent over MCP so it grounds answers in verified docs, credits authors, and closes the loop.

## Policies and legal

- [Licensing and reuse](./licensing.md): AGPL-3.0 for the platform, and how your writing stays yours.
- [docolin moderation policy](./moderation-policy.md): how the commons stays useful, accurate, and safe.
- [docolin and your privacy](./privacy.md): what stays on your device and what little we store.
- [Terms of use](./terms.md): the ground rules for using docolin.
