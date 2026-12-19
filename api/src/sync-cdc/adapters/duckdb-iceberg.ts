/**
 * Direct Apache Polaris Iceberg CDC & bulk EL destination adapter
 * (`duckdb-iceberg`).
 *
 * Implements the full `CdcDestinationAdapter` contract including bulk Parquet
 * staging (`prepareStaging`, `loadStagingFromParquet`, `mergeFromStaging`,
 * `cleanupStaging`) so connector backfills (Stripe, Close CRM, PandaDoc, etc.)
 * stream buffered Parquet files straight to S3/GCS and commit atomically via
 * Apache Polaris Iceberg REST — never routing writes through Trino SQL.
 */
import { promises as fs } from "node:fs";
import type { IFlow } from "../../database/workspace-schema";
import { connectionsRepo } from "../../repositories/connections";
import { parseDuckDBIcebergConfig } from "../../databases/drivers/duckdb-iceberg/config";
import { DirectIcebergWriter } from "../../databases/drivers/duckdb-iceberg/iceberg-writer";
import { inferIcebergColumnsFromRows } from "../../databases/drivers/duckdb-iceberg/iceberg-types";
import { loggers } from "../../logging";
import {
  normalizePayloadKeys,
  resolveSourceTimestamp,
  selectLatestChangePerRecord,
  withSyncedAt,
} from "../normalization";
import type { CdcStoredEvent } from "../events";
import type { ConnectorEntitySchema } from "../../connectors/base/BaseConnector";
import type { CdcDestinationAdapter, CdcEntityLayout } from "./registry";

const log = loggers.sync("cdc.adapter.duckdb-iceberg");

export interface DuckDBIcebergAdapterConfig {
  destinationDatabaseId: string;
  workspaceId: string;
  destinationDatabaseName?: string;
  tableDestination: {
    connectionId: string;
    schema: string;
    tableName: string;
  };
}

function buildStagingTableName(
  liveTableName: string,
  flowId: string,
  stagingSuffix?: string,
): string {
  const safeFlow = flowId.replace(/[^a-zA-Z0-9_]/g, "").slice(-8);
  const safeSuffix = stagingSuffix
    ? `_${stagingSuffix.replace(/[^a-zA-Z0-9_]/g, "")}`
    : "";
  return `${liveTableName}_mako_stg_${safeFlow}${safeSuffix}`;
}

function resolveSchemaName(config: DuckDBIcebergAdapterConfig): string {
  return (
    config.tableDestination.schema ||
    config.destinationDatabaseName ||
    "default"
  );
}

export class DuckDBIcebergDestinationAdapter implements CdcDestinationAdapter {
  readonly destinationType = "duckdb-iceberg";
  readonly honoursAbsentColumns = true;

  private writerPromise?: Promise<DirectIcebergWriter>;

  constructor(private readonly config: DuckDBIcebergAdapterConfig) {}

  private async getWriter(): Promise<DirectIcebergWriter> {
    if (!this.writerPromise) {
      this.writerPromise = (async () => {
        const destination = await connectionsRepo.findDatabaseConnectionById(
          this.config.tableDestination.connectionId,
          this.config.workspaceId,
        );
        if (!destination) {
          throw new Error(
            `Iceberg destination connection not found: ${this.config.tableDestination.connectionId}`,
          );
        }
        const parsed = parseDuckDBIcebergConfig(
          destination.connection as unknown as Record<string, unknown>,
        );
        return new DirectIcebergWriter(parsed);
      })();
    }
    return this.writerPromise;
  }

  async ensureLiveTable(_layout: CdcEntityLayout): Promise<void> {
    const writer = await this.getWriter();
    const schema = resolveSchemaName(this.config);
    const res = await writer.ensureSchema(schema);
    if (!res.success) {
      throw new Error(
        res.error || `Failed to ensure Iceberg namespace "${schema}"`,
      );
    }
  }

  async truncateLiveTable(layout: CdcEntityLayout): Promise<void> {
    const writer = await this.getWriter();
    const schema = resolveSchemaName(this.config);
    await writer.truncateTable(schema, layout.tableName);
  }

