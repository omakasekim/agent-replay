export type StepKind = 'read' | 'edit' | 'write' | 'command' | 'search' | 'reasoning' | 'other';
export type StepOutcome = 'ok' | 'fail';

export interface SessionStep {
  index: number;
  /** ISO time from the transcript, or '' when it has none. */
  timestamp: string;
  kind: StepKind;
  outcome: StepOutcome;
  toolName: string;
  targetFile?: string;
  summary: string;
  command?: string;
  outputPreview?: string;
  beforeContent?: string;
  afterContent?: string;
  /**
   * What `beforeContent` stands for: the whole file, a file that did not exist, only the
   * edited piece of an unknown file, or a write to a file that may have existed.
   */
  base?: 'whole' | 'absent' | 'fragment' | 'unknown';
  inputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface FileHeatmapEntry {
  path: string;
  reads: number;
  edits: number;
  thrashScore: number;
  /** UTF-8 size of the largest known content; 0 when the content is unknown. */
  estimatedBytes: number;
  touchedAtSteps: number[];
}

export interface ReplaySession {
  id: string;
  title: string;
  model: string;
  isDemo: boolean;
  /** Things the reader must know, such as unreadable lines. */
  notices: string[];
  steps: SessionStep[];
  /** Snapshot map indexed by step index (0..N-1) -> Map(filePath -> content). */
  snapshotsByStep: Array<Record<string, string>>;
  heatmap: FileHeatmapEntry[];
  totals: {
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    totalTokens: number;
    totalCostUsd: number;
    failedCommands: number;
    thrashFiles: number;
  };
}
