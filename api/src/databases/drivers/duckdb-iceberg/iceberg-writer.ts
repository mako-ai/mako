/**
 * Direct Apache Polaris Iceberg v2 EL writer.
 *
 * Writes ZSTD Parquet files with exact Iceberg `FIELD_IDS` directly to S3
 * (Hetzner fsn1, MinIO, R2, AWS) or GCS and commits Avro manifests + manifest
 * lists atomically via Apache Polaris Iceberg REST API — never routing writes
 * through Trino SQL.
 */
import { randomInt, randomUUID } from "node:crypto";
import type {
  BatchWriteResult,
  ColumnDefinition,
  InsertOptions,
  UpsertOptions,
} from "../../driver";
import { loggers } from "../../../logging";
import {
  parseIcebergManifest,
  parseIcebergManifestList,
  writeIcebergManifestFile,
  writeIcebergManifestListFile,
  type IcebergManifestEntryInput,
  type IcebergManifestListEntry,
  type ParsedManifestEntry,
} from "./avro-writer";
import {
  redactConfigSecrets,
  type DuckDBIcebergConnectionConfig,
} from "./config";
import {
  columnsToIcebergSchema,
  decodeIcebergSingleValue,
  getCurrentIcebergSchema,
  inferIcebergColumnsFromRows,
  sqlTypeToIcebergPrimitive,
  type IcebergDataFileMetrics,
  type IcebergSchema,
  type IcebergStructField,
  type IcebergTableMetadata,
} from "./iceberg-types";
import {
  createObjectStorageClient,
  type ObjectStorageClient,
} from "./object-storage";
import {
  alignParquetFileToIcebergSchema,
  deleteFromIcebergParquet,
  inspectLocalParquetSchema,
  mergeIntoIcebergParquet,
  writeRowsToIcebergParquet,
} from "./parquet-writer";
import {
  PolarisConflictError,
  PolarisRestClient,
  type IcebergTableRequirement,
  type IcebergTableUpdate,
  type PolarisLoadTableResponse,
} from "./polaris-client";

const log = loggers.db("iceberg-writer");
const MAX_COMMIT_RETRIES = 4;

export interface IcebergWriterDeps {
  polarisClient?: PolarisRestClient;
  storageFactory?: (
    catalogConfig?: Record<string, string>,
  ) => ObjectStorageClient;
}

function generateSnapshotId(parentSnapshotId?: number): number {
  let id = Date.now() * 1000 + randomInt(0, 1000);
  if (parentSnapshotId !== undefined && id === parentSnapshotId) {
    id += 1;
  }
  return id;
}

function trimTrailingSlash(uri: string): string {
  return uri.replace(/\/+$/, "");
}

function getCurrentSnapshot(metadata: IcebergTableMetadata) {
  const currentId = metadata["current-snapshot-id"];
  if (currentId === undefined || currentId === null || currentId < 0) {
    return undefined;
  }
  return metadata.snapshots?.find(s => s["snapshot-id"] === currentId);
}

/**
 * Compare two decoded Iceberg values (same type). Returns <0, 0, >0 or undefined
 * if incomparable.
 */
function compareIcebergValues(a: unknown, b: unknown): number | undefined {
  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b ? 0 : a ? 1 : -1;
  }
  return undefined;
}

function coerceKeyValueForBound(
  raw: unknown,
  icebergType: IcebergStructField["type"],
): string | number | bigint | boolean | undefined {
  if (raw === null || raw === undefined || typeof icebergType !== "string") {
    return undefined;
  }
  const t = icebergType.toLowerCase();
  if (t === "boolean") {
    return typeof raw === "boolean"
      ? raw
      : String(raw).toLowerCase() === "true";
  }
  if (t === "int") {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : undefined;
  }
  if (t === "long") {
    if (typeof raw === "bigint") return raw;
    const n = Number(raw);
    return Number.isFinite(n) ? BigInt(Math.trunc(n)) : undefined;
  }
  if (t === "float" || t === "double") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  if (t === "date") {
    const d = raw instanceof Date ? raw : new Date(String(raw));
    return Number.isNaN(d.getTime())
      ? undefined
      : Math.floor(d.getTime() / 86_400_000);
  }
  if (t === "timestamp" || t === "timestamptz") {
    const ms =
      raw instanceof Date
        ? raw.getTime()
        : typeof raw === "number"
          ? raw > 1e12
            ? raw
            : raw * 1000
          : Date.parse(String(raw));
    return Number.isNaN(ms) ? undefined : BigInt(ms) * 1000n;
  }
  return String(raw);
}

/**
 * Determine whether an existing data file's min/max bounds could possibly
 * overlap with a set of incoming key values. Conservative: returns `true`
 * whenever bounds are missing or incomparable.
 */
