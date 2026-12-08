# Apps Sandbox image for in-cluster Kubernetes gVisor execution
# (`APPS_SANDBOX_PROVIDER=k8s`) with persistent OpenEBS ZFS PVC at `/workspace`.
# Built by .github/workflows/apps-sandbox-image.yml -> GAR `apps-sandbox`.
FROM node:24.22.1-slim

ARG PNPM_VERSION=10.33.3

RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash \
      bash-completion \
      ca-certificates \
      curl \
      dtach \
      git \
      iproute2 \
      nano \
      procps \
      tmux \
      util-linux \
      vim-tiny \
      xz-utils \
      zsh && \
    rm -rf /var/lib/apt/lists/* && \
    npm install -g --force "pnpm@${PNPM_VERSION}" && \
    test "$(pnpm --version)" = "${PNPM_VERSION}"

# System-wide git defaults so `git commit` works cleanly even when rootfs is
# read-only and `/home/mako/.cache` is an ephemeral emptyDir. Ignore the
# same-mount `.pnpm-store/` directory so git status / `git clean -fd` never
# touch the shared hard-linked pnpm store on `/workspace`.
RUN mkdir -p /etc/git && \
    printf '.pnpm-store/\n' > /etc/git/ignore && \
    git config --system core.excludesfile /etc/git/ignore && \
    git config --system user.name "Mako Agent" && \
    git config --system user.email "agent@mako.ai" && \
    git config --system credential.helper "" && \
    git config --system advice.detachedHead false && \
    git config --system core.pager cat && \
    git config --system init.defaultBranch main && \
    git config --system safe.directory /workspace

# Unprivileged UID/GID 1000 matches Kubernetes `restricted` PodSecurity
# (`runAsNonRoot: true`, `runAsUser: 1000`). `/workspace` is backed by a
# persistent OpenEBS ZFS PVC; `/tmp` and `/home/mako/.cache` are emptyDirs.
RUN mkdir -p /runner /workspace /home/mako/.cache /tmp/mako-scratch && \
    chown -R 1000:1000 /workspace /home/mako /tmp/mako-scratch

WORKDIR /workspace
COPY deploy/apps/sandbox/runner.mjs /runner/runner.mjs

USER 1000:1000
EXPOSE 8090 5173
ENTRYPOINT ["node", "/runner/runner.mjs"]
