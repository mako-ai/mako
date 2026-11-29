/** Postgres-only notification rules and delivery history. */
import { PgNotificationsRepository } from "./pg.repo";
import type { NotificationsRepository } from "./types";

export * from "./types";
export { MongoNotificationsRepository } from "./mongo.repo";
export { PgNotificationsRepository } from "./pg.repo";

export const notificationsRepo: NotificationsRepository =
  new PgNotificationsRepository();
