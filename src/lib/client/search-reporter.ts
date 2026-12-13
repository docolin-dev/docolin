// Only closed dimensions and signed result tokens cross into the optional client.
export function createSearchReporter(surface: "search" | "hero" | "palette"): {
  cancel(): void;
  begin(): (rows: { searchToken?: string | null }[], kind?: string | null) => void;
  click(token: string | null | undefined, index: number): void;
} {
  let generation = 0,
    timer: ReturnType<typeof setTimeout> | undefined;
  function cancel(): void {
    generation++;
    clearTimeout(timer);
  }
  return {
    cancel,
    begin() {
      cancel();
      const current = generation;
      return (rows: { searchToken?: string | null }[], kind: string | null = null) => {
        if (generation !== current) return;
        const tokens = rows
          .slice(0, 5)
          .flatMap((row) => (row.searchToken ? [row.searchToken] : []));
        const zero = rows.length === 0;
        timer = setTimeout(() => {
          void import("./metrics-client")
            .then((m) => {
              if (current === generation) m.reportResults(surface, kind, zero, tokens);
            })
            .catch(() => undefined);
        }, 1000);
      };
    },
    click(token: string | null | undefined, index: number) {
      if (token)
        void import("./metrics-client")
          .then((m) => {
            m.reportClick(token, index);
          })
          .catch(() => undefined);
    },
  };
}
