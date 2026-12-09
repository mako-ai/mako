# DuckDB Iceberg worker image for in-cluster Kubernetes gVisor execution
# (`DUCKDB_QUERY_PROVIDER=k8s`).
# Built by .github/workflows/duckdb-worker-image.yml -> GAR `duckdb-worker`.
FROM node:24.22.1-slim

RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates && \
    rm -rf /var/lib/apt/lists/*

# Unprivileged UID/GID 1000 matches Kubernetes `restricted` PodSecurity
# (`runAsNonRoot: true`, `runAsUser: 1000`). `/tmp` is mounted as a writable
# emptyDir when `readOnlyRootFilesystem: true`.
RUN mkdir -p /runner /opt/duckdb/extensions && \
    chown -R 1000:1000 /runner /opt/duckdb

WORKDIR /runner

# Install @duckdb/node-api matching api/package.json and pre-bake `httpfs` +
# `iceberg` extensions into `/opt/duckdb/extensions` at build time so pods
# never download extensions from extensions.duckdb.org at runtime.
RUN npm init -y >/dev/null 2>&1 && \
    npm install --no-audit --no-fund @duckdb/node-api@2.0.1-r.1 && \
    node --input-type=module -e '\
      import { DuckDBInstance } from "@duckdb/node-api"; \
      const instance = await DuckDBInstance.create(":memory:"); \
      const conn = await instance.connect(); \
      await conn.run("SET extension_directory = \x27/opt/duckdb/extensions\x27"); \
      for (const ext of ["httpfs", "iceberg"]) { \
        await conn.run(`INSTALL ${ext}`); \
        await conn.run(`LOAD ${ext}`); \
      } \
      conn.closeSync(); \
      instance.closeSync(); \
    ' && \
    chown -R 1000:1000 /runner /opt/duckdb/extensions

COPY --chown=1000:1000 deploy/duckdb/runner.mjs /runner/runner.mjs

ENV DUCKDB_EXTENSION_DIRECTORY=/opt/duckdb/extensions
ENV DUCKDB_WORKER_PORT=8091
ENV NODE_ENV=production

USER 1000:1000
EXPOSE 8091
ENTRYPOINT ["node", "/runner/runner.mjs"]
