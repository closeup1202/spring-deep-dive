# 실습 단계

각 단계는 **"뭘 한다 → 뭘 관찰한다 → 왜 그런가"** 순서다. 개념은 [LEARN.md](LEARN.md).

**처음부터 끝까지 묻는 질문은 하나다: 지금 응답하는 Pod 는 어느 커밋에서 나왔고, 그걸 어떻게 증명하나?**

명령은 저장소 루트에서 Git Bash 기준으로 적었다. (PowerShell 이면 `curl` 대신 `curl.exe`)

---

## 0. 준비

| 도구 | 설치 | 비고 |
|---|---|---|
| Docker Desktop | - | Settings → Resources → Memory **6GB 이상** (Harbor 가 2~3GB) |
| kubectl | Docker Desktop 에 포함 | |
| kind | `winget install Kubernetes.kind` | |
| helm | `winget install Helm.Helm` | |

사용 포트: `8088`(Jenkins), `30002`(Harbor), `30080`(앱). 비어 있어야 한다.

1~2단계는 인프라 없이 Docker 만으로 진행할 수 있다.

---

## 1. 이미지를 손으로 만들어 본다

```bash
./gradlew :cicd-pipeline:test :cicd-pipeline:bootJar

docker build -t cicd-pipeline:manual \
  --build-arg IMAGE_TAG=manual-1 \
  --build-arg GIT_COMMIT=$(git rev-parse HEAD) \
  cicd-pipeline

docker run -d --name cicd-manual -p 18080:8080 cicd-pipeline:manual
curl -s localhost:18080/api/version
curl -s localhost:18080/actuator/health/readiness
docker exec cicd-manual id
docker inspect cicd-pipeline:manual --format '{{json .Config.Labels}}'
```

**관찰**
- `imageTag: manual-1` — 빌드 인자가 런타임까지 따라왔다
- `pod` 는 컨테이너 ID (k8s 에서는 Pod 이름이 된다)
- `uid=10001(app)` — root 가 아니다
- 라벨 `org.opencontainers.image.revision` 에 커밋이 있다

**종료 신호 확인**

```bash
docker stop cicd-manual       # SIGTERM
docker logs cicd-manual 2>&1 | grep -i graceful
docker rm cicd-manual
```

`Commencing graceful shutdown` 이 보이면 java 가 PID 1 로 SIGTERM 을 받은 것이다.
Dockerfile 의 `ENTRYPOINT` 를 shell form 으로 바꿔 보면 차이를 볼 수 있다.

---

## 2. 레이어 캐시를 관찰한다

```bash
docker history cicd-pipeline:manual --format '{{.Size}}\t{{.CreatedBy}}' | head -12
```

`VersionController.java` 의 `hello()` 문자열을 아무거나 바꾸고 다시 빌드한다.

```bash
./gradlew :cicd-pipeline:bootJar -x test
docker build -t cicd-pipeline:manual2 --build-arg IMAGE_TAG=manual-2 cicd-pipeline
docker history cicd-pipeline:manual2 --format '{{.Size}}\t{{.CreatedBy}}' | head -12
```

**관찰**: 빌드 로그에서 `dependencies` 복사 단계가 `CACHED`, `application` 만 새로 생긴다 (수십 KB).
**왜**: 레이어는 내용이 같으면 재사용된다. push 할 때도 Harbor 에 이미 있는 레이어는 `Layer already exists` 로 건너뛴다 (5단계에서 확인).

> 실험: Dockerfile 의 `ARG IMAGE_TAG` 를 `FROM` 바로 아래로 옮기고 태그만 바꿔서 빌드해 보라. 모든 COPY 가 다시 실행된다.

---

## 3. 인프라를 올린다

```bash
bash cicd-pipeline/infra/up.sh
```

5단계가 진행된다: kind → Harbor(Helm, 첫 실행 5~10분) → 프로젝트/robot → kubeconfig → Jenkins.

**관찰**

```bash
kubectl get nodes
kubectl -n harbor get pods
cat cicd-pipeline/infra/.generated/harbor-robots.env    # robot 이름에 $ 가 그대로 있는가
kubectl -n cicd-lab get secret harbor-pull -o jsonpath='{.data.\.dockerconfigjson}' | base64 -d; echo
```

- Harbor UI http://localhost:30002 (admin / Harbor12345) → 프로젝트 `cicd` → **로봇 계정** 탭: `jenkins`, `puller` 권한 비교
- 프로젝트 **구성** 탭: "푸시 시 자동 스캔" 체크 확인
- Jenkins http://localhost:8088 (admin / admin) → Manage → Credentials: `harbor-robot`, `kubeconfig-lab`

---

## 4. Harbor 에 손으로 push 한다 (권한 관찰)

```bash
source cicd-pipeline/infra/.generated/harbor-robots.env

# pull 전용 robot 으로 push → 실패해야 정상
echo "$HARBOR_PULLER_SECRET" | docker login localhost:30002 -u "$HARBOR_PULLER_USER" --password-stdin
docker tag cicd-pipeline:manual localhost:30002/cicd/cicd-pipeline:manual-1
docker push localhost:30002/cicd/cicd-pipeline:manual-1
```

