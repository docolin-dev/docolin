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
  asOfDay: string;
  history: {
    versionId: string;
    versionNumber: number;
    versionTag: string | null;
    day: string;
    score: number | null;
    stampCount: number;
  }[];
  analytics?: import("./subject-stats").PublicSubjectStats;
  uniqueReaders?: import("./subject-stats").UniqueYear[];
}
