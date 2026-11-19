#!/usr/bin/env bash
# =============================================================================
# 로컬 실습 인프라 한 번에 올리기: kind 클러스터 → Harbor → 프로젝트/robot → Jenkins
#
#   bash cicd-pipeline/infra/up.sh
#
# 필요: Docker Desktop(메모리 6GB+), kind, helm, kubectl  (Git Bash / macOS / Linux)
#   winget install Kubernetes.kind Helm.Helm
#
# 각 단계는 다시 실행해도 안전하다(멱등). 중간에 실패하면 원인을 고치고 다시 돌리면 된다.
# =============================================================================
set -euo pipefail

# Git Bash 가 /etc/... 같은 인자를 C:/Program Files/Git/etc/... 로 바꿔버리는 것을 막는다
export MSYS_NO_PATHCONV=1

CLUSTER=cicd-lab
NODE="${CLUSTER}-control-plane"
REGISTRY=localhost:30002
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GEN="${DIR}/.generated"
mkdir -p "${GEN}"

need() { command -v "$1" >/dev/null || { echo "'$1' 이 필요합니다. ($2)"; exit 1; }; }
need docker  "Docker Desktop"
need kind    "winget install Kubernetes.kind"
need helm    "winget install Helm.Helm"
need kubectl "Docker Desktop 에 포함"

# ---- 1. kind 클러스터 -------------------------------------------------------
if kind get clusters 2>/dev/null | grep -qx "${CLUSTER}"; then
  echo "==> [1/5] kind 클러스터 '${CLUSTER}' 이미 있음"
else
  echo "==> [1/5] kind 클러스터 생성"
  kind create cluster --config "${DIR}/kind/kind-config.yaml"
fi
kubectl config use-context "kind-${CLUSTER}" >/dev/null

# 노드의 containerd 가 localhost:30002 를 HTTP 로 pull 하도록 설정.
# (TLS 를 쓰는 운영 Harbor 라면 여기에 ca.crt 를 넣는다 → LEARN.md "x509" 항목)
echo "    containerd: ${REGISTRY} → http"
docker exec "${NODE}" mkdir -p "/etc/containerd/certs.d/${REGISTRY}"
cat <<EOF | docker exec -i "${NODE}" cp /dev/stdin "/etc/containerd/certs.d/${REGISTRY}/hosts.toml"
server = "http://${REGISTRY}"

[host."http://${REGISTRY}"]
  capabilities = ["pull", "resolve"]
EOF

# ---- 2. Harbor ---------------------------------------------------------------
echo "==> [2/5] Harbor 설치 (처음엔 이미지 pull 로 5~10분 걸린다)"
helm repo add harbor https://helm.goharbor.io >/dev/null 2>&1 || true
helm repo update harbor >/dev/null
helm upgrade --install harbor harbor/harbor \
  --namespace harbor --create-namespace \
  -f "${DIR}/harbor/values.yaml" \
  --wait --timeout 15m

# ---- 3. 프로젝트 / robot / pull secret ---------------------------------------
echo "==> [3/5] Harbor 프로젝트 / robot 계정 / imagePullSecret"
bash "${DIR}/harbor/setup-project.sh"

# ---- 4. Jenkins 용 kubeconfig -----------------------------------------------
# --internal: server 가 127.0.0.1:<랜덤포트> 가 아니라 https://cicd-lab-control-plane:6443
# Jenkins 컨테이너는 kind 네트워크 안에 있으므로 이 주소로 API 서버에 닿는다.
echo "==> [4/5] Jenkins 용 kubeconfig (internal)"
kind get kubeconfig --name "${CLUSTER}" --internal > "${GEN}/kubeconfig"

# ---- 5. Jenkins --------------------------------------------------------------
echo "==> [5/5] Jenkins 기동"
docker compose -f "${DIR}/jenkins/docker-compose.yml" \
  --env-file "${GEN}/harbor-robots.env" \
  up -d --build

echo "    Jenkins 준비 대기..."
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8088/login || true)"
  [[ "${code}" == "200" ]] && break
  sleep 3
done

cat <<EOF

=====================================================================
  Harbor   http://localhost:30002   admin / Harbor12345
  Jenkins  http://localhost:8088    admin / admin   (job: cicd-pipeline)
  App      http://localhost:30080/api/version     (첫 배포 이후)

  Jenkins 는 file:///repo 의 main 브랜치 "커밋" 을 빌드한다.
  수정 사항은 커밋해야 파이프라인에 반영된다.
=====================================================================
EOF