function dataFileMayOverlapKeys(
  dataFile: IcebergDataFileMetrics,
  schema: IcebergSchema,
  keyValuesByColumn: Map<string, unknown[]>,
): boolean {
  for (const [colName, rawValues] of keyValuesByColumn.entries()) {
    if (rawValues.length === 0) continue;
    const field = schema.fields.find(
      f => f.name === colName || f.name.toLowerCase() === colName.toLowerCase(),
    );
    if (!field) continue;

    const lbBytes = dataFile.lowerBounds.get(field.id);
    const ubBytes = dataFile.upperBounds.get(field.id);
    if (!lbBytes || !ubBytes) continue;

    const lb = decodeIcebergSingleValue(lbBytes, field.type);
    const ub = decodeIcebergSingleValue(ubBytes, field.type);
    if (lb === undefined || ub === undefined) continue;

    let anyInRange = false;
    for (const raw of rawValues) {
      if (raw === null || raw === undefined) {
        // NULL key could match if file has nulls
        anyInRange = true;
        break;
      }
      const coerced = coerceKeyValueForBound(raw, field.type);
      if (coerced === undefined) {
        anyInRange = true;
        break;
      }
      const cmpLow = compareIcebergValues(coerced, lb);
      const cmpHigh = compareIcebergValues(coerced, ub);
      if (
        cmpLow === undefined ||
        cmpHigh === undefined ||
        (cmpLow >= 0 && cmpHigh <= 0)
      ) {
        anyInRange = true;
        break;
      }
    }
    if (!anyInRange) {
      return false;
    }
  }
  return true;
}

export class DirectIcebergWriter {
  private readonly polaris: PolarisRestClient;
  private readonly storageFactory: (
    catalogConfig?: Record<string, string>,
  ) => ObjectStorageClient;

  constructor(
    private readonly config: DuckDBIcebergConnectionConfig,
    deps: IcebergWriterDeps = {},
  ) {
    this.polaris = deps.polarisClient ?? new PolarisRestClient(config);
    this.storageFactory =
      deps.storageFactory ??
      (catalogConfig => createObjectStorageClient(config, { catalogConfig }));
  }

  private async getStorage(
    tableConfig?: Record<string, string>,
  ): Promise<ObjectStorageClient> {
    const { storageConfig } = await this.polaris.getCatalogConfig();
    return this.storageFactory({
      ...storageConfig,
      ...(tableConfig ?? {}),
    });
  }

