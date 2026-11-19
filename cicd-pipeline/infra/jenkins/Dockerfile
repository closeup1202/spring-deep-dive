# =============================================================================
# 실습용 Jenkins 컨트롤러 이미지
#
#   - JDK 17          : gradle 빌드/테스트 (jenkins 이미지에 포함)
#   - docker CLI      : 호스트 데몬 소켓으로 build/push (DooD: Docker-outside-of-Docker)
#   - docker buildx   : BuildKit 빌더 (없으면 deprecated 레거시 빌더로 떨어진다)
#   - kubectl         : kind 클러스터에 배포
#   - jq, curl        : Harbor API 로 스캔 결과 확인
#   - 플러그인 + JCasC : UI 클릭 없이 credential/job 까지 코드로 구성
#
# 운영에서는 컨트롤러에서 빌드를 돌리지 않는다 (executor 0, 빌드는 agent 에서).
# 여기서는 구성을 단순하게 하려고 컨트롤러가 직접 빌드한다. LEARN.md "에이전트 구성" 참고.
# =============================================================================
FROM jenkins/jenkins:lts-jdk17

USER root

ARG KUBECTL_VERSION=v1.31.4
ARG TARGETARCH=amd64

RUN apt-get update \
 && apt-get install -y --no-install-recommends jq curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" \
 && chmod +x /usr/local/bin/kubectl \
 # 호스트 저장소를 file:// 로 clone 할 때 소유자 불일치("dubious ownership") 경고를 끈다 (실습 한정)
 && git config --system --add safe.directory '*'

# 정적 바이너리라 이미지에서 복사만 하면 된다
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker/buildx-bin:latest /buildx /usr/libexec/docker/cli-plugins/docker-buildx

COPY plugins.txt /usr/share/jenkins/ref/plugins.txt
RUN jenkins-plugin-cli --plugin-file /usr/share/jenkins/ref/plugins.txt

COPY casc.yaml /usr/share/jenkins/ref/casc.yaml
ENV CASC_JENKINS_CONFIG=/usr/share/jenkins/ref/casc.yaml

# docker.sock 권한 문제를 피하려고 root 로 둔다. (실습 한정 — 소켓 접근 = 호스트 root 와 같다)
# USER jenkins
