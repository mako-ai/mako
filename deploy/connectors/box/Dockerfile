# Connector Box image for in-cluster Kubernetes gVisor execution
# (`CONNECTOR_BOX_PROVIDER=k8s`).
# Built by .github/workflows/connector-box-image.yml -> GAR `connector-box`.
FROM node:24.22.1-slim

RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
      util-linux \
      xz-utils && \
    rm -rf /var/lib/apt/lists/*

# Unprivileged UID/GID 1000 matches Kubernetes `restricted` PodSecurity
# (`runAsNonRoot: true`, `runAsUser: 1000`). `/home/mako` and `/tmp` are
# mounted as writable emptyDirs when `readOnlyRootFilesystem: true`.
RUN mkdir -p /runner /home/mako /tmp/mako-scratch && \
    chown -R 1000:1000 /home/mako /tmp/mako-scratch

WORKDIR /runner
COPY deploy/connectors/box/runner.mjs /runner/runner.mjs

USER 1000:1000
EXPOSE 8090
ENTRYPOINT ["node", "/runner/runner.mjs"]
