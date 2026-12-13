// Percentages as the reader's locale writes them. Both functions format rather than return a
// number, because a bare number forces every call site to append its own "%", and "12%" is only
// correct in some locales: de and fr put a no-break space before the sign, and a
// four-figure change needs the locale's own grouping.

function percentFormatter(locale: string, signed: boolean): Intl.NumberFormat {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 0,
    signDisplay: signed ? "exceptZero" : "auto",
  });
}

/** A share of a total, guarding an empty total so it reads 0% rather than NaN. */
export function formatPercentOfTotal(value: number, total: number, locale: string): string {
  return percentFormatter(locale, false).format(total === 0 ? 0 : value / total);
}

/**
 * A period-over-period change as a signed percentage, e.g. "+12%".
 *
 * One definition because more than one surface prints it, and a tile that disagreed with itself
 * between its text and its label is the drift this exists to prevent.
 */
export function formatChangePercent(change: number, locale: string): string {
  return percentFormatter(locale, true).format(change);
}
