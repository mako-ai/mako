import { inflateRawSync } from "node:zlib";
import { parse as parseCsv } from "csv-parse/sync";
import type { ConnectorFieldSchema } from "../base/BaseConnector";

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

/**
 * Extract the first file (preferring `.csv`) from a ZIP archive buffer using
 * Node's built-in `zlib`. Handles both standard local headers and archives
 * that use data descriptors (bit 3) by reading the Central Directory.
 */
export function extractCsvFromZip(buffer: Buffer): string {
  if (buffer.length === 0) {
    return "";
  }

  // Not a ZIP archive — treat as plain UTF-8 CSV.
  if (
    buffer.length < 4 ||
    buffer.readUInt32LE(0) !== ZIP_LOCAL_FILE_HEADER_SIG
  ) {
    return stripBom(buffer.toString("utf8"));
  }

  // Locate End of Central Directory (EOCD) record scanning backward from end.
  // EOCD is at least 22 bytes; comment can be up to 65535 bytes.
  const minEocdOffset = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0) {
    return "";
  }

  interface ZipEntry {
    name: string;
    compressionMethod: number;
    compressedSize: number;
    localHeaderOffset: number;
  }

  const entries: ZipEntry[] = [];
  let offset = centralDirOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (
      offset + 46 > buffer.length ||
      buffer.readUInt32LE(offset) !== ZIP_CENTRAL_DIR_HEADER_SIG
    ) {
      throw new Error("Invalid ZIP archive: corrupt Central Directory entry");
    }

    const compressionMethod = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const fileNameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer
      .subarray(offset + 46, offset + 46 + fileNameLen)
      .toString("utf8");

    if (!name.endsWith("/")) {
      entries.push({
        name,
        compressionMethod,
        compressedSize,
        localHeaderOffset,
      });
    }

    offset += 46 + fileNameLen + extraLen + commentLen;
  }

  if (entries.length === 0) {
    return "";
  }

  const target =
    entries.find(e => e.name.toLowerCase().endsWith(".csv")) ?? entries[0];

  const lfh = target.localHeaderOffset;
  if (
    lfh + 30 > buffer.length ||
    buffer.readUInt32LE(lfh) !== ZIP_LOCAL_FILE_HEADER_SIG
  ) {
    throw new Error("Invalid ZIP archive: corrupt Local File Header");
  }

  const localNameLen = buffer.readUInt16LE(lfh + 26);
  const localExtraLen = buffer.readUInt16LE(lfh + 28);
  const dataStart = lfh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + target.compressedSize;

  if (dataEnd > buffer.length) {
    throw new Error("Invalid ZIP archive: entry data out of bounds");
  }

  const compressed = buffer.subarray(dataStart, dataEnd);
  let uncompressed: Buffer;
  if (target.compressionMethod === 0) {
    uncompressed = compressed;
  } else if (target.compressionMethod === 8) {
    uncompressed = inflateRawSync(compressed);
  } else {
    throw new Error(
      `Unsupported ZIP compression method: ${target.compressionMethod}`,
    );
  }

  return stripBom(uncompressed.toString("utf8"));
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Coerce a CSV string value into the logical type declared by the entity schema.
 */
function coerceFieldValue(
  raw: unknown,
  fieldSchema?: ConnectorFieldSchema,
): unknown {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (trimmed === "" || trimmed === "--") return null;

  if (!fieldSchema) return trimmed;

  switch (fieldSchema.type) {
    case "integer": {
      const cleaned = trimmed.replace(/,/g, "");
      const parsed = Number(cleaned);
      return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
    }
    case "number": {
      if (trimmed.endsWith("%")) {
        const cleaned = trimmed.slice(0, -1).replace(/,/g, "");
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed / 100 : null;
      }
      const cleaned = trimmed.replace(/,/g, "");
      const parsed = Number(cleaned);
      return Number.isFinite(parsed) ? parsed : null;
    }
    case "boolean": {
      const lower = trimmed.toLowerCase();
      if (lower === "true" || lower === "1") return true;
      if (lower === "false" || lower === "0") return false;
      return null;
    }
    case "timestamp":
    case "string":
    default:
      return trimmed;
  }
}

/**
 * Parse a Bing Ads report CSV string into typed record objects.
 */
export function parseBingAdsReportCsv(
  csvText: string,
  schemaFields: Record<string, ConnectorFieldSchema>,
): Record<string, unknown>[] {
  const cleaned = stripBom(csvText).trim();
  if (!cleaned) {
    return [];
  }

  const rawRows = parseCsv(cleaned, {
    columns: true,
    skip_empty_lines: true,
    bom: true,
    trim: true,
    relax_column_count: true,
  }) as Record<string, string>[];

  const records: Record<string, unknown>[] = [];
  for (const rawRow of rawRows) {
    const record: Record<string, unknown> = {};
    let hasValue = false;
    for (const [key, value] of Object.entries(rawRow)) {
      if (!key) continue;
      const coerced = coerceFieldValue(value, schemaFields[key]);
      record[key] = coerced;
      if (coerced !== null && coerced !== undefined) {
        hasValue = true;
      }
    }
    if (hasValue) {
      records.push(record);
    }
  }

  return records;
}
