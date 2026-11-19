package com.exam.cicd.health;

import com.exam.cicd.ReleaseProperties;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.stereotype.Component;

/**
 * readiness 그룹에만 포함되는 헬스 인디케이터. (application.yml 의 management.endpoint.health.group.readiness)
 *
 * 고장난 릴리스를 흉내 낸다:
 *   - 프로세스는 살아 있다     → liveness  UP   → kubelet 이 재시작하지 않는다
 *   - 트래픽을 받을 수 없다    → readiness DOWN → Service 엔드포인트에서 빠진다
 *
 * 결과적으로 RollingUpdate(maxUnavailable=0) 는 새 Pod 가 Ready 되기를 기다리다
 * progressDeadlineSeconds 를 넘기고, Jenkins 는 rollout status 실패를 보고 rollback 한다.
 * 그 동안 기존 Pod 는 계속 트래픽을 받는다 — 이것이 이 실습의 핵심 관찰 포인트다.
 *
 * 빈 이름 releaseCheckHealthIndicator → 헬스 컨트리뷰터 이름 "releaseCheck"
 */
@Component
public class ReleaseCheckHealthIndicator implements HealthIndicator {

    private final ReleaseProperties release;

    public ReleaseCheckHealthIndicator(ReleaseProperties release) {
        this.release = release;
    }

    @Override
    public Health health() {
        if (release.broken()) {
            return Health.down()
                    .withDetail("reason", "simulated broken release")
                    .withDetail("imageTag", release.imageTag())
                    .build();
        }
        return Health.up().withDetail("imageTag", release.imageTag()).build();
    }
}
