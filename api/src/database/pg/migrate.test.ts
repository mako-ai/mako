import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MIGRATE_LOCK_TIMEOUT_MS,
  createMigrationSqlClient,
  resolveMigrateLockTimeoutMs,
} from "./migrate";

/**
 * Parse a PostgreSQL v3.0 startup message (`int32 len`, `int32 196608`, then
 * NUL-terminated key/value pairs ending with an empty key) into a record.
 */
function parseStartupPacket(buf: Buffer): Record<string, string> {
  const params: Record<string, string> = {};
  if (buf.length < 8) return params;
  const protocol = buf.readInt32BE(4);
  if (protocol !== 196608) return params;
  const parts = buf.subarray(8).toString("utf8").split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i];
    if (!key) break;
    params[key] = parts[i + 1] ?? "";
  }
  return params;
}

describe("Postgres migration lock_timeout", () => {
  const origEnv = process.env.PG_MIGRATE_LOCK_TIMEOUT_MS;

  afterEach(() => {
    if (origEnv === undefined) delete process.env.PG_MIGRATE_LOCK_TIMEOUT_MS;
    else process.env.PG_MIGRATE_LOCK_TIMEOUT_MS = origEnv;
  });

  it("defaults to 5000ms and respects PG_MIGRATE_LOCK_TIMEOUT_MS", () => {
    delete process.env.PG_MIGRATE_LOCK_TIMEOUT_MS;
    expect(resolveMigrateLockTimeoutMs()).toBe(DEFAULT_MIGRATE_LOCK_TIMEOUT_MS);
    expect(DEFAULT_MIGRATE_LOCK_TIMEOUT_MS).toBe(5000);

    process.env.PG_MIGRATE_LOCK_TIMEOUT_MS = "7500";
    expect(resolveMigrateLockTimeoutMs()).toBe(7500);
    expect(resolveMigrateLockTimeoutMs(3000)).toBe(3000);

    process.env.PG_MIGRATE_LOCK_TIMEOUT_MS = "0";
    expect(resolveMigrateLockTimeoutMs()).toBe(5000);
  });

  it("sends lock_timeout=5000 in the real postgres.js wire startup packet", async () => {
    let capturedParams: Record<string, string> = {};
    const makePgErrorResponse = () => {
      const fields = Buffer.from("SFATAL\0C28000\0Mcaptured\0\0", "utf8");
      const msg = Buffer.alloc(1 + 4 + fields.length);
      msg.write("E", 0, "ascii");
      msg.writeInt32BE(4 + fields.length, 1);
      fields.copy(msg, 5);
      return msg;
    };
    const server = net.createServer(socket => {
      socket.once("data", chunk => {
        // If client sent SSLRequest (80877103), reply 'N' and read next packet
        if (chunk.length === 8 && chunk.readInt32BE(4) === 80877103) {
          socket.write(Buffer.from("N"));
          socket.once("data", startup => {
            capturedParams = parseStartupPacket(startup);
            socket.end(makePgErrorResponse());
          });
        } else {
          capturedParams = parseStartupPacket(chunk);
          socket.end(makePgErrorResponse());
        }
      });
    });

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;

    const sql = createMigrationSqlClient(
      `postgresql://mako_prod:test@127.0.0.1:${addr.port}/mako_prod?sslmode=disable`,
      5000,
    );
    try {
      await sql`SELECT 1`.catch(() => {
        // Expected: mock server closes immediately after capturing startup packet
      });
    } finally {
      await sql.end({ timeout: 1 }).catch(() => {});
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    expect(capturedParams.user).toBe("mako_prod");
    expect(capturedParams.database).toBe("mako_prod");
    expect(capturedParams.lock_timeout).toBe("5000");
  });
});
