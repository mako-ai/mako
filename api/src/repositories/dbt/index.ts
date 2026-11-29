/** Postgres-only dbt repository (cutover completed and soaked 2026-11-28/29). */
import { PgDbtRepository } from "./pg.repo";
import type { DbtRepository } from "./types";

export * from "./types";
export { MongoDbtRepository } from "./mongo.repo";
export { PgDbtRepository, type PgDbtRepositoryDeps } from "./pg.repo";

export const dbtRepo: DbtRepository = new PgDbtRepository();