  async prepareStaging(
    layout: CdcEntityLayout,
    flowId: string,
    options?: { stagingSuffix?: string; strict?: boolean },
  ): Promise<void> {
    const writer = await this.getWriter();
    const schema = resolveSchemaName(this.config);
    const stagingTable = buildStagingTableName(
      layout.tableName,
      flowId,
      options?.stagingSuffix,
    );

    await writer.ensureSchema(schema);
    const dropRes = await writer.dropTable(schema, stagingTable, false);
    if (!dropRes.success && options?.strict) {
      throw new Error(
        dropRes.error ||
          `Failed to reset Iceberg staging table ${schema}.${stagingTable}`,
      );
    }

    const exists = await writer.tableExists(schema, layout.tableName);
    if (exists) {
      const createRes = await writer.createStagingTable({
        primarySchema: schema,
        stagingSchema: schema,
        originalTableName: layout.tableName,
        stagingTableName: stagingTable,
      });
      if (!createRes.success && options?.strict) {
        throw new Error(
          createRes.error ||
            `Failed to create Iceberg staging table ${schema}.${stagingTable}`,
        );
      }
    }
  }

  async loadStagingFromParquet(
    parquetPath: string,
    layout: CdcEntityLayout,
    flowId: string,
    options?: {
      stagingSuffix?: string;
      skipDrop?: boolean;
      skipParquetCleanup?: boolean;
    },
  ): Promise<{ loaded: number }> {
    const writer = await this.getWriter();
    const schema = resolveSchemaName(this.config);
    const stagingTable = buildStagingTableName(
      layout.tableName,
      flowId,
      options?.stagingSuffix,
    );

    try {
      if (!options?.skipDrop) {
        await writer.dropTable(schema, stagingTable, false);
      }
      return await writer.appendLocalParquetFile({
        schemaName: schema,
        tableName: stagingTable,
        parquetPath,
        createIfMissing: true,
      });
    } finally {
      if (!options?.skipParquetCleanup) {
        await fs.rm(parquetPath, { force: true }).catch(() => undefined);
      }
    }
  }

  async mergeFromStaging(
    layout: CdcEntityLayout,
    _flow: Pick<IFlow, "_id" | "deleteMode" | "dataSourceId">,
    flowId: string,
    _entitySchema?: ConnectorEntitySchema,
    options?: { stagingSuffix?: string },
  ): Promise<{ written: number }> {
    const writer = await this.getWriter();
    const schema = resolveSchemaName(this.config);
    const stagingTable = buildStagingTableName(
      layout.tableName,
      flowId,
      options?.stagingSuffix,
    );

    return writer.mergeStagingIntoLive({
      primarySchema: schema,
      stagingSchema: schema,
      liveTableName: layout.tableName,
      stagingTableName: stagingTable,
      keyColumns: layout.keyColumns,
      writeMode: layout.writeMode ?? "append_dedup",
    });
  }

