# Self-Hosted Kubernetes Deployment for Mako

Run the complete Mako stack on any Kubernetes cluster (Talos Linux, Hetzner Cloud, GKE, EKS, or bare metal) with zero proprietary cloud dependencies.

## What's Included

| Component | Manifest | Notes |
|---|---|---|
| Namespace (`mako`) | `00-namespace.yaml` | `privileged` PSA for Hatchet setup jobs |
| **PostgreSQL 17** (CloudNativePG) | `01-postgres-cnpg.yaml` | HA cluster (`mako`, `hatchet`, `inngest` DBs) + PgBouncer pooler |
| **Valkey 8.0** (Redis-compatible) | `02-valkey.yaml` | Persistent StatefulSet (`noeviction` for Inngest queues) |
| **MongoDB 7.0** (Percona Operator) | `03-mongodb-percona.yaml` | 3-member `rs0` replica set |
| **Hatchet** (`hatchet-stack 0.19.0`) | `04-hatchet-values.yaml` | Backed by CNPG Postgres (`SERVER_MSGQUEUE_KIND=postgres`, no RabbitMQ) |
| **Self-Hosted Inngest** | `05-inngest.yaml` | Backed by CNPG `inngest` DB + Valkey |
| **Mako Hono API** | `06-mako-api.yaml` | 2 warm replicas on port `8080`, `/health` probe |
| **GitHub Actions ARC Runners** | `arc/` | Scale-to-zero `mako-k8s` runner scale set with low-priority class & DinD |
| **PR Deploy Previews** | `previews/` | Ephemeral per-PR deployments in `mako-previews` namespace |

## Local Development First?

You don't need Kubernetes to hack on Mako locally! Just run:

```bash
cp .env.local.example .env
docker compose up -d
pnpm install && pnpm dev
```

Or run the entire app inside Docker without installing Node/pnpm:

```bash
docker compose --profile app up -d
```

## Quickstart on Kubernetes

### 1. Install Operators (once per cluster)

```bash
helm repo add cnpg https://cloudnative-pg.github.io/charts
helm repo add percona https://percona.github.io/percona-helm-charts/
helm repo add hatchet https://hatchet-dev.github.io/hatchet-charts
helm repo update

helm upgrade --install cnpg cnpg/cloudnative-pg -n cnpg-system --create-namespace --wait
kubectl apply -f deploy/k8s/00-namespace.yaml
helm upgrade --install psmdb-operator percona/psmdb-operator -n mako --wait
```

### 2. Deploy Data Layer (Postgres, Valkey, MongoDB)

```bash
kubectl apply -f deploy/k8s/01-postgres-cnpg.yaml
kubectl apply -f deploy/k8s/02-valkey.yaml
kubectl apply -f deploy/k8s/03-mongodb-percona.yaml
kubectl wait --for=condition=Ready cluster/mako-pg -n mako --timeout=240s
```

### 3. Deploy Hatchet, Inngest & Mako API

```bash
PG_USER=$(kubectl get secret mako-pg-app -n mako -o jsonpath='{.data.username}' | base64 -d)
PG_PASS=$(kubectl get secret mako-pg-app -n mako -o jsonpath='{.data.password}' | base64 -d)
MONGO_USER=$(kubectl get secret percona-server-mongodb-users -n mako -o jsonpath='{.data.MONGODB_DATABASE_ADMIN_USER}' | base64 -d)
MONGO_PASS=$(kubectl get secret percona-server-mongodb-users -n mako -o jsonpath='{.data.MONGODB_DATABASE_ADMIN_PASSWORD}' | base64 -d)

# Hatchet admin password must include uppercase, lowercase, and digit (8-64 chars)
HATCHET_ADMIN_PW="MakoA1!$(openssl rand -hex 12)"
INNGEST_EVENT_KEY=$(openssl rand -hex 32)
INNGEST_SIGNING_KEY=$(openssl rand -hex 32)

kubectl create secret generic mako-inngest-secrets -n mako \
  --from-literal="POSTGRES_URI=postgresql://${PG_USER}:${PG_PASS}@mako-pg-rw.mako.svc.cluster.local:5432/inngest?sslmode=require" \
  --from-literal="EVENT_KEY=${INNGEST_EVENT_KEY}" \
  --from-literal="SIGNING_KEY=${INNGEST_SIGNING_KEY}" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl create secret generic mako-api-secrets -n mako \
  --from-literal="DATABASE_URL=mongodb://${MONGO_USER}:${MONGO_PASS}@mako-mongo-rs0.mako.svc.cluster.local:27017/mako?replicaSet=rs0&authSource=admin" \
  --from-literal="POSTGRES_URL=postgresql://${PG_USER}:${PG_PASS}@mako-pg-pooler-rw.mako.svc.cluster.local:5432/mako?sslmode=require" \
  --from-literal="POSTGRES_DIRECT_URL=postgresql://${PG_USER}:${PG_PASS}@mako-pg-rw.mako.svc.cluster.local:5432/mako?sslmode=require" \
  --from-literal="HATCHET_ADMIN_PASSWORD=${HATCHET_ADMIN_PW}" \
  --from-literal="INNGEST_EVENT_KEY=${INNGEST_EVENT_KEY}" \
  --from-literal="INNGEST_SIGNING_KEY=${INNGEST_SIGNING_KEY}" \
  --from-literal="ENCRYPTION_KEY=$(openssl rand -hex 32)" \
  --from-literal="SESSION_SECRET=$(openssl rand -hex 32)" \
  --dry-run=client -o yaml | kubectl apply -f -

helm upgrade --install hatchet hatchet/hatchet-stack --version 0.19.0 -n mako \
  -f deploy/k8s/04-hatchet-values.yaml \
  --set-string "sharedConfig.env.DATABASE_URL=postgresql://${PG_USER}:${PG_PASS}@mako-pg-rw.mako.svc.cluster.local:5432/hatchet?sslmode=require" \
  --set-string "sharedConfig.defaultAdminPassword=${HATCHET_ADMIN_PW}"

kubectl apply -f deploy/k8s/05-inngest.yaml
kubectl apply -f deploy/k8s/06-mako-api.yaml
```

## GitHub Actions ARC Runners & Ephemeral PR Previews

See `deploy/k8s/arc/` and `deploy/k8s/previews/`:
- ARC runners (`runs-on: mako-k8s`) scale `0 → 6` on-demand with `PriorityClass: mako-ci-low` and DinD enabled.
- Each runner pod mounts the `mako-preview-deployer` ServiceAccount (RBAC scoped strictly to `mako-previews`), so `.github/workflows/preview-k8s.yml` deploys and cleans up PR previews in-cluster with zero kubeconfig secrets in GitHub.
