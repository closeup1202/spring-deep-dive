#!/usr/bin/env bash
# 실습 인프라 전부 제거 (kind 클러스터 = Harbor 데이터 포함, Jenkins 볼륨, 생성된 자격증명)
#
#   bash cicd-pipeline/infra/down.sh
set -euo pipefail
export MSYS_NO_PATHCONV=1

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Jenkins 제거"
if [[ -f "${DIR}/.generated/harbor-robots.env" ]]; then
  docker compose -f "${DIR}/jenkins/docker-compose.yml" \
    --env-file "${DIR}/.generated/harbor-robots.env" down -v || true
else
  docker rm -f cicd-lab-jenkins 2>/dev/null || true
fi

echo "==> kind 클러스터 제거"
kind delete cluster --name cicd-lab || true

echo "==> 생성된 자격증명 제거"
rm -rf "${DIR}/.generated"

echo "==> 완료"