  async cleanupStaging(
    layout: CdcEntityLayout,
    flowId: string,
    options?: { stagingSuffix?: string },
  ): Promise<void> {
    try {
      const writer = await this.getWriter();
      const schema = resolveSchemaName(this.config);
      const stagingTable = buildStagingTableName(
        layout.tableName,
        flowId,
        options?.stagingSuffix,
      );
      await writer.dropTable(schema, stagingTable, false);
    } catch (err) {
      log.warn("Failed to clean up Iceberg staging table", {
        table: layout.tableName,
        flowId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async applyBatch(params: {
    records: Array<Record<string, unknown>>;
    layout: CdcEntityLayout;
    flow: Pick<IFlow, "_id" | "deleteMode" | "dataSourceId">;
    entitySchema?: ConnectorEntitySchema;
  }): Promise<{ written: number }> {
    if (params.records.length === 0) {
      return { written: 0 };
    }

    const writer = await this.getWriter();
    const schema = resolveSchemaName(this.config);
    const syncedAt = new Date();
    const normalized = params.records.map(rec =>
      withSyncedAt(normalizePayloadKeys(rec), syncedAt),
    );

    const exists = await writer.tableExists(schema, params.layout.tableName);
    if (!exists) {
      const cols = inferIcebergColumnsFromRows(normalized);
      const created = await writer.createTable(
        schema,
        params.layout.tableName,
        cols,
        {
          schema,
          ...(params.layout.deleteMode === "soft" ||
          params.flow.deleteMode === "soft"
            ? {
                softDeleteColumns: {
                  isDeleted: "is_deleted",
                  deletedAt: "deleted_at",
                },
              }
            : {}),
        },
      );
      if (!created.success) {
        throw new Error(
          created.error ||
            `Failed to create Iceberg table ${schema}.${params.layout.tableName}`,
        );
      }
    }

    const writeMode = params.layout.writeMode ?? "append_dedup";
    if (writeMode === "append") {
      const res = await writer.insertBatch(
        schema,
        params.layout.tableName,
        normalized,
      );
      if (!res.success) {
        throw new Error(res.error || "Iceberg insertBatch failed");
      }
      return { written: res.rowsWritten };
    }

    const res = await writer.upsertBatch(
      schema,
      params.layout.tableName,
      normalized,
      params.layout.keyColumns,
      { schema, conflictStrategy: "update" },
    );
    if (!res.success) {
      throw new Error(res.error || "Iceberg upsertBatch failed");
    }
    return { written: res.rowsWritten };
  }

  async applyEvents(params: {
    events: CdcStoredEvent[];
    layout: CdcEntityLayout;
    flow: Pick<IFlow, "_id" | "deleteMode" | "dataSourceId">;
    entitySchema?: ConnectorEntitySchema;
  }): Promise<{ applied: number }> {
    if (params.events.length === 0) {
      return { applied: 0 };
    }

    const writer = await this.getWriter();
    const schema = resolveSchemaName(this.config);
    const deleteMode =
      params.layout.deleteMode ?? params.flow.deleteMode ?? "soft";
    const writeMode = params.layout.writeMode ?? "append_dedup";
    const syncedAt = new Date();

    const latestEvents =
      writeMode === "append"
        ? params.events
        : selectLatestChangePerRecord(params.events);

    const upserts: Array<Record<string, unknown>> = [];
    const hardDeleteKeys: Array<Record<string, unknown>> = [];

    for (const event of latestEvents) {
      const payload = normalizePayloadKeys(event.payload ?? {});
      const sourceTs = resolveSourceTimestamp(
        payload,
        new Date(event.sourceTs),
      );
      if (event.operation === "delete") {
        if (deleteMode === "hard" && writeMode !== "append") {
          const filter: Record<string, unknown> = {};
          for (const keyCol of params.layout.keyColumns) {
            filter[keyCol] =
              payload[keyCol] ?? (keyCol === "id" ? event.recordId : undefined);
          }
          hardDeleteKeys.push(filter);
        } else {
          const tombstone: Record<string, unknown> = {
            ...payload,
            [params.layout.keyColumns[0] || "id"]: event.recordId,
            is_deleted: true,
            deleted_at: sourceTs.toISOString(),
            _mako_source_ts: sourceTs.toISOString(),
            _mako_ingest_seq: Number(event.ingestSeq),
          };
          upserts.push(withSyncedAt(tombstone, syncedAt));
        }
      } else {
        const row: Record<string, unknown> = {
          ...payload,
          [params.layout.keyColumns[0] || "id"]:
            payload[params.layout.keyColumns[0] || "id"] ?? event.recordId,
          _mako_source_ts: sourceTs.toISOString(),
          _mako_ingest_seq: Number(event.ingestSeq),
        };
        if (deleteMode === "soft") {
          row.is_deleted = false;
          row.deleted_at = null;
        }
        upserts.push(withSyncedAt(row, syncedAt));
      }
    }

    if (upserts.length > 0) {
      await this.applyBatch({
        records: upserts,
        layout: params.layout,
        flow: params.flow,
        entitySchema: params.entitySchema,
      });
    }

    for (const filter of hardDeleteKeys) {
      const res = await writer.deleteBatch(
        schema,
        params.layout.tableName,
        filter,
      );
      if (!res.success) {
        throw new Error(res.error || "Iceberg deleteBatch failed");
      }
    }

    return { applied: params.events.length };
  }
}
