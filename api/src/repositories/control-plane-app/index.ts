/** Postgres-only workflow recorded writes, model catalog snapshots and box policy. */
import {
  PgAppsBoxPolicyRepository,
  PgModelCatalogSnapshotsRepository,
  PgWorkflowRecordedWritesRepository,
} from "./pg.repo";
import type {
  AppsBoxPolicyRepository,
  ModelCatalogSnapshotsRepository,
  WorkflowRecordedWritesRepository,
} from "./types";

export * from "./types";
export {
  MongoAppsBoxPolicyRepository,
  MongoModelCatalogSnapshotsRepository,
  MongoWorkflowRecordedWritesRepository,
} from "./mongo.repo";
export {
  PgAppsBoxPolicyRepository,
  PgModelCatalogSnapshotsRepository,
  PgWorkflowRecordedWritesRepository,
} from "./pg.repo";

export const workflowRecordedWritesRepo: WorkflowRecordedWritesRepository =
  new PgWorkflowRecordedWritesRepository();

export const modelCatalogSnapshotsRepo: ModelCatalogSnapshotsRepository =
  new PgModelCatalogSnapshotsRepository();

export const appsBoxPolicyRepo: AppsBoxPolicyRepository =
  new PgAppsBoxPolicyRepository();
