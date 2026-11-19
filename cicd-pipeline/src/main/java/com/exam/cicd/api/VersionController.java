package com.exam.cicd.api;

import com.exam.cicd.ReleaseProperties;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.info.BuildProperties;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.lang.management.ManagementFactory;
import java.time.Instant;

/**
 * 배포 파이프라인 실습의 "관찰 창".
 *
 * 롤링 업데이트 중에 이 엔드포인트를 계속 때리면
 * imageTag 와 pod 가 섞여 나오다가 새 값으로 수렴하는 것을 볼 수 있다.
 * Jenkins 의 Smoke Test 단계는 응답의 imageTag 가 방금 빌드한 태그와 같은지 검사한다.
 */
@RestController
@RequestMapping("/api")
public class VersionController {

    private final ReleaseProperties release;
    private final BuildProperties build;   // build-info 가 없으면(IDE 실행 등) null
    private final String pod;
    private final Instant startedAt;

    public VersionController(ReleaseProperties release, ObjectProvider<BuildProperties> build) {
        this.release = release;
        this.build = build.getIfAvailable();
        // k8s 에서 컨테이너의 HOSTNAME 은 Pod 이름이다
        this.pod = System.getenv().getOrDefault("HOSTNAME", "unknown");
        this.startedAt = Instant.ofEpochMilli(ManagementFactory.getRuntimeMXBean().getStartTime());
    }

    @GetMapping("/version")
    public VersionResponse version() {
        return new VersionResponse(
                build != null ? build.getVersion() : "dev",
                build != null && build.get("gitCommit") != null ? build.get("gitCommit") : "local",
                release.imageTag(),
                pod,
                startedAt
        );
    }

    @GetMapping("/hello")
    public String hello() {
        return release.greeting() + " from " + pod + " (" + release.imageTag() + ")";
    }

    public record VersionResponse(String version, String gitCommit, String imageTag, String pod, Instant startedAt) {
    }
}