**관찰**: `unauthorized to access repository` — 같은 Harbor, 같은 프로젝트라도 robot 마다 권한이 다르다.

```bash
# push robot 으로
echo "$HARBOR_ROBOT_SECRET" | docker login localhost:30002 -u "$HARBOR_ROBOT_USER" --password-stdin
docker push localhost:30002/cicd/cicd-pipeline:manual-1
```

**관찰**: Harbor UI → 저장소 → 아티팩트의 **취약점** 열이 "스캔 중" → 결과로 바뀐다. 클릭하면 CVE 목록.

> 함정 실험: `docker login -u robot$cicd+jenkins ...` 를 따옴표 없이 쳐 보라. bash 가 `$cicd` 를 지워 `robot+jenkins` 로 로그인을 시도한다.

---

## 5. k8s 에 손으로 배포한다

```bash
cd cicd-pipeline/k8s/overlays/lab
sed -i 's|newTag: .*|newTag: "manual-1"|' kustomization.yaml
kubectl apply -k .
kubectl -n cicd-lab rollout status deployment/cicd-pipeline
git checkout kustomization.yaml     # 저장소는 원래대로
cd -
```

```bash
for i in $(seq 1 6); do curl -s localhost:30080/api/version; echo; done
```

**관찰**: `pod` 값이 두 개를 번갈아 나온다 (replicas 2, Service 가 분산). `imageTag` 는 `manual-1`.

```bash
kubectl -n cicd-lab describe pod -l app.kubernetes.io/name=cicd-pipeline | grep -A3 -E 'Image:|Events'
```

`Pulling image "localhost:30002/cicd/cicd-pipeline:manual-1"` → `Successfully pulled` — kind 노드가 pull 전용 robot 으로 Harbor 에서 받아 왔다.

---

## 6. Jenkins 파이프라인 첫 실행

**중요: Jenkins 는 `file:///repo` 의 main 브랜치 *커밋* 을 빌드한다.** 이 모듈을 먼저 커밋한다.

```bash
git add cicd-pipeline settings.gradle .gitattributes && git commit -m "feat: cicd-pipeline 모듈"
```

Jenkins → `cicd-pipeline` → **Build with Parameters** → 기본값 그대로 빌드.

**관찰** (Stage View 와 Console Output)
| 단계 | 볼 것 |
|---|---|
| Checkout | 빌드 이름이 `#1 1-<커밋8자리>` 로 바뀐다 |
| Test | 결과 화면에 Test Result 3개 |
| Image Build | `labels=` 에 revision = GIT_COMMIT |
| Push to Harbor | 두 번째 빌드부터 `Layer already exists` 가 대부분 |
| Scan Gate | `scan_status=Running` … `Success`, 심각도 요약 |
| Deploy | `deployment "cicd-pipeline" successfully rolled out` |
| Smoke Test | 6번 모두 imageTag = 이번 태그 |

```bash
kubectl -n cicd-lab rollout history deployment/cicd-pipeline
```

CHANGE-CAUSE 열에 `jenkins #1 1-xxxxxxxx` 가 남는다.

> Scan Gate 에서 멈췄다면: Critical 취약점이 실제로 있는 것이다. Harbor UI 에서 CVE 를 확인하고,
> 학습 목적이면 `MAX_CRITICAL` 을 올려 진행한다. 실무라면 베이스 이미지 갱신이 답이다.

---

## 7. 무중단 롤링 업데이트를 눈으로 본다

터미널 A — 계속 요청을 보낸다:

```bash
while true; do
  curl -s -o /dev/null -w '%{http_code} ' --max-time 2 localhost:30080/api/version
  curl -s --max-time 2 localhost:30080/api/version | sed -n 's/.*"imageTag":"\([^"]*\)".*"pod":"\([^"]*\)".*/\1 \2/p'
  sleep 0.3
done
```

터미널 B — Pod 변화를 본다:

```bash
kubectl -n cicd-lab get pods -w
```

코드를 아무거나 고쳐 커밋하고 Jenkins 를 다시 빌드한다.

**관찰**
- 터미널 A: `200` 만 나온다. 태그가 섞여 나오다 새 태그로 수렴한다
- 터미널 B: 새 Pod `0/1 Running` → `1/1` 이 된 **후에야** 옛 Pod 가 `Terminating`

