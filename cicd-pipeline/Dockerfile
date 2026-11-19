# =============================================================================
# cicd-pipeline 런타임 이미지
#
# 빌드 컨텍스트: cicd-pipeline/ (모듈 디렉터리)
# 전제:          ./gradlew :cicd-pipeline:bootJar 로 build/libs/app.jar 가 이미 있다
#
#   docker build -t cicd-pipeline:dev \
#     --build-arg IMAGE_TAG=dev --build-arg GIT_COMMIT=$(git rev-parse HEAD) \
#     cicd-pipeline
#
# 왜 이미지 안에서 gradle 빌드를 하지 않는가?
#   - CI 에서는 테스트 리포트(junit)와 jar 를 Jenkins 가 직접 수집해야 한다.
#   - "테스트를 통과한 그 jar" 가 그대로 이미지에 들어가야 한다 (빌드는 한 번만).
#   - 멀티스테이지 안에서 gradle 을 돌리는 방식도 흔하다. LEARN.md 의 비교 참고.
# =============================================================================

# ---- stage 1: fat jar 를 레이어별로 분해 -------------------------------------
FROM eclipse-temurin:17-jre-jammy AS extract
WORKDIR /work
COPY build/libs/app.jar app.jar
# Spring Boot 3.3+ 의 jarmode=tools. (구 방식 layertools 는 deprecated)
# dependencies / spring-boot-loader / snapshot-dependencies / application 4개 디렉터리가 생긴다.
RUN java -Djarmode=tools -jar app.jar extract --layers --launcher --destination extracted

# ---- stage 2: 런타임 ---------------------------------------------------------
FROM eclipse-temurin:17-jre-jammy

# root 로 돌리지 않는다. 숫자 UID 를 써야 k8s 의 runAsNonRoot 가 검증할 수 있다.
RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home app

WORKDIR /app

# 자주 안 바뀌는 것 → 자주 바뀌는 것 순서.
# 코드만 고치면 마지막 application 레이어(수십 KB)만 새로 push 된다.
COPY --from=extract /work/extracted/dependencies/          ./
COPY --from=extract /work/extracted/spring-boot-loader/    ./
COPY --from=extract /work/extracted/snapshot-dependencies/ ./
COPY --from=extract /work/extracted/application/           ./

# 컨테이너 메모리 limit 기준으로 힙을 잡는다. -Xmx 를 박으면 limit 을 바꿀 때마다 이미지를 다시 만들어야 한다.
# ExitOnOutOfMemoryError: OOM 난 JVM 이 좀비처럼 살아 있지 않고 죽어서 k8s 가 재시작하게 한다.
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75.0 -XX:+ExitOnOutOfMemoryError"

# ARG 는 가능한 한 아래에 둔다. 위에 두면 값이 바뀔 때마다(=매 빌드) 그 아래 레이어 캐시가 전부 깨진다.
ARG IMAGE_TAG=local
ARG GIT_COMMIT=unknown
ARG BROKEN_RELEASE=false

# 런타임에 "나는 어떤 이미지인가" 를 알 수 있게 한다 → /api/version
ENV APP_RELEASE_IMAGE_TAG=${IMAGE_TAG} \
    APP_RELEASE_BROKEN=${BROKEN_RELEASE}

# OCI 표준 라벨. Harbor UI 와 `docker inspect` 에서 이미지 → 커밋 역추적이 된다.
LABEL org.opencontainers.image.title="cicd-pipeline" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.version="${IMAGE_TAG}" \
      org.opencontainers.image.source="spring-deep-dive/cicd-pipeline"

USER 10001
EXPOSE 8080

# exec form: java 가 PID 1 이 되어 SIGTERM 을 직접 받는다 → graceful shutdown 이 동작한다.
# shell form(ENTRYPOINT java ...) 이면 sh 가 PID 1 이 되어 시그널이 전달되지 않을 수 있다.
ENTRYPOINT ["java", "org.springframework.boot.loader.launch.JarLauncher"]
