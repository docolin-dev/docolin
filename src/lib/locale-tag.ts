// No SvelteKit aliases: this file is bundled into the edge Worker.

/**
 * The stored form of a language tag, or "" when it does not name a language.
 *
 * Reduced to language, script and region: variants, `-u-` keywords and `-x-` private use all
 * accept arbitrary chained subtags, and this value reaches a public analytics bucket from a
 * beacon body and a search facet label from frontmatter. Reduction alone is not enough, because
 * BCP-47 allows a 5-to-8 letter primary language subtag, so `buycrypt-Free-419` is well formed.
 *
 * The language is therefore checked by asking CLDR to expand it: a real language has a likely
 * script and region, an invented one has neither. Likely-subtags is core locale-resolution data
 * that every runtime ships whole, unlike display names, which are a per-build coverage slice and
 * would refuse Tibetan on the edge Worker while accepting it in tests.
 *
 * Script and region are left to the grammar rather than checked against a list, for the same
 * reason: the lists differ per runtime, and `en-001` is a real locale that only some builds know.
 * A four-letter script and a two-letter region are a rigid shape, not a place to put a sentence.
 *
 * `zh-Hans` and `zh-Hant` survive, which a reader depends on. `ca-ES-valencia` stores as `ca-ES`.
 * `mul` and `zxx` do not expand and so are refused, which is right: neither names a language
 * anyone reads. Extlang (`zh-yue`) and irregular (`i-klingon`) forms throw, so the modern subtag
 * (`yue`) has to be used instead.
 */
export function canonicalLocaleTag(value: string | undefined | null): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return "";
  // Both Intl calls report a bad tag by throwing, so there is nothing to test the value with
  // beforehand. getCanonicalLocales is load-bearing rather than decorative: without it one
  // runtime leaves deprecated codes alone where another rewrites them.
  try {
    const { language, script, region } = new Intl.Locale(Intl.getCanonicalLocales(trimmed)[0]);
    // "und" means undetermined, and it is the one subtag that expands anyway: CLDR maximizes it
    // to en-Latn-US, which would silently file every unlabelled doco as English.
    if (language === "und") return "";
    const likely = new Intl.Locale(language).maximize();
    if (likely.script === undefined || likely.region === undefined) return "";
    return [language, script, region].filter(Boolean).join("-");
  } catch {
    return "";
  }
}
