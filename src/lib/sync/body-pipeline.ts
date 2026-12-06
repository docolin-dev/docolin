import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkStringify from "remark-stringify";
import { remarkDocomd, admonitionToMarkdown, tabToMarkdown } from "$lib/markdown/docomd";
import { visit } from "unist-util-visit";
import pLimit from "p-limit";
import type { Plugin } from "unified";
import type { Root, Image, ImageReference, Link, Definition, LinkReference } from "mdast";
import { splitFragment } from "$lib/doco/resolve-link";

// Converts a doco's raw body markdown into the canonical stored form. Runs at
// sync time. Pure body in, pure body out, frontmatter is split off upstream
// by the parser.
//
// The pipeline is a small set of remark plugins. Adding behavior means adding
// a plugin, not editing this file's stringify step. Future plugins (admonition
// normalization, soft-link annotation) drop in as additional stages.

export interface BodyPipelineOptions {
  // Maps a body image URL (source-repo-relative, or already absolute) to its
  // final URL. Returning the input unchanged means "don't rewrite." Image
  // archival to R2 happens inside this callback.
  rewriteImageUrl: (sourceUrl: string) => Promise<string>;

  // Resolves an authored link to its final URL: a relative link becomes a
  // website doco URL or a forge file (see resolveLink), and external /
  // website-absolute / anchor links pass through unchanged. Receives the full
  // URL including any "#fragment".
  rewriteLink: (sourceUrl: string) => string;

  // Maps a Mintlify root-absolute doc link (`/` or `/devtools/mcp`, relative to
  // the docs root) to its docolin URL. Only set for Mintlify imports; omitted
  // for docolin repos, where a leading `/` is a soft kind link or an
  // intentional path.
  rewriteAbsoluteLink?: (sourceUrl: string) => string;

  // Max concurrent image rewrites. Defaults to 8 (matches the sync engine's
  // overall jsDelivr/R2 budget).
  imageConcurrency?: number;
}

// A root-absolute internal doc link (`/` or `/devtools/mcp`), as Mintlify
// authors them. Excludes protocol-relative (`//host`) and unsplit anchors.
function isAbsoluteDocLink(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  return !trimmed.startsWith("/#");
}

function imageRewritePlugin(opts: BodyPipelineOptions): Plugin<[], Root> {
  const limit = pLimit(opts.imageConcurrency ?? 8);
  return () => async (tree) => {
    const nodes: Image[] = [];
    visit(tree, "image", (node) => {
      nodes.push(node);
    });
    await Promise.all(
      nodes.map((node) =>
        limit(async () => {
          node.url = await opts.rewriteImageUrl(node.url);
        }),
      ),
    );
  };
}

function linkRewritePlugin(opts: BodyPipelineOptions): Plugin<[], Root> {
  const rewriteUrl = (url: string): string => {
    // Mintlify root-absolute doc links (`/` or `/devtools/mcp`) map to the
    // project's URL space; only set for Mintlify imports. Split the "#fragment"
    // off so the path maps cleanly, then re-attach it.
    if (opts.rewriteAbsoluteLink !== undefined) {
      const { path, fragment } = splitFragment(url);
      if (isAbsoluteDocLink(path)) {
        return opts.rewriteAbsoluteLink(path) + fragment;
      }
    }
    // Everything else goes through the shared resolver: a relative link
    // becomes a website doco URL or a forge file, and external / absolute /
    // anchor links pass through. It handles the fragment itself.
    return opts.rewriteLink(url);
  };

  return () => (tree) => {
    const linkRefIds = new Set<string>();
    const imageRefIds = new Set<string>();
    const defsById = new Map<string, Definition>();

    visit(tree, "linkReference", (node: LinkReference) => {
      linkRefIds.add(node.identifier.toLowerCase());
    });
    visit(tree, "imageReference", (node: ImageReference) => {
      imageRefIds.add(node.identifier.toLowerCase());
    });
    visit(tree, "definition", (node: Definition) => {
      const id = node.identifier.toLowerCase();
      if (!defsById.has(id)) defsById.set(id, node);
    });

    visit(tree, "link", (node: Link) => {
      node.url = rewriteUrl(node.url);
    });

    // When a definition is shared by both a linkReference and an imageReference,
    // keep the definition untouched for the image and inline only the link.
    if (linkRefIds.size > 0 && imageRefIds.size > 0) {
      visit(tree, "linkReference", (node: LinkReference, index, parent) => {
        if (parent === undefined || index === undefined) return;
        const id = node.identifier.toLowerCase();
        if (!imageRefIds.has(id)) return;
        const def = defsById.get(id);
        if (def === undefined) return;
        const rewritten = rewriteUrl(def.url);
        if (rewritten === def.url) return;
        const inlineLink: Link = {
          type: "link",
          url: rewritten,
          title: def.title ?? null,
          children: node.children,
        };
        parent.children[index] = inlineLink;
      });
    }

    if (linkRefIds.size > 0) {
      visit(tree, "definition", (node: Definition) => {
        const id = node.identifier.toLowerCase();
        if (linkRefIds.has(id) && !imageRefIds.has(id)) {
          node.url = rewriteUrl(node.url);
        }
      });
    }
  };
}

// Registers the docomd serializers so remark-stringify writes admonition and tab
// nodes back to their `!!!` / `===` source. remarkGfm and remarkMath cover the
// table / footnote / math serializers. All of these are needed because admonition
// and tab bodies are re-parsed with gfm + math (see admonition-mdast.ts), so the
// stringify side must handle every node those bodies can contain, or an inline
// `$x$` in a callout throws "Cannot handle unknown node inlineMath". Mirrors the
// prettier-docomd printer, which round-trips the same nodes.
const docomdToMarkdown: Plugin<[], Root> = function (): undefined {
  const data = this.data();
  const toMarkdownExtensions = data.toMarkdownExtensions ?? (data.toMarkdownExtensions = []);
  toMarkdownExtensions.push(admonitionToMarkdown(), tabToMarkdown());
};

export async function convertBody(body: string, options: BodyPipelineOptions): Promise<string> {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkDocomd)
    .use(docomdToMarkdown)
    .use(imageRewritePlugin(options))
    .use(linkRewritePlugin(options))
    .use(remarkStringify, {
      // Keep output stable + readable. Defaults are mostly fine; pin a few
      // choices so the canonical form doesn't drift between unified upgrades.
      bullet: "-",
      emphasis: "_",
      fences: true,
      listItemIndent: "one",
      rule: "-",
      ruleSpaces: false,
    });

  const file = await processor.process(body);
  return String(file);
}
