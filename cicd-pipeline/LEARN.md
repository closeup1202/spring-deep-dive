# CI/CD 파이프라인: Jenkins → Docker → Harbor → Kubernetes

이 모듈은 **"커밋 하나가 어떻게 운영 Pod 가 되는가"** 를 끝까지 따라간다.
도구 사용법보다 **각 단계가 무엇을 보장하고, 어디서 깨지는가** 에 집중한다.

- 실습 순서는 [STEPS.md](STEPS.md)
- 기초 개념은 [container-docker/LEARN.md](../container-docker/LEARN.md), [kubernetes/LEARN.md](../kubernetes/LEARN.md)

## 목차

1. [전체 그림](#1-전체-그림)
2. [핵심 원칙 4가지](#2-핵심-원칙-4가지)
3. [Jenkins](#3-jenkins)
4. [Docker 이미지](#4-docker-이미지)
5. [Harbor](#5-harbor)
6. [Kubernetes 배포](#6-kubernetes-배포)
7. [Push 배포 vs GitOps](#7-push-배포-vs-gitops)
8. [증상별 진단 인덱스](#8-증상별-진단-인덱스)
9. [실무 체크리스트](#9-실무-체크리스트)
10. [모듈 파일 지도](#10-모듈-파일-지도)

---

## 1. 전체 그림

```
 개발자 ──git push──▶ Git
                       │ (webhook / poll)
                       ▼
 ┌──────────────────────── Jenkins ─────────────────────────┐
 │ Checkout → Test → Package → Image Build → Push → Scan →  │
 │                                     Deploy → Smoke Test  │
 │                                        └─ 실패: rollback │
 └──────┬──────────────────┬──────────────────────┬─────────┘
        │ docker build     │ docker push          │ kubectl apply
        ▼                  ▼                      ▼
   Docker 데몬  ──────▶  Harbor  ◀──── pull ──── Kubernetes
   (이미지 생성)       (저장/스캔/권한)            (실행/롤링/복구)
```

| 도구 | 책임 | 이 도구가 없으면 |
|---|---|---|
| **Jenkins** | 순서와 판정. "테스트 통과했나? 스캔 통과했나? 배포 끝났나?" | 사람이 순서를 기억하고 판단한다 → 빠뜨린다 |
| **Docker** | 실행 환경까지 포함한 불변 산출물(이미지) 생성 | "내 PC 에선 되는데" |
| **Harbor** | 이미지 저장 + **누가** push/pull 할 수 있는가 + **안전한가**(취약점) | Docker Hub/사설 registry:2 → 권한·스캔·감사 로그 없음 |
| **Kubernetes** | 원하는 상태(이미지 X 를 N 개)를 유지. 무중단 교체, 실패 감지 | 서버에 ssh 해서 jar 교체, 재시작 |

### 이 실습의 주소 문제

로컬에서 가장 헷갈리는 부분은 **같은 Harbor 를 누가 어떤 주소로 보느냐** 다.

| 주체 | Harbor 주소 | 이유 |
|---|---|---|
| 호스트 / Docker 데몬 (`docker push`) | `localhost:30002` | kind extraPortMappings |
| kind 노드 containerd (이미지 pull) | `localhost:30002` | 노드 자신의 NodePort |
| Jenkins 컨테이너 (`curl` Harbor API) | `cicd-lab-control-plane:30002` | 같은 docker 네트워크 `kind` |

Jenkins 컨테이너 안에서 `docker push localhost:30002/...` 가 되는 이유:
**docker CLI 는 Jenkins 안에 있지만, 실제 push 는 소켓 너머 호스트 데몬이 한다** (DooD).
그래서 "localhost" 는 Jenkins 컨테이너가 아니라 데몬 기준이다.

운영에서는 모두 `harbor.example.com` (TLS) 하나로 통일되므로 이 문제가 없다.
대신 **TLS 인증서 신뢰** 문제가 생긴다 (→ [8. 진단 인덱스](#8-증상별-진단-인덱스) x509).

---

## 2. 핵심 원칙 4가지

### 2.1 Build once, deploy many

```
❌ dev 배포 때 빌드, prod 배포 때 다시 빌드
   → 같은 커밋이어도 의존성 버전/베이스 이미지가 달라질 수 있다. dev 에서 검증한 것 ≠ prod 에 나간 것

✅ 한 번 만든 이미지(digest) 를 dev → stage → prod 로 "승격" 한다
   → 환경 차이는 이미지 밖(ConfigMap, Secret, overlay) 에만 둔다
```

이 모듈의 Jenkinsfile 은 `Test` 에서 통과한 소스로 `Package` 할 때 `-x test` 를 주고,
그 jar 를 그대로 이미지에 넣는다. Dockerfile 안에서 gradle 을 다시 돌리지 않는다.

### 2.2 태그는 불변이어야 한다

| 태그 | 문제 |
|---|---|
| `latest` | 지금 무엇이 떠 있는지 알 수 없다. rollback 대상도 없다. `IfNotPresent` 면 노드마다 다른 버전이 돈다 |
| `1.0.0` (앱 버전) | 같은 버전으로 재빌드하면 덮어쓰인다 |
| `dev`, `prod` (환경) | 환경 = 태그면 결국 `latest` 와 같다 |
| **`<빌드번호>-<커밋8자리>`** | 순서가 보이고, 커밋을 역추적할 수 있고, 재사용되지 않는다 ✅ |

더 엄격하게는 **digest(`@sha256:...`)** 로 배포한다. 태그는 사람용 별명이고 digest 가 진짜 신원이다.
Harbor 의 **Tag Immutability** 규칙을 켜면 같은 태그로 다시 push 하는 것 자체를 거부한다.

### 2.3 "배포 완료" 의 정의

```
kubectl apply 성공          → API 서버가 원하는 상태를 저장했다. 그뿐이다.
rollout status 성공         → 새 ReplicaSet 의 Pod 가 모두 Ready. 옛 Pod 는 모두 내려갔다.
smoke test 성공             → Service 로 들어온 요청을 실제로 새 버전이 처리한다. ✅ 여기까지가 배포
```

`kubectl apply` 직후 Jenkins 가 초록불이 되는 파이프라인은 **배포 실패를 알려주지 않는다**.

### 2.4 비밀값은 파이프라인 코드에 없다

- Harbor 비밀번호 → Jenkins Credential (`harbor-robot`) → `withCredentials` 블록 안에서만
- 클러스터 접근 → Jenkins Credential (`kubeconfig-lab`) → 임시 파일로만
- k8s 의 pull 자격증명 → `imagePullSecret` (pull 전용 robot)

---

## 3. Jenkins

### 3.1 Declarative Pipeline 구조

```groovy
pipeline {
  agent any                 // 어디서 실행하나
  options { ... }           // timeout, 동시 실행 금지, 로그 보관
  parameters { ... }        // 빌드 시 입력
  environment { ... }       // 모든 stage 공통 환경변수
  stages {
    stage('X') {
      when { ... }          // 조건부 실행
      steps { ... }
      post { always { ... } }   // stage 단위 후처리 (테스트 리포트 수집 등)
    }
  }
  post {                    // 파이프라인 단위 후처리
    always  { }             // 순서: always → changed/fixed/... → failure/success → cleanup
    failure { }             //       ↑ always 가 failure 보다 먼저다!
    cleanup { }             // 정말 마지막. cleanWs 는 여기
  }
}
```

### 3.2 비밀값과 Groovy 문자열 보간 — 가장 흔한 사고

```groovy
withCredentials([usernamePassword(credentialsId: 'harbor-robot',
                 usernameVariable: 'U', passwordVariable: 'P')]) {

    sh "docker login -u $U -p $P harbor"          // ❌ 큰따옴표: Groovy 가 먼저 값을 박아 넣는다
                                                   //    → 비밀번호가 명령 문자열 자체가 됨, ps 에 보임, Jenkins 경고

    sh 'echo "$P" | docker login -u "$U" --password-stdin harbor'   // ✅ 작은따옴표: 셸이 환경변수로 읽는다
}
```

| 구문 | 누가 `$X` 를 해석하나 |
|---|---|
| `sh "...$X..."` | Groovy (빌드 스크립트 문자열이 만들어질 때) |
| `sh '...$X...'` / `sh '''...'''` | 셸 (환경변수) |

규칙: **`sh` 는 기본 작은따옴표**. Groovy 값이 필요하면 `env.X = ...` 로 환경변수에 넣고 셸에서 읽는다.
Jenkinsfile 전체가 이 규칙을 따른다.

### 3.3 에이전트 구성과 이미지 빌드 방식

| 방식 | 구조 | 장점 | 단점 |
|---|---|---|---|
| **DooD** (이 실습) | 컨테이너에 docker CLI + 호스트 `docker.sock` 마운트 | 단순, 호스트 레이어 캐시 공유 | 소켓 = 호스트 root 권한. 빌드끼리 간섭. k8s(containerd) 노드엔 소켓이 없음 |
| **DinD** | 컨테이너 안에 docker 데몬 | 격리 | `--privileged` 필요, 캐시 매번 소멸, 스토리지 드라이버 중첩 문제 |
| **데몬리스 빌더** (BuildKit rootless, buildah) | k8s agent Pod 안에서 빌드 → 바로 push | 권한 최소, k8s 친화 | 캐시를 레지스트리에 따로 저장해야 함 |
| **Jib** (Gradle 플러그인) | Dockerfile 없이 gradle 이 이미지를 만들어 push | 데몬 불필요, 레이어 자동 최적화 | Java 전용, Dockerfile 수준의 자유도 없음 |

운영 Jenkins 는 보통:
- 컨트롤러는 **executor 0** (빌드를 돌리지 않는다. 플러그인/스크립트가 컨트롤러 JVM 을 죽이지 않게)
- **kubernetes 플러그인**이 빌드마다 agent Pod 를 생성/삭제
- 예시: [Jenkinsfile.k8s-agent](Jenkinsfile.k8s-agent)

> kaniko 는 오랫동안 표준이었지만 2025년에 원 저장소가 archive 되었다. 신규 구성이면 BuildKit 을 우선 검토한다.

### 3.4 Configuration as Code

[infra/jenkins/casc.yaml](infra/jenkins/casc.yaml) 하나로 관리자 계정, credential, job 까지 만든다.
UI 에서 클릭으로 만든 설정은 재현할 수 없고 리뷰할 수 없다.

- `job-dsl` 의 `pipelineJob` + `cpsScm` → Jenkinsfile 을 Git 에서 읽는 job
- `${ENV_VAR}`, `${readFileBase64:/path}` → 비밀값을 파일/환경변수로 주입 (casc.yaml 에는 없음)

---

## 4. Docker 이미지

[Dockerfile](Dockerfile) 의 결정 하나하나에 이유가 있다.

### 4.1 레이어 순서 = 캐시 효율

```
dependencies/            ~ 수십 MB   ← 의존성 바뀔 때만
spring-boot-loader/      ~ 수백 KB
snapshot-dependencies/   ~ 0
application/             ~ 수십 KB   ← 매 커밋 바뀜
```

fat jar 를 통째로 `COPY` 하면 코드 한 줄 고쳐도 수십 MB 레이어가 새로 생기고 push/pull 된다.
`-Djarmode=tools extract --layers` 로 나누면 **application 레이어만** 바뀐다. (STEPS 2단계에서 관찰)

같은 이유로 `ARG IMAGE_TAG` 는 **맨 아래**에 둔다. ARG 값이 바뀌면 그 이후 레이어의 캐시가 무효화되기 때문이다.

### 4.2 런타임 안전장치

| 설정 | 이유 |
|---|---|
| `USER 10001` (숫자) | root 컨테이너 탈출 = 노드 root. k8s `runAsNonRoot` 는 **숫자 UID** 여야 검증 가능 |
| `ENTRYPOINT ["java", ...]` (exec form) | java 가 PID 1 → SIGTERM 을 직접 받아 graceful shutdown |
| `-XX:MaxRAMPercentage=75` | 힙을 컨테이너 limit 비율로. `-Xmx` 고정이면 limit 변경 때마다 재빌드 |
| `-XX:+ExitOnOutOfMemoryError` | OOM 후 반쯤 죽은 JVM 대신 프로세스 종료 → k8s 가 재시작 |
| OCI 라벨 `revision` | `docker inspect` / Harbor UI 에서 이미지 → 커밋 역추적 |
| `.dockerignore` | 빌드 컨텍스트를 jar 하나로. 소스/비밀 파일이 이미지에 섞이는 사고 방지 |

### 4.3 Dockerfile 에서 gradle 빌드를 하지 않은 이유

멀티스테이지에서 `RUN ./gradlew bootJar` 를 하는 방식도 흔하다 (빌드 환경까지 컨테이너로 고정).
이 모듈에서 하지 않은 이유:
- Jenkins 가 테스트 리포트(junit XML)를 수집해야 한다
- "테스트를 통과한 그 jar" 가 이미지에 들어간다는 것이 명확하다
- gradle 캐시를 Jenkins 볼륨에 두는 편이 Docker 빌드 캐시보다 관리가 쉽다

---

## 5. Harbor

Docker Hub / `registry:2` 와 비교해 Harbor 가 주는 것: **프로젝트 단위 권한, robot 계정, 취약점 스캔, 정책, 감사 로그, 복제**.

### 5.1 프로젝트와 robot 계정

```
프로젝트 cicd (private)
  ├── robot$cicd+jenkins   push, pull      → Jenkins credential
  └── robot$cicd+puller    pull only       → k8s imagePullSecret
```

- **사람 계정을 CI 에 쓰지 않는다.** 퇴사/비밀번호 변경에 파이프라인이 깨지고, 권한이 너무 넓다.
- **push 와 pull 을 분리한다.** k8s Secret 은 네임스페이스 권한만 있으면 읽힌다. 거기에 push 권한이 있으면 클러스터 침해 → 레지스트리 오염.
- robot 비밀번호는 **생성 시 한 번만** 응답으로 준다. 잃어버리면 재발급(refresh) 해야 한다.
- 이름의 `$` 주의: `robot$cicd+jenkins`
  - bash 큰따옴표 `"robot$cicd+jenkins"` → `$cicd` 가 빈 값으로 치환 → `robot+jenkins`
  - docker compose `.env` 의 따옴표 없는 값도 똑같이 치환된다 → setup 스크립트가 작은따옴표로 저장하는 이유

### 5.2 취약점 스캔과 배포 차단

| 위치 | 방식 | 이 모듈 |
|---|---|---|
| 프로젝트 설정 `auto_scan` | push 즉시 Trivy 스캔 | ✅ setup-project.sh |
| 파이프라인 게이트 | API 로 결과 조회 → Critical 이 N 개 넘으면 실패 | ✅ Jenkinsfile `Scan Gate` |
| 프로젝트 설정 `prevent_vul` | 심각도 이상 이미지의 **pull 자체를 거부** (k8s 에서 ErrImagePull) | 실습 안 함. 최후 방어선 |

파이프라인 게이트만 있으면 누군가 수동으로 push 한 이미지는 막지 못한다.
`prevent_vul` 은 모든 경로를 막지만, 오늘 통과한 이미지가 내일 새 CVE 로 pull 불가가 될 수 있다
(→ 노드 장애 시 재스케줄된 Pod 가 뜨지 못함). 둘의 트레이드오프를 이해하고 쓴다.

### 5.3 운영에서 켜는 기능

| 기능 | 해결하는 문제 |
|---|---|
| **Tag Immutability** | 같은 태그 재push 로 "어제 그 이미지" 가 바뀌는 것 방지 |
| **Tag Retention** | 빌드마다 쌓이는 이미지 정리 (예: 최근 30개 + `prod-*` 영구 보관). 정리 후 GC 실행해야 디스크가 실제로 줄어든다 |
| **Proxy Cache** | Docker Hub 를 Harbor 경유로 pull → rate limit 회피, 외부 장애 격리 |
| **Replication** | 본사 Harbor → DR/리전 Harbor 복제 |
| **Cosign 서명** | "우리 파이프라인이 만든 이미지" 만 배포 (k8s admission 정책과 결합) |
| **Webhook** | push/scan 완료 이벤트 → 알림, 후속 파이프라인 |

---

## 6. Kubernetes 배포

### 6.1 무중단 롤링 업데이트의 조건

```yaml
strategy:
  rollingUpdate:
    maxUnavailable: 0   # 새 Pod 가 Ready 되기 전엔 옛 Pod 를 죽이지 않는다
    maxSurge: 1         # 한 번에 1개씩 추가
progressDeadlineSeconds: 90
```

replicas=2 일 때 흐름:

```
옛 2 / 새 0  → 새 1 생성 (surge)
옛 2 / 새 1(Ready 대기) ... readinessProbe 성공
옛 1 / 새 1  → 옛 1 종료, 새 1 생성
옛 1 / 새 2(Ready 대기) ... 성공
옛 0 / 새 2  ✅
```

**readiness 가 실패하면?** 새 Pod 가 영원히 Ready 되지 않음 → 옛 Pod 는 그대로 서비스 →
90초 후 `ProgressDeadlineExceeded` → `rollout status` 실패 → Jenkins 가 `rollout undo`.
**사용자는 장애를 겪지 않는다.** STEPS 7단계가 이것을 재현한다.

> `maxUnavailable: 25%`(기본값) + 나쁜 readiness 구현이면, 고장난 새 Pod 가 Ready 로 보고되는 순간 옛 Pod 가 내려간다.
> 롤링 업데이트의 안전성은 **readiness 가 진실을 말하는가** 에 달려 있다.

### 6.2 프로브 3종

| 프로브 | 질문 | 실패하면 | 이 모듈 |
|---|---|---|---|
| startup | 기동 끝났나? | 성공할 때까지 나머지 프로브 보류. 끝내 실패하면 재시작 | `/actuator/health/liveness`, 최대 120s |
| liveness | 고장 나서 재시작이 필요한가? | **컨테이너 재시작** | `livenessState` 만 |
| readiness | 지금 트래픽 받아도 되나? | **Service 엔드포인트에서 제외** (재시작 X) | `readinessState` + `releaseCheck` |

liveness 에 DB 체크를 넣으면: DB 장애 → 모든 Pod liveness 실패 → 전부 재시작 → 재시작 폭풍.
DB 장애는 재시작으로 고쳐지지 않는다. **외부 의존성은 readiness 에만.**

### 6.3 종료 타임라인 (graceful shutdown)

```
t=0   Pod 삭제 요청
      ├─ (A) 엔드포인트 제거 → kube-proxy / Ingress 에 전파 (수백 ms ~ 수 초, 비동기)
      └─ (B) preStop: sleep 5  ← A 가 퍼질 시간을 번다
t=5   SIGTERM → Spring: 새 요청 거절, 진행 중 요청 마무리 (최대 20s)
t≤25  프로세스 종료
t=30  terminationGracePeriodSeconds — 아직 살아 있으면 SIGKILL
```

preStop 이 없으면 (A) 가 전파되기 전에 앱이 닫혀, 그 틈에 들어온 요청이 connection refused 가 된다.
**preStop + graceful timeout < terminationGracePeriodSeconds** 를 반드시 지킨다.

### 6.4 이미지 pull

- `imagePullSecrets: harbor-pull` — 네임스페이스마다 필요하다 (ServiceAccount 에 붙이는 방법도 있다)
- 태그가 불변이면 `imagePullPolicy: IfNotPresent` 로 충분. 노드에 이미 있으면 Harbor 장애와 무관하게 뜬다
- Secret 의 `--docker-server` 값은 이미지 이름의 레지스트리 부분과 **글자 그대로** 같아야 한다 (`localhost:30002`)

### 6.5 rollout 명령

```bash
kubectl -n cicd-lab rollout status  deployment/cicd-pipeline   # 완료/실패까지 대기
kubectl -n cicd-lab rollout history deployment/cicd-pipeline   # CHANGE-CAUSE = 어노테이션
kubectl -n cicd-lab rollout undo    deployment/cicd-pipeline   # 직전 리비전으로
kubectl -n cicd-lab rollout undo    deployment/cicd-pipeline --to-revision=3
```

`rollout undo` 는 **Git 을 되돌리지 않는다.** 클러스터만 과거로 간다.
다음 배포에서 다시 문제의 버전이 나갈 수 있으므로, 원인 커밋을 revert 하는 것까지가 복구다.
(GitOps 에서는 undo 대신 Git revert 가 유일한 롤백 방법이다 — Argo CD 가 클러스터를 Git 으로 되돌리기 때문)

### 6.6 Kustomize base / overlay

```
k8s/base               환경 무관: Deployment, Service, 프로브, 보안 설정
k8s/overlays/lab       kind: NodePort, localhost:30002, change-cause
k8s/overlays/prod      운영: 사내 Harbor, replicas 3, PDB, HPA, 리소스 상향
```

`configMapGenerator` 는 이름에 내용 해시를 붙인다 → 설정만 바꿔도 Pod 템플릿이 바뀌어 롤링 업데이트가 일어난다.
해시 없는 ConfigMap 은 바꿔도 기존 Pod 가 옛 값(env 는 시작 시점에 고정)으로 계속 돈다.

---

## 7. Push 배포 vs GitOps

| | Push (이 실습의 Jenkinsfile) | Pull / GitOps (Argo CD, Flux) |
|---|---|---|
| 누가 클러스터를 바꾸나 | Jenkins 가 `kubectl apply` | 클러스터 안의 에이전트가 Git 을 보고 sync |
| CI 에 클러스터 자격증명 | **필요** (유출 시 클러스터 장악) | 불필요. CI 는 매니페스트 저장소에 커밋만 |
| 진실의 원천 | 마지막으로 apply 한 사람/잡 | Git |
| 드리프트(누가 손으로 고친 것) | 모른다 | 감지 + 자동 복구 |
| 롤백 | `rollout undo` | `git revert` |
| 배우기 | 쉽다. 흐름이 한 눈에 보인다 | 저장소 2개(앱/매니페스트), 도구 1개 추가 |

이 모듈은 흐름을 한 파이프라인에서 보이기 위해 Push 방식으로 구성했다.
운영형 Promote 단계는 [Jenkinsfile.k8s-agent](Jenkinsfile.k8s-agent) 의 `Promote (GitOps)` 참고.

---

## 8. 증상별 진단 인덱스

| 증상 | 어디서 | 원인 후보 | 확인 |
|---|---|---|---|
| `./gradlew: Permission denied` | Jenkins Test | gradlew 가 실행 권한 없이 커밋됨 (Windows) | `git ls-files -s gradlew` → 100644. `sh ./gradlew` 또는 `git update-index --chmod=+x gradlew` |
| `$'\r': command not found` | 셸 스크립트 | CRLF 로 체크아웃됨 | `.gitattributes` 의 `*.sh text eol=lf` |
| `unauthorized: unauthorized to access repository` | push | robot 권한 없음 / 이름의 `$` 가 잘림 | Jenkins 로그의 `-u` 값, Harbor 감사 로그 |
| `http: server gave HTTP response to HTTPS client` | push/pull | HTTP 레지스트리인데 insecure 설정 없음 | Docker: `insecure-registries`, containerd: `hosts.toml` |
| `x509: certificate signed by unknown authority` | push/pull | 사내 CA 를 신뢰하지 않음 | Docker: `/etc/docker/certs.d/<host>/ca.crt`, containerd: `hosts.toml` 의 `ca` |
| Pod `ErrImagePull` → `ImagePullBackOff` | k8s | 태그 없음 / pull secret 없음·오타 / 레지스트리 주소 불일치 | `kubectl describe pod` 의 Events. 메시지에 `not found` vs `401` vs `x509` |
| `412 Precondition Failed` (pull) | k8s | Harbor `prevent_vul` 정책이 차단 | Harbor 프로젝트 설정 / 스캔 결과 |
| Pod Running, `READY 0/1`, 재시작 없음 | k8s | readiness 실패 | `kubectl describe pod` → `Readiness probe failed: HTTP probe failed with statuscode: 503` |
| `CrashLoopBackOff` | k8s | 기동 중 예외 / liveness 실패 / OOMKilled | `kubectl logs --previous`, `describe` 의 `Last State: OOMKilled` |
| `rollout status` 가 `exceeded its progress deadline` | Jenkins Deploy | 새 Pod 가 시간 내 Ready 안 됨 | 위 두 행. Jenkins 가 자동 rollback |
| 배포는 성공했는데 옛 버전이 응답 | Smoke | `latest` + `IfNotPresent`, 또는 ConfigMap 변경 미반영 | `/api/version` 의 imageTag, `kubectl get pod -o jsonpath='{..image}'` |
| 배포 중 간헐적 502/connection refused | 운영 | preStop 없음 / readiness 늦게 실패 / maxUnavailable>0 | 6.3 종료 타임라인 |
| Jenkins `couldn't get current server API group list ... 127.0.0.1` | Deploy | kubeconfig 가 `--internal` 이 아님 | `infra/.generated/kubeconfig` 의 server 값 |
| `Scan Gate` 가 오래 Pending | Jenkins | Trivy 가 첫 실행에 취약점 DB 다운로드 중 / GitHub rate limit | `kubectl -n harbor logs deploy/harbor-trivy` (또는 statefulset) |

---

## 9. 실무 체크리스트

**파이프라인**
- [ ] 이미지 태그가 불변인가? (`latest` 배포 금지, Harbor Tag Immutability)
- [ ] 테스트한 산출물과 배포한 산출물이 같은가? (재빌드 금지)
- [ ] `sh` 안의 비밀값이 Groovy 보간되지 않는가? (`'''` 사용)
- [ ] 동시 배포를 막는가? (`disableConcurrentBuilds` 또는 `lock`)
- [ ] 성공 기준이 `apply` 가 아니라 `rollout status` + smoke test 인가?
- [ ] 실패 시 rollback 경로가 있고, **실제로 연습해 봤는가?**

**이미지**
- [ ] non-root, 숫자 UID
- [ ] exec form ENTRYPOINT (SIGTERM 전달)
- [ ] 힙은 비율(MaxRAMPercentage), limit 과 함께 설계
- [ ] 베이스 이미지 정기 갱신 (`--pull`, 스캔)

**Harbor**
- [ ] CI 는 robot 계정, push / pull 분리
- [ ] auto scan + 게이트, retention + GC 스케줄
- [ ] Docker Hub 의존 이미지는 proxy cache 경유

**Kubernetes**
- [ ] readiness 는 진실을 말하는가? liveness 에 외부 의존성이 없는가?
- [ ] `maxUnavailable: 0` (또는 의식적인 선택)
- [ ] preStop + graceful < terminationGracePeriodSeconds
- [ ] PDB (노드 drain 대비)
- [ ] `revisionHistoryLimit`, change-cause 로 이력 추적

---

## 10. 모듈 파일 지도

```
cicd-pipeline/
├── LEARN.md / STEPS.md
├── build.gradle                   bootJar(app.jar), build-info(gitCommit)
├── Dockerfile / .dockerignore     레이어드 jar, non-root, OCI 라벨
├── Jenkinsfile                    로컬 실습 파이프라인 (DooD + kubectl)
├── Jenkinsfile.k8s-agent          [참고] k8s agent + BuildKit + GitOps promote
├── src/
│   ├── api/VersionController      /api/version — 어떤 이미지/커밋/Pod 인가
│   └── health/ReleaseCheck...     고장난 릴리스 시뮬레이션 (readiness DOWN)
├── k8s/
│   ├── base/                      Deployment, Service, ConfigMap generator
│   └── overlays/{lab,prod}/
└── infra/
    ├── up.sh / down.sh            kind → Harbor → robot → Jenkins 일괄 구성/제거
    ├── kind/kind-config.yaml      포트 매핑, containerd registry 설정
    ├── harbor/values.yaml         Helm values (NodePort, HTTP)
    ├── harbor/setup-project.sh    프로젝트, robot 2개, imagePullSecret
    └── jenkins/                   이미지(Dockerfile, plugins.txt), casc.yaml, compose
```
