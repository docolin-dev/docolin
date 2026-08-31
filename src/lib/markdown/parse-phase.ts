import type { Root } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkDocomd } from "$lib/markdown/docomd";

/**
 * A processor that parses docolin markdown into mdast, and nothing more.
 *
 * This is the phase that decides what a construct IS, so anything asking "does this source
 * declare a tab" has to use the same one the renderer does. A fresh processor per call, because
 * unified freezes on first use and the renderer adds its transforms on top.
 */
export function createDocomdParser(): Processor<Root, Root, Root> {
  return unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkDocomd);
}
