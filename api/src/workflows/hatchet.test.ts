import assert from "node:assert/strict";

import { parseWorkspaceApiKeyScopes } from "../auth/api-key-scopes";
import {
  resetWorkspaceRepoForTests,
  setWorkspaceRepoForTests,
  type WorkspaceRecord,
  type WorkspaceRepository,
} from "../repositories/workspaces";
import {
  ensureWorkspaceTenant,
  HatchetError,
  isHatchetId,
  tenantFromToken,
} from "./hatchet";

const TENANT = "11111111-1111-1111-1111-111111111111";
const RUN = "22222222-2222-2222-2222-222222222222";

// A run id from a request goes into a Hatchet path, so it must be a UUID.
assert.equal(isHatchetId(RUN), true);
assert.equal(isHatchetId("../x"), false);
assert.equal(isHatchetId(`${RUN}/logs`), false);

// A person cannot mint the worker's scope: it carries model access.
assert.throws(
  () => parseWorkspaceApiKeyScopes(["mcp", "workflows:runtime"]),
  /reserved/,
);

// A Hatchet token is the whole connection: tenant and API address come from it.
const jwt = (claims: object) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
const token = jwt({ sub: TENANT, server_url: "https://hatchet.example/" });
delete process.env.HATCHET_API_URL;
assert.deepEqual(tenantFromToken(token), {
  tenantId: TENANT,
  token,
  apiUrl: "https://hatchet.example",
});
// HATCHET_API_URL wins over the address in the token.
process.env.HATCHET_API_URL = "http://10.0.0.1:8080";
assert.equal(tenantFromToken(token).apiUrl, "http://10.0.0.1:8080");
delete process.env.HATCHET_API_URL;
for (const bad of [
  "",
  "not-a-token",
  jwt({ server_url: "https://x" }),
  jwt({ sub: TENANT }),
]) {
  assert.throws(() => tenantFromToken(bad), HatchetError, `must refuse ${bad}`);
}

async function testEnsureWorkspaceTenantDisplayName() {
  const WORKSPACE_ID = "66f1a2b3c4d5e6f708090a0b";
  const PREFIX = "pr-42-";
  const EXPECTED_SLUG = `${PREFIX}${WORKSPACE_ID}`;
  const adminUrl = "https://hatchet.internal";
  const mintedToken = jwt({ sub: TENANT, server_url: adminUrl });

  const prevEnv = {
    HATCHET_API_URL: process.env.HATCHET_API_URL,
    HATCHET_ADMIN_PASSWORD: process.env.HATCHET_ADMIN_PASSWORD,
    WORKFLOWS_NAME_PREFIX: process.env.WORKFLOWS_NAME_PREFIX,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  };
  const originalFetch = globalThis.fetch;

  const restore = () => {
    globalThis.fetch = originalFetch;
    resetWorkspaceRepoForTests();
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  async function runCase(workspace: Partial<WorkspaceRecord> | null) {
    let tenantCreateBody: unknown;
    let savedToken: string | null | undefined;

    process.env.HATCHET_API_URL = adminUrl;
    process.env.HATCHET_ADMIN_PASSWORD = "test-admin-password";
    process.env.WORKFLOWS_NAME_PREFIX = PREFIX;
    process.env.ENCRYPTION_KEY = "0".repeat(64);

    setWorkspaceRepoForTests({
      findById: async () => workspace as WorkspaceRecord | null,
      setWorkflowHatchetToken: async (
        _id: string,
        encrypted: string | null,
      ) => {
        savedToken = encrypted;
      },
    } as unknown as WorkspaceRepository);

    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url === `${adminUrl}/api/v1/users/login`) {
        return new Response("{}", {
          status: 200,
          headers: { "set-cookie": "hatchet=session; Path=/; HttpOnly" },
        });
      }
      if (url === `${adminUrl}/api/v1/tenants`) {
        tenantCreateBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(JSON.stringify({ metadata: { id: TENANT } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === `${adminUrl}/api/v1/tenants/${TENANT}/api-tokens`) {
        return new Response(JSON.stringify({ token: mintedToken }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const tenant = await ensureWorkspaceTenant(WORKSPACE_ID);
    assert.equal(tenant.tenantId, TENANT);
    assert.ok(savedToken, "must save encrypted Hatchet token on workspace");
    return tenantCreateBody;
  }

  try {
    // Uses trimmed workspace.name as display name while keeping slug = <prefix><workspaceId>.
    assert.deepEqual(
      await runCase({ id: WORKSPACE_ID, name: "  RealAdvisor  " }),
      {
        name: "RealAdvisor",
        slug: EXPECTED_SLUG,
      },
    );

    // Falls back to slug when workspace.name is blank.
    assert.deepEqual(await runCase({ id: WORKSPACE_ID, name: "   " }), {
      name: EXPECTED_SLUG,
      slug: EXPECTED_SLUG,
    });

    // Falls back to slug when workspace record is missing.
    assert.deepEqual(await runCase(null), {
      name: EXPECTED_SLUG,
      slug: EXPECTED_SLUG,
    });
  } finally {
    restore();
  }
}

testEnsureWorkspaceTenantDisplayName().then(
  () => {
    console.info("workflows hatchet tests passed");
  },
  err => {
    console.error(err);
    process.exitCode = 1;
  },
);