  async ensureSchema(
    schemaName: string,
  ): Promise<{ success: boolean; created?: boolean; error?: string }> {
    try {
      const res = await this.polaris.ensureNamespace(schemaName);
      return { success: true, created: res.created };
    } catch (error) {
      return {
        success: false,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  async tableExists(schemaName: string, tableName: string): Promise<boolean> {
    const loaded = await this.polaris.loadTable(schemaName, tableName);
    return loaded !== null;
  }

  async createTable(
    schemaName: string,
    tableName: string,
    columns: ColumnDefinition[],
    options?: InsertOptions,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      await this.polaris.ensureNamespace(schemaName);
      const finalCols = [...columns];
      if (options?.softDeleteColumns) {
        const lower = new Set(finalCols.map(c => c.name.toLowerCase()));
        if (!lower.has(options.softDeleteColumns.isDeleted.toLowerCase())) {
          finalCols.push({
            name: options.softDeleteColumns.isDeleted,
            type: "BOOLEAN",
            nullable: true,
          });
        }
        if (!lower.has(options.softDeleteColumns.deletedAt.toLowerCase())) {
          finalCols.push({
            name: options.softDeleteColumns.deletedAt,
            type: "TIMESTAMPTZ",
            nullable: true,
          });
        }
      }

      const schema = columnsToIcebergSchema(finalCols, 0);
      try {
        await this.polaris.createTable({
          namespace: schemaName,
          tableName,
          schema,
        });
      } catch (err) {
        if (err instanceof PolarisConflictError) {
          return { success: true };
        }
        throw err;
      }
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  async dropTable(
    schemaName: string,
    tableName: string,
    purge = false,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      await this.polaris.dropTable(schemaName, tableName, purge);
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  /**
   * Additive Iceberg v2 schema evolution: adds any columns present in
   * `newColumns` that do not yet exist in the table's current schema,
   * assigning monotonically increasing `field-id`s and committing atomically
   * via Polaris REST.
   */
  async evolveSchemaIfNeeded(
    schemaName: string,
    tableName: string,
    newColumns: Array<{ name: string; type: string }>,
  ): Promise<PolarisLoadTableResponse> {
    for (let attempt = 1; attempt <= MAX_COMMIT_RETRIES; attempt++) {
      const loaded = await this.polaris.loadTable(schemaName, tableName);
      if (!loaded) {
        throw new Error(`Iceberg table ${schemaName}.${tableName} not found`);
      }

      const currentSchema = getCurrentIcebergSchema(loaded.metadata);
      const existingLower = new Set(
        currentSchema.fields.map(f => f.name.toLowerCase()),
      );

      const missing = newColumns.filter(
        c => !existingLower.has(c.name.toLowerCase()),
      );
      if (missing.length === 0) {
        return loaded;
      }

      let nextColId = Math.max(
        loaded.metadata["last-column-id"] ?? 0,
        ...currentSchema.fields.map(f => f.id),
      );
      const addedFields: IcebergStructField[] = missing.map(c => {
        nextColId += 1;
        return {
          id: nextColId,
          name: c.name,
          required: false,
          type: sqlTypeToIcebergPrimitive(c.type),
        };
      });

      const nextSchemaId =
        Math.max(...loaded.metadata.schemas.map(s => s["schema-id"]), 0) + 1;
      const evolvedSchema: IcebergSchema = {
        type: "struct",
        "schema-id": nextSchemaId,
        fields: [...currentSchema.fields, ...addedFields],
      };

      const requirements: IcebergTableRequirement[] = [
        { type: "assert-table-uuid", uuid: loaded.metadata["table-uuid"] },
        {
          type: "assert-current-schema-id",
          "current-schema-id": currentSchema["schema-id"],
        },
        {
          type: "assert-last-assigned-field-id",
          "last-assigned-field-id": loaded.metadata["last-column-id"],
        },
      ];
      const updates: IcebergTableUpdate[] = [
        {
          action: "add-schema",
          schema: evolvedSchema,
          "last-column-id": nextColId,
        },
        { action: "set-current-schema", "schema-id": nextSchemaId },
      ];

      try {
        const committed = await this.polaris.commitTable({
          namespace: schemaName,
          tableName,
          requirements,
          updates,
        });
        return {
          "metadata-location": committed["metadata-location"],
          metadata: committed.metadata,
          config: loaded.config,
        };
      } catch (err) {
        if (
          err instanceof PolarisConflictError &&
          attempt < MAX_COMMIT_RETRIES
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new Error(
      `Failed to evolve schema for ${schemaName}.${tableName} after ${MAX_COMMIT_RETRIES} conflicts`,
    );
  }

  async addMissingColumns(
    schemaName: string,
    tableName: string,
    rows: Record<string, unknown>[],
  ): Promise<void> {
    if (rows.length === 0) return;
    const inferred = inferIcebergColumnsFromRows(rows);
    await this.evolveSchemaIfNeeded(schemaName, tableName, inferred);
  }

  /**
   * Read the active manifest list entries and active data files from a table's
   * current snapshot.
   */
  private async readActiveSnapshotState(
    metadata: IcebergTableMetadata,
    storage: ObjectStorageClient,
  ): Promise<{
    manifestListEntries: IcebergManifestListEntry[];
    activeEntriesByManifest: Map<string, ParsedManifestEntry[]>;
  }> {
    const currentSnap = getCurrentSnapshot(metadata);
    if (!currentSnap || !currentSnap["manifest-list"]) {
      return {
        manifestListEntries: [],
        activeEntriesByManifest: new Map(),
      };
    }

    const mlBytes = await storage.getObject(currentSnap["manifest-list"]);
    const manifestListEntries = parseIcebergManifestList(mlBytes);
    const activeEntriesByManifest = new Map<string, ParsedManifestEntry[]>();

    for (const mEntry of manifestListEntries) {
      if (mEntry.content !== 0) continue; // skip delete manifests
      const mBytes = await storage.getObject(mEntry.manifestPath);
      const entries = parseIcebergManifest(mBytes).filter(e => e.status !== 2);
      activeEntriesByManifest.set(mEntry.manifestPath, entries);
    }

    return { manifestListEntries, activeEntriesByManifest };
  }

  /**
   * Commit a new Iceberg v2 snapshot (append or overwrite) with optimistic
   * concurrency retry.
   */
  private async commitSnapshot(params: {
    schemaName: string;
    tableName: string;
    operation: "append" | "overwrite";
    addedFiles: IcebergDataFileMetrics[];
    keepManifests?: IcebergManifestListEntry[];
    /** If set, replaces the entire table's manifest list (ignoring parent manifests). */
    replaceAll?: boolean;
    deletedFilesCount?: number;
    deletedRowsCount?: number;
    preloaded?: PolarisLoadTableResponse;
  }): Promise<IcebergTableMetadata> {
    let loaded = params.preloaded;

    for (let attempt = 1; attempt <= MAX_COMMIT_RETRIES; attempt++) {
      if (!loaded || attempt > 1) {
        const refreshed = await this.polaris.loadTable(
          params.schemaName,
          params.tableName,
        );
        if (!refreshed) {
          throw new Error(
            `Iceberg table ${params.schemaName}.${params.tableName} not found`,
          );
        }
        loaded = refreshed;
      }

      const meta = loaded.metadata;
      const schema = getCurrentIcebergSchema(meta);
      const storage = await this.getStorage(loaded.config);
      const location = trimTrailingSlash(meta.location);
      const parentSnap = getCurrentSnapshot(meta);
      const parentSnapshotId = parentSnap?.["snapshot-id"];
      const snapshotId = generateSnapshotId(parentSnapshotId);
      const sequenceNumber = (meta["last-sequence-number"] ?? 0) + 1;
      const nowMs = Date.now();

      // Determine which existing manifests to retain
      let retainedManifests: IcebergManifestListEntry[];
      if (params.replaceAll) {
        retainedManifests = params.keepManifests ?? [];
      } else if (params.keepManifests !== undefined) {
        retainedManifests = params.keepManifests;
      } else if (parentSnap?.["manifest-list"]) {
        const parentMlBytes = await storage.getObject(
          parentSnap["manifest-list"],
        );
        retainedManifests = parseIcebergManifestList(parentMlBytes);
      } else {
        retainedManifests = [];
      }

      const manifestListEntries: IcebergManifestListEntry[] = [
        ...retainedManifests,
      ];

      let addedRecords = 0;
      let addedFilesSize = 0;

      if (params.addedFiles.length > 0) {
        const entries: IcebergManifestEntryInput[] = params.addedFiles.map(
          df => {
            addedRecords += df.recordCount;
            addedFilesSize += df.fileSizeInBytes;
            return {
              status: 1, // ADDED
              snapshotId,
              sequenceNumber,
              fileSequenceNumber: sequenceNumber,
              dataFile: df,
            };
          },
        );

        const manifestBytes = writeIcebergManifestFile({
          schema,
          entries,
          partitionSpecId: meta["default-spec-id"] ?? 0,
        });
        const manifestPath = `${location}/metadata/${randomUUID()}-m0.avro`;
        await storage.putObject(
          manifestPath,
          manifestBytes,
          "application/octet-stream",
        );

        manifestListEntries.push({
          manifestPath,
          manifestLength: manifestBytes.byteLength,
          partitionSpecId: meta["default-spec-id"] ?? 0,
          content: 0, // DATA
          sequenceNumber,
          minSequenceNumber: sequenceNumber,
          addedSnapshotId: snapshotId,
          addedFilesCount: entries.length,
          existingFilesCount: 0,
          deletedFilesCount: 0,
          addedRowsCount: addedRecords,
          existingRowsCount: 0,
          deletedRowsCount: 0,
        });
      }

      const manifestListBytes = writeIcebergManifestListFile({
        snapshotId,
        parentSnapshotId,
        sequenceNumber,
        manifests: manifestListEntries,
      });
      const manifestListPath = `${location}/metadata/snap-${snapshotId}-1-${randomUUID()}.avro`;
      await storage.putObject(
        manifestListPath,
        manifestListBytes,
        "application/octet-stream",
      );

      // Compute summary totals
      let totalDataFiles = 0;
      let totalRecords = 0;
      for (const m of manifestListEntries) {
        totalDataFiles += m.addedFilesCount + m.existingFilesCount;
        totalRecords += m.addedRowsCount + m.existingRowsCount;
      }

      const summary: Record<string, string> = {
        operation: params.operation,
        "added-data-files": String(params.addedFiles.length),
        "added-records": String(addedRecords),
        "added-files-size": String(addedFilesSize),
        "total-data-files": String(totalDataFiles),
        "total-records": String(totalRecords),
      };
      if (params.deletedFilesCount) {
        summary["deleted-data-files"] = String(params.deletedFilesCount);
      }
      if (params.deletedRowsCount) {
        summary["deleted-records"] = String(params.deletedRowsCount);
      }

      const snapshotObj: Record<string, unknown> = {
        "snapshot-id": snapshotId,
        ...(parentSnapshotId !== undefined
          ? { "parent-snapshot-id": parentSnapshotId }
          : {}),
        "sequence-number": sequenceNumber,
        "timestamp-ms": nowMs,
        "manifest-list": manifestListPath,
        summary,
        "schema-id": schema["schema-id"],
      };

      const requirements: IcebergTableRequirement[] = [
        { type: "assert-table-uuid", uuid: meta["table-uuid"] },
        {
          type: "assert-ref-snapshot-id",
          ref: "main",
          "snapshot-id": parentSnapshotId ?? null,
        },
      ];
      const updates: IcebergTableUpdate[] = [
        { action: "add-snapshot", snapshot: snapshotObj },
        {
          action: "set-snapshot-ref",
          "ref-name": "main",
          type: "branch",
          "snapshot-id": snapshotId,
        },
      ];

      try {
        const committed = await this.polaris.commitTable({
          namespace: params.schemaName,
          tableName: params.tableName,
          requirements,
          updates,
        });
        return committed.metadata;
      } catch (err) {
        if (
          err instanceof PolarisConflictError &&
          attempt < MAX_COMMIT_RETRIES
        ) {
          log.warn("Polaris snapshot commit conflict (409), retrying", {
            schema: params.schemaName,
            table: params.tableName,
            attempt,
          });
          loaded = undefined;
          continue;
        }
        throw err;
      }
    }

    throw new Error(
      `Failed to commit snapshot to ${params.schemaName}.${params.tableName} after ${MAX_COMMIT_RETRIES} conflicts`,
    );
  }

  /**
   * Append an in-memory batch of rows as a single ZSTD Parquet file with
   * Iceberg `FIELD_IDS` and commit atomically via Polaris REST.
   */
  async insertBatch(
    schemaName: string,
    tableName: string,
    rows: Record<string, unknown>[],
  ): Promise<BatchWriteResult> {
    if (rows.length === 0) {
      return { success: true, rowsWritten: 0 };
    }
    try {
      const inferred = inferIcebergColumnsFromRows(rows);
      const loaded = await this.evolveSchemaIfNeeded(
        schemaName,
        tableName,
        inferred,
      );
      const schema = getCurrentIcebergSchema(loaded.metadata);
      const storage = await this.getStorage(loaded.config);
      const location = trimTrailingSlash(loaded.metadata.location);

      const written = await writeRowsToIcebergParquet({ rows, schema });
      const dataFilePath = `${location}/data/${randomUUID()}.parquet`;
      await storage.putObject(
        dataFilePath,
        written.bytes,
        "application/octet-stream",
      );

      await this.commitSnapshot({
        schemaName,
        tableName,
        operation: "append",
        addedFiles: [{ ...written.metrics, filePath: dataFilePath }],
        preloaded: loaded,
      });

      return { success: true, rowsWritten: written.metrics.recordCount };
    } catch (error) {
      return {
        success: false,
        rowsWritten: 0,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  /**
   * Append an already-built local Parquet file (e.g. from Mako's
   * `buildParquetFromBatches`) to an Iceberg table after aligning its schema
   * and tagging exact Iceberg `FIELD_IDS` with ZSTD compression.
   */
  async appendLocalParquetFile(params: {
    schemaName: string;
    tableName: string;
    parquetPath: string;
    createIfMissing?: boolean;
  }): Promise<{ loaded: number }> {
    const parquetCols = await inspectLocalParquetSchema(params.parquetPath);
    if (parquetCols.length === 0) {
      return { loaded: 0 };
    }

    const table = await this.polaris.loadTable(
      params.schemaName,
      params.tableName,
    );
    if (!table) {
      if (!params.createIfMissing) {
        throw new Error(
          `Iceberg table ${params.schemaName}.${params.tableName} does not exist`,
        );
      }
      const created = await this.createTable(
        params.schemaName,
        params.tableName,
        parquetCols.map(c => ({ name: c.name, type: c.type, nullable: true })),
      );
      if (!created.success) {
        throw new Error(created.error || "Failed to create Iceberg table");
      }
    }

    const loaded = await this.evolveSchemaIfNeeded(
      params.schemaName,
      params.tableName,
      parquetCols,
    );
    const schema = getCurrentIcebergSchema(loaded.metadata);
    const storage = await this.getStorage(loaded.config);
    const location = trimTrailingSlash(loaded.metadata.location);

    const aligned = await alignParquetFileToIcebergSchema({
      sourceParquetPath: params.parquetPath,
      schema,
    });
    if (aligned.metrics.recordCount === 0) {
      return { loaded: 0 };
    }

    const dataFilePath = `${location}/data/${randomUUID()}.parquet`;
    await storage.putObject(
      dataFilePath,
      aligned.bytes,
      "application/octet-stream",
    );

    await this.commitSnapshot({
      schemaName: params.schemaName,
      tableName: params.tableName,
      operation: "append",
      addedFiles: [{ ...aligned.metrics, filePath: dataFilePath }],
      preloaded: loaded,
    });

    return { loaded: aligned.metrics.recordCount };
  }

  /**
   * Copy-on-Write (CoW) upsert by `keyColumns` using DuckDB + file-level
   * min/max bound pruning. Untouched data files stay in place with zero rewrite.
   */
  async upsertBatch(
    schemaName: string,
    tableName: string,
    rows: Record<string, unknown>[],
    keyColumns: string[],
    options?: UpsertOptions,
  ): Promise<BatchWriteResult> {
    if (rows.length === 0) {
      return { success: true, rowsWritten: 0 };
    }
    if (keyColumns.length === 0) {
      return {
        success: false,
        rowsWritten: 0,
        error: "Key columns required for upsert",
      };
    }

    try {
      const inferred = inferIcebergColumnsFromRows(rows);
      const loaded = await this.evolveSchemaIfNeeded(
        schemaName,
        tableName,
        inferred,
      );
      const meta = loaded.metadata;
      const schema = getCurrentIcebergSchema(meta);
      const storage = await this.getStorage(loaded.config);
      const location = trimTrailingSlash(meta.location);

      const { manifestListEntries, activeEntriesByManifest } =
        await this.readActiveSnapshotState(meta, storage);

      // Build incoming key value sets for file-level bound pruning
      const keyValuesByColumn = new Map<string, unknown[]>();
      for (const k of keyColumns) {
        keyValuesByColumn.set(
          k,
          rows.map(r => r[k]),
        );
      }

      const untouchedManifests: IcebergManifestListEntry[] = [];
      const preservedDataFiles: IcebergDataFileMetrics[] = [];
      const overlappingDataFiles: IcebergDataFileMetrics[] = [];

      for (const mEntry of manifestListEntries) {
        const entries = activeEntriesByManifest.get(mEntry.manifestPath) ?? [];
        const overlappingInManifest: IcebergDataFileMetrics[] = [];
        const untouchedInManifest: IcebergDataFileMetrics[] = [];

        for (const e of entries) {
          if (dataFileMayOverlapKeys(e.dataFile, schema, keyValuesByColumn)) {
            overlappingInManifest.push(e.dataFile);
          } else {
            untouchedInManifest.push(e.dataFile);
          }
        }

        if (overlappingInManifest.length === 0) {
          untouchedManifests.push(mEntry);
        } else {
          overlappingDataFiles.push(...overlappingInManifest);
          preservedDataFiles.push(...untouchedInManifest);
        }
      }

      // Download only overlapping existing Parquet files
      const existingBuffers: Uint8Array[] = [];
      let deletedRowsCount = 0;
      for (const df of overlappingDataFiles) {
        existingBuffers.push(await storage.getObject(df.filePath));
        deletedRowsCount += df.recordCount;
      }

      const merged = await mergeIntoIcebergParquet({
        existingParquetFiles: existingBuffers,
        incomingRows: rows,
        schema,
        keyColumns,
        conflictStrategy: options?.conflictStrategy ?? "update",
      });

      const mergedPath = `${location}/data/${randomUUID()}.parquet`;
      await storage.putObject(
        mergedPath,
        merged.bytes,
        "application/octet-stream",
      );

      const addedFiles: IcebergDataFileMetrics[] = [
        ...preservedDataFiles,
        { ...merged.metrics, filePath: mergedPath },
      ];

      await this.commitSnapshot({
        schemaName,
        tableName,
        operation: overlappingDataFiles.length > 0 ? "overwrite" : "append",
        addedFiles,
        keepManifests: untouchedManifests,
        replaceAll: overlappingDataFiles.length > 0,
        deletedFilesCount: overlappingDataFiles.length,
        deletedRowsCount,
        preloaded: loaded,
      });

      return { success: true, rowsWritten: rows.length };
    } catch (error) {
      return {
        success: false,
        rowsWritten: 0,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  /**
   * Copy-on-Write (CoW) delete matching `keyFilters` (AND'd equality) with
   * file-level min/max bound pruning.
   */
  async deleteBatch(
    schemaName: string,
    tableName: string,
    keyFilters: Record<string, unknown>,
  ): Promise<BatchWriteResult> {
    const filterEntries = Object.entries(keyFilters);
    if (filterEntries.length === 0) {
      return { success: true, rowsWritten: 0 };
    }

    try {
      const loaded = await this.polaris.loadTable(schemaName, tableName);
      if (!loaded) {
        return { success: true, rowsWritten: 0 };
      }

      const meta = loaded.metadata;
      const schema = getCurrentIcebergSchema(meta);
      const storage = await this.getStorage(loaded.config);
      const location = trimTrailingSlash(meta.location);

      const { manifestListEntries, activeEntriesByManifest } =
        await this.readActiveSnapshotState(meta, storage);

      const keyValuesByColumn = new Map<string, unknown[]>();
      for (const [k, v] of filterEntries) {
        keyValuesByColumn.set(k, [v]);
      }

      const untouchedManifests: IcebergManifestListEntry[] = [];
      const preservedDataFiles: IcebergDataFileMetrics[] = [];
      const overlappingDataFiles: IcebergDataFileMetrics[] = [];

      for (const mEntry of manifestListEntries) {
        const entries = activeEntriesByManifest.get(mEntry.manifestPath) ?? [];
        const overlappingInManifest: IcebergDataFileMetrics[] = [];
        const untouchedInManifest: IcebergDataFileMetrics[] = [];

        for (const e of entries) {
          if (dataFileMayOverlapKeys(e.dataFile, schema, keyValuesByColumn)) {
            overlappingInManifest.push(e.dataFile);
          } else {
            untouchedInManifest.push(e.dataFile);
          }
        }

        if (overlappingInManifest.length === 0) {
          untouchedManifests.push(mEntry);
        } else {
          overlappingDataFiles.push(...overlappingInManifest);
          preservedDataFiles.push(...untouchedInManifest);
        }
      }

      if (overlappingDataFiles.length === 0) {
        return { success: true, rowsWritten: 0 };
      }

      const existingBuffers: Uint8Array[] = [];
      let totalOldRows = 0;
      for (const df of overlappingDataFiles) {
        existingBuffers.push(await storage.getObject(df.filePath));
        totalOldRows += df.recordCount;
      }

      const { file, deletedRows } = await deleteFromIcebergParquet({
        existingParquetFiles: existingBuffers,
        schema,
        keyFilters,
      });

      if (deletedRows === 0) {
        return { success: true, rowsWritten: 0 };
      }

      const addedFiles: IcebergDataFileMetrics[] = [...preservedDataFiles];
      if (file.metrics.recordCount > 0) {
        const newPath = `${location}/data/${randomUUID()}.parquet`;
        await storage.putObject(
          newPath,
          file.bytes,
          "application/octet-stream",
        );
        addedFiles.push({ ...file.metrics, filePath: newPath });
      }

      await this.commitSnapshot({
        schemaName,
        tableName,
        operation: "overwrite",
        addedFiles,
        keepManifests: untouchedManifests,
        replaceAll: true,
        deletedFilesCount: overlappingDataFiles.length,
        deletedRowsCount: totalOldRows,
        preloaded: loaded,
      });

      return { success: true, rowsWritten: deletedRows };
    } catch (error) {
      return {
        success: false,
        rowsWritten: 0,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  /**
   * Instant atomic truncate: commits an `overwrite` snapshot with zero data
   * files. No-op if the table does not exist.
   */
  async truncateTable(schemaName: string, tableName: string): Promise<void> {
    const loaded = await this.polaris.loadTable(schemaName, tableName);
    if (!loaded) return;
    await this.commitSnapshot({
      schemaName,
      tableName,
      operation: "overwrite",
      addedFiles: [],
      keepManifests: [],
      replaceAll: true,
      preloaded: loaded,
    });
  }

  /**
   * Create a staging Iceberg table copying the schema of `originalTableName`.
   */
  async createStagingTable(params: {
    primarySchema: string;
    stagingSchema: string;
    originalTableName: string;
    stagingTableName: string;
  }): Promise<{ success: boolean; error?: string }> {
    try {
      const orig = await this.polaris.loadTable(
        params.primarySchema,
        params.originalTableName,
      );
      if (!orig) {
        return { success: true };
      }
      const origSchema = getCurrentIcebergSchema(orig.metadata);
      await this.polaris.ensureNamespace(params.stagingSchema);
      await this.polaris.dropTable(
        params.stagingSchema,
        params.stagingTableName,
        false,
      );
      await this.polaris.createTable({
        namespace: params.stagingSchema,
        tableName: params.stagingTableName,
        schema: {
          ...origSchema,
          "schema-id": 0,
        },
      });
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  /**
   * Atomic zero-copy staging swap: commits staging table's data files onto
   * the live table as a single `overwrite` snapshot (evolving live schema if
   * staging gained new columns), or creates the live table if absent.
   */
  async swapStagingTable(params: {
    primarySchema: string;
    stagingSchema: string;
    originalTableName: string;
    stagingTableName: string;
  }): Promise<{ success: boolean; error?: string }> {
    try {
      const staging = await this.polaris.loadTable(
        params.stagingSchema,
        params.stagingTableName,
      );
      if (!staging) {
        return {
          success: false,
          error: `Staging table ${params.stagingSchema}.${params.stagingTableName} not found`,
        };
      }

      const stagingSchema = getCurrentIcebergSchema(staging.metadata);
      const stagingStorage = await this.getStorage(staging.config);
      const { activeEntriesByManifest } = await this.readActiveSnapshotState(
        staging.metadata,
        stagingStorage,
      );
      const stagingDataFiles: IcebergDataFileMetrics[] = [];
      for (const entries of activeEntriesByManifest.values()) {
        for (const e of entries) {
          stagingDataFiles.push(e.dataFile);
        }
      }

      // Ensure live table exists with at least all staging columns
      let live = await this.polaris.loadTable(
        params.primarySchema,
        params.originalTableName,
      );
      if (!live) {
        await this.polaris.ensureNamespace(params.primarySchema);
        live = await this.polaris.createTable({
          namespace: params.primarySchema,
          tableName: params.originalTableName,
          schema: { ...stagingSchema, "schema-id": 0 },
        });
      } else {
        live = await this.evolveSchemaIfNeeded(
          params.primarySchema,
          params.originalTableName,
          stagingSchema.fields.map(f => ({
            name: f.name,
            type: typeof f.type === "string" ? f.type : "string",
          })),
        );
      }

      // Note: staging Parquet files already have field_ids matching stagingSchema.
      // If live table had pre-existing field_ids that differ from staging's,
      // re-tag or if they match (normal case when staging was cloned from live
      // or live was just created from staging), commit directly with zero copy!
      const liveSchema = getCurrentIcebergSchema(live.metadata);
      const idsMatch = stagingSchema.fields.every(sf => {
        const lf = liveSchema.fields.find(
          f => f.name.toLowerCase() === sf.name.toLowerCase(),
        );
        return lf && lf.id === sf.id;
      });

      let filesToCommit = stagingDataFiles;
      if (!idsMatch && stagingDataFiles.length > 0) {
        // Re-align field IDs in DuckDB (fast local rewrite)
        const liveStorage = await this.getStorage(live.config);
        const liveLocation = trimTrailingSlash(live.metadata.location);
        const buffers: Uint8Array[] = [];
        for (const df of stagingDataFiles) {
          buffers.push(await stagingStorage.getObject(df.filePath));
        }
        const rewritten = await mergeIntoIcebergParquet({
          existingParquetFiles: [],
          incomingParquetFiles: buffers,
          schema: liveSchema,
          keyColumns: [liveSchema.fields[0].name],
          conflictStrategy: "replace",
        });
        const newPath = `${liveLocation}/data/${randomUUID()}.parquet`;
        await liveStorage.putObject(
          newPath,
          rewritten.bytes,
          "application/octet-stream",
        );
        filesToCommit = [{ ...rewritten.metrics, filePath: newPath }];
      }

      await this.commitSnapshot({
        schemaName: params.primarySchema,
        tableName: params.originalTableName,
        operation: "overwrite",
        addedFiles: filesToCommit,
        keepManifests: [],
        replaceAll: true,
        preloaded: live,
      });

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: redactConfigSecrets(
          error instanceof Error ? error.message : String(error),
          this.config,
        ),
      };
    }
  }

  /**
   * Merge a staging Iceberg table into a live Iceberg table according to
   * Mako's CDC writeMode (`overwrite` | `append` | `append_dedup`).
   */
  async mergeStagingIntoLive(params: {
    primarySchema: string;
    stagingSchema: string;
    liveTableName: string;
    stagingTableName: string;
    keyColumns: string[];
    writeMode: "append_dedup" | "append" | "overwrite";
  }): Promise<{ written: number }> {
    const staging = await this.polaris.loadTable(
      params.stagingSchema,
      params.stagingTableName,
    );
    if (!staging) {
      return { written: 0 };
    }

    const stagingSchema = getCurrentIcebergSchema(staging.metadata);
    const stagingStorage = await this.getStorage(staging.config);
    const { activeEntriesByManifest: stagingManifests } =
      await this.readActiveSnapshotState(staging.metadata, stagingStorage);

    const stagingDataFiles: IcebergDataFileMetrics[] = [];
    let stagedRowCount = 0;
    for (const entries of stagingManifests.values()) {
      for (const e of entries) {
        stagingDataFiles.push(e.dataFile);
        stagedRowCount += e.dataFile.recordCount;
      }
    }

    if (stagingDataFiles.length === 0 || stagedRowCount === 0) {
      return { written: 0 };
    }

    if (params.writeMode === "overwrite") {
      const swapped = await this.swapStagingTable({
        primarySchema: params.primarySchema,
        stagingSchema: params.stagingSchema,
        originalTableName: params.liveTableName,
        stagingTableName: params.stagingTableName,
      });
      if (!swapped.success) {
        throw new Error(
          swapped.error || "Failed to swap Iceberg staging table",
        );
      }
      return { written: stagedRowCount };
    }

    // Ensure live table exists and has evolved schema
    let live = await this.polaris.loadTable(
      params.primarySchema,
      params.liveTableName,
    );
    if (!live) {
      await this.polaris.ensureNamespace(params.primarySchema);
      live = await this.polaris.createTable({
        namespace: params.primarySchema,
        tableName: params.liveTableName,
        schema: { ...stagingSchema, "schema-id": 0 },
      });
    } else {
      live = await this.evolveSchemaIfNeeded(
        params.primarySchema,
        params.liveTableName,
        stagingSchema.fields.map(f => ({
          name: f.name,
          type: typeof f.type === "string" ? f.type : "string",
        })),
      );
    }

    const liveSchema = getCurrentIcebergSchema(live.metadata);
    const liveStorage = await this.getStorage(live.config);
    const liveLocation = trimTrailingSlash(live.metadata.location);

    if (params.writeMode === "append") {
      const idsMatch = stagingSchema.fields.every(sf => {
        const lf = liveSchema.fields.find(
          f => f.name.toLowerCase() === sf.name.toLowerCase(),
        );
        return lf && lf.id === sf.id;
      });
      if (idsMatch) {
        // Zero-copy atomic append!
        await this.commitSnapshot({
          schemaName: params.primarySchema,
          tableName: params.liveTableName,
          operation: "append",
          addedFiles: stagingDataFiles,
          preloaded: live,
        });
        return { written: stagedRowCount };
      }
    }

    // append_dedup (or append with field-id realignment): CoW DuckDB merge
    const { manifestListEntries, activeEntriesByManifest } =
      await this.readActiveSnapshotState(live.metadata, liveStorage);

    const existingDataFiles: IcebergDataFileMetrics[] = [];
    for (const entries of activeEntriesByManifest.values()) {
      for (const e of entries) {
        existingDataFiles.push(e.dataFile);
      }
    }

    const stagingBuffers: Uint8Array[] = [];
    for (const df of stagingDataFiles) {
      stagingBuffers.push(await stagingStorage.getObject(df.filePath));
    }

    const existingBuffers: Uint8Array[] = [];
    let oldRows = 0;
    for (const df of existingDataFiles) {
      existingBuffers.push(await liveStorage.getObject(df.filePath));
      oldRows += df.recordCount;
    }

    const merged = await mergeIntoIcebergParquet({
      existingParquetFiles: existingBuffers,
      incomingParquetFiles: stagingBuffers,
      schema: liveSchema,
      keyColumns:
        params.keyColumns.length > 0
          ? params.keyColumns
          : [liveSchema.fields[0].name],
      conflictStrategy: "update",
    });

    const newPath = `${liveLocation}/data/${randomUUID()}.parquet`;
    await liveStorage.putObject(
      newPath,
      merged.bytes,
      "application/octet-stream",
    );

    await this.commitSnapshot({
      schemaName: params.primarySchema,
      tableName: params.liveTableName,
      operation: existingDataFiles.length > 0 ? "overwrite" : "append",
      addedFiles: [{ ...merged.metrics, filePath: newPath }],
      keepManifests: existingDataFiles.length > 0 ? [] : manifestListEntries,
      replaceAll: existingDataFiles.length > 0,
      deletedFilesCount: existingDataFiles.length,
      deletedRowsCount: oldRows,
      preloaded: live,
    });

    return { written: stagedRowCount };
  }
}
