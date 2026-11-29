import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import {
  disableRetiredMongoAutoCreate,
  isActiveMongoCollection,
} from "./schema";
import "./workspace-schema";
import "./acp-plan-grant-schema";
import "./mcp-oauth-schema";
import "./models/workflow-recorded-writes";

describe("disableRetiredMongoAutoCreate", () => {
  it("disables autoCreate and autoIndex on retired models while keeping active ingestion models intact", () => {
    const disabled = disableRetiredMongoAutoCreate();

    expect(disabled).toEqual(
      expect.arrayContaining([
        "users",
        "workspaces",
        "chats",
        "savedconsoles",
        "dbt_runs",
        "dbt_jobs",
        "dbt_projects",
        "notification_rules",
        "notification_deliveries",
        "modelcatalogsnapshots",
        "app_projects",
        "llmusages",
      ]),
    );

    const activeModels = [
      "Flow",
      "FlowExecution",
      "FlowDataDiff",
      "WebhookEvent",
      "CdcChangeEvent",
      "CdcEntityState",
      "CdcStateTransition",
    ];
    for (const modelName of activeModels) {
      const model = mongoose.models[modelName];
      expect(model, `expected active model ${modelName}`).toBeDefined();
      expect(isActiveMongoCollection(model.collection.collectionName)).toBe(
        true,
      );
      expect(model.schema.get("autoCreate")).not.toBe(false);
      expect(model.schema.get("autoIndex")).not.toBe(false);
    }

    const retiredModels = [
      "User",
      "Workspace",
      "Chat",
      "SavedConsole",
      "DbtRun",
      "NotificationRule",
      "ModelCatalogSnapshot",
    ];
    for (const modelName of retiredModels) {
      const model = mongoose.models[modelName];
      expect(model, `expected retired model ${modelName}`).toBeDefined();
      expect(isActiveMongoCollection(model.collection.collectionName)).toBe(
        false,
      );
      expect(model.schema.get("autoCreate")).toBe(false);
      expect(model.schema.get("autoIndex")).toBe(false);
    }
  });
});
