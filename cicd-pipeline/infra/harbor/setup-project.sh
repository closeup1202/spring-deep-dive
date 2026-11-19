#!/usr/bin/env bash
# =============================================================================
# Harbor 프로젝트 + robot 계정 + k8s pull secret 구성
#
#   - 프로젝트 cicd (private, push 시 자동 스캔)
#   - robot$cicd+jenkins : push/pull  → Jenkins 가 쓴다
#   - robot$cicd+puller  : pull 전용  → k8s imagePullSecret 이 쓴다
#
# 왜 robot 을 둘로 나누는가?
#   클러스터의 Secret 은 네임스페이스 권한만 있으면 누구나 읽을 수 있다.
#   거기에 push 권한까지 있으면, 클러스터 하나 털리면 레지스트리 이미지까지 오염시킬 수 있다.
#
# 멱등성: robot 비밀번호는 생성 시점에 딱 한 번만 응답으로 온다.
#   이미 .generated/harbor-robots.env 가 있으면 robot 생성을 건너뛴다.
#   처음부터 다시 하려면 down.sh 후 up.sh.
# =============================================================================
set -euo pipefail

HARBOR_URL="${HARBOR_URL:-http://localhost:30002}"
HARBOR_ADMIN="${HARBOR_ADMIN:-admin}"
HARBOR_ADMIN_PASSWORD="${HARBOR_ADMIN_PASSWORD:-Harbor12345}"
PROJECT="${HARBOR_PROJECT:-cicd}"
K8S_NAMESPACE="${K8S_NAMESPACE:-cicd-lab}"
# 이미지를 pull 하는 쪽(kind 노드) 기준 레지스트리 주소
REGISTRY_FOR_PULL="${REGISTRY_FOR_PULL:-localhost:30002}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GEN_DIR="${SCRIPT_DIR}/../.generated"
ROBOT_ENV="${GEN_DIR}/harbor-robots.env"
mkdir -p "${GEN_DIR}"

api() {
  # $1=METHOD $2=PATH [$3=JSON]  → stdout: body, 마지막 줄: HTTP 코드
  local method="$1" path="$2" data="${3:-}"
  if [[ -n "${data}" ]]; then
    curl -sS -u "${HARBOR_ADMIN}:${HARBOR_ADMIN_PASSWORD}" -X "${method}" \
      -H 'Content-Type: application/json' -d "${data}" \
      -w '\n%{http_code}' "${HARBOR_URL}/api/v2.0${path}"
  else
    curl -sS -u "${HARBOR_ADMIN}:${HARBOR_ADMIN_PASSWORD}" -X "${method}" \
      -w '\n%{http_code}' "${HARBOR_URL}/api/v2.0${path}"
  fi
}

http_code() { tail -n1 <<<"$1"; }
body()      { sed '$d' <<<"$1"; }
# jq 없이 JSON 에서 문자열 필드 하나 꺼내기 (Git Bash 기본 환경에 jq 가 없다)
json_str()  { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" <<<"$2"; }

echo "==> Harbor 응답 대기: ${HARBOR_URL}"
for _ in $(seq 1 60); do
  if curl -fsS "${HARBOR_URL}/api/v2.0/ping" >/dev/null 2>&1; then break; fi
  sleep 5
done
curl -fsS "${HARBOR_URL}/api/v2.0/ping" >/dev/null

# ---- 1. 프로젝트 ------------------------------------------------------------
echo "==> 프로젝트 '${PROJECT}' 생성"
res="$(api POST /projects "{
  \"project_name\": \"${PROJECT}\",
  \"metadata\": {
    \"public\": \"false\",
    \"auto_scan\": \"true\"
  }
}")"
case "$(http_code "${res}")" in
  201) echo "    생성됨" ;;
  409) echo "    이미 있음" ;;
  *)   echo "    실패: $(body "${res}")"; exit 1 ;;
esac

# ---- 2. robot 계정 ----------------------------------------------------------
create_robot() {
  # $1=이름 $2=access JSON 배열
  local name="$1" access="$2"
  local res
  res="$(api POST /robots "{
    \"name\": \"${name}\",
    \"description\": \"spring-deep-dive cicd-pipeline lab\",
    \"duration\": -1,
    \"level\": \"project\",
    \"disable\": false,
    \"permissions\": [{
      \"kind\": \"project\",
      \"namespace\": \"${PROJECT}\",
      \"access\": ${access}
    }]
  }")"
  if [[ "$(http_code "${res}")" != "201" ]]; then
    echo "    robot '${name}' 생성 실패: $(body "${res}")" >&2
    return 1
  fi
  # 응답 예: {"id":3,"name":"robot$cicd+jenkins","secret":"...","creation_time":"..."}
  local b; b="$(body "${res}")"
  echo "$(json_str name "${b}")|$(json_str secret "${b}")"
}

if [[ -f "${ROBOT_ENV}" ]]; then
  echo "==> robot 계정: ${ROBOT_ENV} 가 이미 있어 건너뜀"
else
  echo "==> robot 계정 생성"
  jenkins="$(create_robot jenkins '[
    {"resource":"repository","action":"push"},
    {"resource":"repository","action":"pull"},
    {"resource":"artifact","action":"read"},
    {"resource":"artifact","action":"list"},
    {"resource":"tag","action":"create"},
    {"resource":"tag","action":"list"}
  ]')"
  puller="$(create_robot puller '[
    {"resource":"repository","action":"pull"}
  ]')"

  # 작은따옴표: docker compose 의 .env 에서 '$' 가 변수로 해석되지 않게 한다.
  #   HARBOR_ROBOT_USER=robot$cicd+jenkins   → compose 가 $cicd 를 빈 문자열로 치환 → "robot+jenkins" (인증 실패)
  #   HARBOR_ROBOT_USER='robot$cicd+jenkins' → 그대로 전달
  {
    echo "HARBOR_ROBOT_USER='${jenkins%%|*}'"
    echo "HARBOR_ROBOT_SECRET='${jenkins#*|}'"
    echo "HARBOR_PULLER_USER='${puller%%|*}'"
    echo "HARBOR_PULLER_SECRET='${puller#*|}'"
  } > "${ROBOT_ENV}"
  echo "    저장: ${ROBOT_ENV}"
fi

# ---- 3. k8s 네임스페이스 + imagePullSecret ---------------------------------
# shellcheck disable=SC1090
source "${ROBOT_ENV}"   # 작은따옴표 값이라 bash 에서도 '$' 가 그대로 남는다

echo "==> k8s namespace '${K8S_NAMESPACE}' + secret 'harbor-pull'"
kubectl create namespace "${K8S_NAMESPACE}" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n "${K8S_NAMESPACE}" create secret docker-registry harbor-pull \
  --docker-server="${REGISTRY_FOR_PULL}" \
  --docker-username="${HARBOR_PULLER_USER}" \
  --docker-password="${HARBOR_PULLER_SECRET}" \
  --dry-run=client -o yaml | kubectl apply -f -

echo "==> 완료"
echo "    Harbor UI : ${HARBOR_URL}  (${HARBOR_ADMIN} / ${HARBOR_ADMIN_PASSWORD})"
echo "    push robot: ${HARBOR_ROBOT_USER}"
echo "    pull robot: ${HARBOR_PULLER_USER}"
