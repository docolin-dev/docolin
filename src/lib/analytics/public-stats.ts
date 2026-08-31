export interface DocoStatsResponse {
  latest: {
    versionId: string;
    versionNumber: number;
    versionTag: string | null;
    score: number | null;
    stampCount: number;
  };
  totalStamps: number;
  outcomes: {
    worked: number;
    workedWithCaveats: number;
    didNotWork: number;
  };
  sources: {
    web: number;
    agent: number;
  };
  versions: {
    versionId: string;
    versionNumber: number;
    versionTag: string | null;
    publishedDay: string;
    score: number | null;
  }[];
  /**
   * Today, in UTC: the last day of the score chart's domain. Pango scores are recomputed
   * independently of the analytics rollup, so this reaches further than `analytics.asOfDay`.
   */
  todayUtc: string;
  history: {
    versionId: string;
    day: string;
    score: number | null;
    stampCount: number;
  }[];
  analytics: import("./subject-stats").PublicSubjectStats;
}
