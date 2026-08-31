import { z } from "zod";
import { canonicalLocaleTag } from "$lib/locale-tag";
import { isLinkShaped } from "./link";
import { parseTimeEstimate } from "./time-estimate";
import { sitemapSchema } from "./sitemap-schema";

// Validates the raw YAML frontmatter shape exactly as authored. Resolution
// (handle → userId) and normalization (time_estimate → min/max minutes) live
// in the parser; this file only enforces structure.
//
// The authored shape is documented in docs/authoring/frontmatter.md.
//
// Messages written here do not echo the offending value, which is author-controlled and
// unbounded. That is a courtesy, not the guarantee: zod's own unrecognized-key message quotes the
// key whatever this file does, so the length bound that actually holds is `boundedIssueMessage`
// in ./parse.ts, where every issue is recorded.

// ---------- kind path ----------

const RESERVED_KIND_DOMAINS = [
  "os",
  "hardware",
  "software",
  "data",
  "network",
  "security",
  "cloud",
  "devops",
  "programming",
  "tools",
  "blog",
  // Sandbox root: `example/...` kinds are valid and viewable but excluded from
  // search, browse, trending, and crawler indexing (see EXAMPLE_KIND_ROOT). For
  // tutorials and one-off testing, so they never clutter the real taxonomy.
  "example",
] as const;

// The sandbox kind root. A doco whose kind starts with this is published and
// served at its URL (and can be stamped), but excluded from every discovery
// surface: search, browse, trending, the kind tree, embeddings, and crawlers.
export const EXAMPLE_KIND_ROOT = "example";

/** Whether a kind, given as either a dotted ltree path (`example.hello`) or a
 *  slashed display path (`example/hello`), sits under the example sandbox. */
export function isExampleKind(kind: string): boolean {
  let end = kind.length;
  const slash = kind.indexOf("/");
  const dot = kind.indexOf(".");
  if (slash !== -1 && slash < end) end = slash;
  if (dot !== -1 && dot < end) end = dot;
  return kind.slice(0, end) === EXAMPLE_KIND_ROOT;
}

// Per CLAUDE.md 3.8, no regex: explicit char-class check.
function isValidKindSegment(segment: string): boolean {
  if (segment.length === 0) return false;
  for (const c of segment) {
    const ok = (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "_" || c === "-";
    if (!ok) return false;
  }
  return true;
}

const kindPath = z.string().superRefine((value, ctx) => {
  const segments = value.split("/");
  if (segments.length < 2 || segments.length > 5) {
    ctx.addIssue({
      code: "custom",
      message: "kind must be 2 to 5 segments deep",
    });
    return;
  }
  for (const [index, segment] of segments.entries()) {
    if (!isValidKindSegment(segment)) {
      // The position, not the segment: it names the offending part without echoing it.
      ctx.addIssue({
        code: "custom",
        message: `kind segment ${String(index + 1)} must be lowercase letters, digits, underscores, or hyphens`,
      });
      return;
    }
  }
  if (!(RESERVED_KIND_DOMAINS as readonly string[]).includes(segments[0])) {
    ctx.addIssue({
      code: "custom",
      message: `first segment must be one of: ${RESERVED_KIND_DOMAINS.join(", ")}`,
    });
  }
});

// ---------- author entry ----------

const authorEntry = z
  .object({
    handle: z.string().optional(),
    name: z.string().optional(),
    username: z.string().optional(),
    url: z.url().optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const hasHandle = entry.handle !== undefined;
    const hasName = entry.name !== undefined;
    if (hasHandle === hasName) {
      ctx.addIssue({
        code: "custom",
        message: "each author must have exactly one of `handle` or `name`",
      });
    }
    if (hasHandle && (entry.username !== undefined || entry.url !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "`username` and `url` are only valid alongside `name`, not `handle`",
      });
    }
  });

// ---------- helpers ----------

const linkField = z.string().refine(isLinkShaped, {
  message: "must be a relative path, absolute path, or external URL",
});

const timeEstimateField = z.string().refine((v) => parseTimeEstimate(v) !== null, {
  message: 'must be a duration like "15m", "1h30m", or "30m-1h"',
});

/** A language tag, stored canonicalized ("EN-us" becomes "en-US") so one language is stored one way. */
const languageField = z.string().transform((value, ctx) => {
  const canonical = canonicalLocaleTag(value);
  if (canonical.length === 0) {
    ctx.addIssue({
      code: "custom",
      message:
        'must be a language tag docolin can canonicalize, like "en", "de", "pt-BR" or "zh-Hans-CN". Use the modern subtag: "yue", not "zh-yue"',
    });
    return z.NEVER;
  }
  return canonical;
});

// ---------- docolin namespaced block ----------

const docolinBlock = z
  .object({
    schema_version: z.literal(1),
    kind: kindPath,
    type: z.enum(["tutorial", "how-to", "reference", "explanation"]),
    applies_to: z.array(z.string()).default([]),
    // prefault, not default: zod 4 skips the transform for a `default` value, so the fallback
    // would bypass canonicalization if it ever stopped being already-canonical.
    language: languageField.prefault("en"),
    difficulty: z.enum(["beginner", "intermediate", "advanced", "expert"]).optional(),
    time_estimate: timeEstimateField.optional(),
    status: z.enum(["draft", "stable", "needs-update", "deprecated"]).default("stable"),
    superseded_by: linkField.optional(),
    aliases: z.array(z.string()).default([]),
    references: z.array(z.url()).default([]),
    prev: linkField.optional(),
    next: linkField.optional(),
    sitemap: sitemapSchema.optional(),
  })
  .superRefine((block, ctx) => {
    if (block.status === "deprecated" && !block.superseded_by) {
      ctx.addIssue({
        code: "custom",
        path: ["superseded_by"],
        message: "`superseded_by` is required when `status` is `deprecated`",
      });
    }
  });

// ---------- top-level frontmatter ----------

export const docoFrontmatterSchema = z.object({
  title: z.string().min(1, "title is required"),
  description: z.string().optional(),
  authors: z.array(authorEntry).min(1, "at least one author is required"),
  docolin: docolinBlock,
});

export type DocoFrontmatter = z.infer<typeof docoFrontmatterSchema>;
export type FrontmatterAuthorEntry = z.infer<typeof authorEntry>;

export { RESERVED_KIND_DOMAINS };