**왜**: `maxUnavailable: 0` + readiness + preStop. ([LEARN 6.1, 6.3](LEARN.md#6-kubernetes-배포))

> 실험: base/deployment.yaml 에서 `preStop` 을 지우고 커밋 → 빌드. 터미널 A 에 가끔 `000`(연결 실패)이 보일 수 있다.
> 로컬 단일 노드에선 전파가 빨라 잘 안 보일 수 있다. 운영의 Ingress/LB 에선 확실히 보인다.

---

## 8. 고장난 릴리스 → 자동 롤백

터미널 A, B 를 그대로 둔다.

Jenkins → **Build with Parameters** → `SIMULATE_BROKEN_RELEASE` 체크 → 빌드.

**관찰**
- 터미널 B: 새 Pod 가 `0/1 Running` 에서 멈춘다. 재시작(RESTARTS)은 0 — liveness 는 UP 이니까
- 터미널 A: **계속 200, 옛 태그.** 사용자는 아무 일도 겪지 않는다
- Jenkins Deploy: 약 90초 후 `exceeded its progress deadline` → 실패
- Jenkins post failure: 진단 정보 출력 → `rollout undo` → 고장난 Pod 사라짐

```bash
kubectl -n cicd-lab describe pod <고장난-pod> | grep -A2 Readiness
#   Readiness probe failed: HTTP probe failed with statuscode: 503
kubectl -n cicd-lab rollout history deployment/cicd-pipeline
```

history 에 고장난 리비전이 남아 있고, 현재 리비전은 직전 정상 버전의 **새 번호**다 (undo 는 과거 리비전을 새 번호로 재사용한다).

**생각해 볼 것**: Jenkins 는 실패로 끝났고 클러스터는 복구됐다. 그런데 Git main 에는 여전히 그 커밋이 있다.
다음 빌드는? → [LEARN 6.5](LEARN.md#65-rollout-명령): undo 는 Git 을 되돌리지 않는다.

---

## 9. 이미지 pull 실패를 진단한다

**9-1. 없는 태그**

```bash
kubectl -n cicd-lab set image deployment/cicd-pipeline app=localhost:30002/cicd/cicd-pipeline:does-not-exist
kubectl -n cicd-lab get pods
kubectl -n cicd-lab describe pod <새-pod> | tail -8
```

`ErrImagePull` → `ImagePullBackOff`, 메시지 `not found`. 옛 Pod 는 살아 있다 (maxUnavailable 0).

```bash
kubectl -n cicd-lab rollout undo deployment/cicd-pipeline
```

**9-2. pull secret 없음**

```bash
kubectl -n cicd-lab delete secret harbor-pull
kubectl -n cicd-lab rollout restart deployment/cicd-pipeline
kubectl -n cicd-lab describe pod <새-pod> | tail -8
```

이번엔 메시지가 `401 Unauthorized` / `authorization failed`. **같은 ImagePullBackOff 라도 메시지가 원인을 말해준다.**

> 그런데 노드에 이미 이미지가 있으면 `IfNotPresent` 라 pull 을 안 해서 secret 이 없어도 뜰 수 있다.
> 그럴 땐 9-1 처럼 노드에 없는 태그(이전에 push 했지만 배포 안 한 태그)로 시도한다.

복구:

```bash
bash cicd-pipeline/infra/harbor/setup-project.sh     # secret 재생성 (멱등)
kubectl -n cicd-lab rollout undo deployment/cicd-pipeline
```

---

## 10. 설정만 바꾸는 배포

`k8s/base/kustomization.yaml` 의 `APP_RELEASE_GREETING=hello` 를 `hi` 로 바꾸고 커밋 → Jenkins 빌드.

```bash
curl -s localhost:30080/api/hello
kubectl -n cicd-lab get configmap
```

**관찰**: ConfigMap 이 `cicd-pipeline-config-<새 해시>` 로 하나 더 생기고 롤링 업데이트가 일어난다.
**왜**: configMapGenerator 의 해시 접미사가 Pod 템플릿을 바꾼다. ([LEARN 6.6](LEARN.md#66-kustomize-base--overlay))

---

## 11. 수동 롤백과 특정 리비전 복귀

```bash
kubectl -n cicd-lab rollout history deployment/cicd-pipeline
kubectl -n cicd-lab rollout history deployment/cicd-pipeline --revision=2   # 그 리비전의 이미지 확인
kubectl -n cicd-lab rollout undo deployment/cicd-pipeline --to-revision=2
curl -s localhost:30080/api/version
```

`revisionHistoryLimit: 5` 라서 더 오래된 리비전은 없다. 그보다 오래된 버전으로 돌아가야 한다면?
→ 이미지가 Harbor 에 남아 있으면 overlay 의 태그만 바꿔 apply. **Harbor retention 정책이 롤백 가능 범위를 정한다.**

---

## 12. 정리

```bash
bash cicd-pipeline/infra/down.sh
```

kind 클러스터(= Harbor 데이터), Jenkins 볼륨, 생성된 자격증명이 모두 삭제된다.

---

## 다음 단계 아이디어

- Harbor 프로젝트에 **Tag Immutability** 규칙 추가 → 같은 태그 재push 시도
- **prevent_vul** (취약 이미지 pull 차단) 켜고 Critical 이 있는 이미지 배포 → `412`
- Argo CD 를 kind 에 설치하고 Deploy 단계를 "매니페스트 커밋" 으로 교체 ([Jenkinsfile.k8s-agent](Jenkinsfile.k8s-agent) 의 Promote)
- Jenkinsfile 에 `input` 단계를 넣어 prod 승격 전 수동 승인
