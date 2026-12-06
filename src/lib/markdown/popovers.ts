// Client-only: wires the shared hovercard engine to the markdown popover features
// (footnote previews for now; code annotations and link previews join here). Each is
// just a content resolver over server-rendered HTML, so the read path stays static.
import { deLocalizeHref } from "$paraglide/runtime";
import {
  NON_ORG_APP_SEGMENTS,
  PROJECT_INDEX_PATH,
  canonicalDocoPreviewSearch,
} from "$lib/doco-urls";
import { match as matchOrg } from "../../params/org";
import { setupHovercards, type HovercardSource } from "./hovercard.ts";
import { renderMermaid } from "./mermaid.ts";
import { mountChartsIn } from "./charts.ts";

// Hydrate dynamic widgets in a cloned popover. Code-block copy/select buttons already
// work through the page's delegated listeners, and math/callouts/steps are static, so
// only diagrams, charts, and tab groups need attention here.
let tabCloneSeq = 0;
function rehydrate(card: HTMLElement): void {
  // Cloned tab groups share radio names + label/input ids with the originals; give
  // them unique ids so they switch independently.
  if (card.querySelector(".tabbed-set") !== null) {
    const suffix = `-pop${String(tabCloneSeq)}`;
    tabCloneSeq += 1;
    for (const radio of card.querySelectorAll<HTMLInputElement>(".tabbed-radio")) {
      const oldId = radio.id;
      radio.name += suffix;
      radio.id = oldId + suffix;
      const label = card.querySelector<HTMLLabelElement>(`label[for="${oldId}"]`);
      if (label !== null) label.htmlFor = radio.id;
    }
  }
  if (card.querySelector(".mermaid") !== null) renderMermaid();
  if (card.querySelector(".doco-chart") !== null) mountChartsIn(card);
}

// A footnote reference (`[^1]`) links to its definition `<li>` in the bottom section
// (remark-gfm markup). The preview shows that definition inline, minus the "back to
// reference" arrow. The bottom section stays as the no-JS / print / permalink path.
function footnoteContent(reference: HTMLElement): Node | null {
  const href = reference.getAttribute("href");
  if (!href?.startsWith("#")) return null;
  const definition = document.getElementById(href.slice(1));
  if (definition === null) return null;
  const clone = definition.cloneNode(true) as HTMLElement;
  for (const backref of clone.querySelectorAll("[data-footnote-backref]")) backref.remove();
  const body = document.createElement("div");
  body.className = "doco-hovercard-body";
  body.append(...clone.childNodes);
  return body;
}

const footnoteSource: HovercardSource = {
  selector: "[data-footnote-ref]",
  trigger: "hover",
  resolve: footnoteContent,
  onShown: rehydrate,
};

// A code annotation button points (via data-annotation-ref) at its <li> in the
// annotation list below the block. Click-triggered so touch users can reach it (the
// list stays visible as the fallback). Shows the list item's content.
function annotationContent(button: HTMLElement): Node | null {
  const id = button.dataset.annotationRef;
  if (id === undefined) return null;
  const item = document.getElementById(id);
  if (item === null) return null;
  const body = document.createElement("div");
  body.className = "doco-hovercard-body";
  body.append(...item.cloneNode(true).childNodes);
  return body;
}

const annotationSource: HovercardSource = {
  selector: "[data-annotation-ref]",
  trigger: "click",
  placement: "bottom-start", // opens to the bottom-right of the badge
  resolve: annotationContent,
  onShown: rehydrate,
};

// An internal doco link (/org/project/path) previews the target's title +
// description, fetched from the cacheable preview endpoint and memoized per path.
interface DocoPreview {
  title: string;
  description: string | null;
  kind: string;
}
const previewCache = new Map<string, DocoPreview | null>();

async function fetchPreview(path: string): Promise<DocoPreview | null> {
  if (previewCache.has(path)) return previewCache.get(path) ?? null;
  const response = await fetch(`/api/doco-preview${canonicalDocoPreviewSearch(path)}`, {
    credentials: "same-origin",
  });
  const preview = response.ok ? ((await response.json()) as DocoPreview) : null;
  previewCache.set(path, preview);
  return preview;
}

/** Resolves an internal link href to the canonical `/api/doco-preview` target
 *  pathname (normalizing 2-segment `/{org}/{project}` to `/{org}/{project}/index`),
 *  or null when the href is not a doco link. */
export function resolvePreviewTargetPath(href: string | null): string | null {
  if (!href?.startsWith("/")) return null;
  // The viewer localizes in-body hrefs (so a /de/ reader keeps the locale when
  // navigating), but the preview endpoint resolves the canonical
  // org/project/path, so strip any locale prefix before parsing and fetching.
  const path = deLocalizeHref(href.split("#")[0].split("?")[0]);
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) return null;
  if (NON_ORG_APP_SEGMENTS.has(segments[0]) || !matchOrg(segments[0])) return null;
  // Normalize 2-segment /{org}/{project} links to /{org}/{project}/index so
  // both short and explicit links share one edge-cached, sync-purged preview key.
  return segments.length === 2
    ? `/${segments[0]}/${segments[1]}/${PROJECT_INDEX_PATH}`
    : `/${segments.join("/")}`;
}

async function linkPreview(link: HTMLElement): Promise<Node | null> {
  const canonicalPreviewPath = resolvePreviewTargetPath(link.getAttribute("href"));
  if (canonicalPreviewPath === null) return null;
  const preview = await fetchPreview(canonicalPreviewPath);
  if (preview === null) return null;

  const body = document.createElement("div");
  body.className = "doco-hovercard-body doco-link-preview";
  const title = document.createElement("div");
  title.className = "doco-link-preview-title";
  title.textContent = preview.title;
  body.append(title);
  if (preview.description !== null && preview.description.length > 0) {
    const description = document.createElement("p");
    description.textContent = preview.description;
    body.append(description);
  }
  return body;
}

const linkSource: HovercardSource = {
  // Plain internal doco links only: skip card links and CTA buttons, which already
  // state where they go.
  selector: ".prose a[href^='/']:not(.card-link):not(.doco-button)",
  trigger: "hover",
  resolve: linkPreview,
};

/** Wires every markdown popover. Returns a teardown for the layout's onMount. */
export function setupMarkdownPopovers(): () => void {
  return setupHovercards([footnoteSource, annotationSource, linkSource]);
}
