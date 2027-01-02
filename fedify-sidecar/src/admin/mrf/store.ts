import type {
  MRFChainConfig,
  MRFDecisionTrace,
  MRFModuleConfig,
  MRFModuleManifest,
  MRFSimulationJob,
} from "./types.js";

export interface MRFAdminStore {
  listModuleManifests(): Promise<MRFModuleManifest[]>;
  getModuleManifest(moduleId: string): Promise<MRFModuleManifest | null>;

  getModuleConfig(moduleId: string): Promise<MRFModuleConfig | null>;
  /** Create defaults only if no writer has already supplied a policy. */
  initializeModuleConfig(moduleId: string, config: MRFModuleConfig): Promise<void>;
  setModuleConfig(moduleId: string, config: MRFModuleConfig): Promise<void>;
  /** Atomically replace only the exact observed configuration. Unsupported stores must skip migrations. */
  compareAndSetModuleConfig?(moduleId: string, expected: MRFModuleConfig, next: MRFModuleConfig): Promise<boolean>;

  getChainConfig(): Promise<MRFChainConfig>;
  setChainConfig(config: MRFChainConfig): Promise<void>;

  listTraces(query: {
    cursor?: string;
    limit: number;
    moduleId?: string;
    action?: string;
    originHost?: string;
    activityId?: string;
    dateFrom?: string;
    dateTo?: string;
    includePrivate?: boolean;
  }): Promise<{ items: MRFDecisionTrace[]; nextCursor?: string }>;

  getTrace(traceId: string): Promise<MRFDecisionTrace | null>;
  appendTrace(trace: MRFDecisionTrace): Promise<void>;

  createSimulationJob(job: MRFSimulationJob): Promise<void>;
  getSimulationJob(jobId: string): Promise<MRFSimulationJob | null>;
  cancelSimulationJob?(jobId: string): Promise<void>;
}
