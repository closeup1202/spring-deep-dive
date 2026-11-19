package com.exam.cicd;

import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * 이미지/배포 단계에서 주입되는 값들.
 *
 * <ul>
 *   <li>{@code imageTag}  : Dockerfile 의 ARG IMAGE_TAG → ENV APP_RELEASE_IMAGE_TAG 로 박힌다.
 *                          "이 프로세스는 어떤 이미지에서 떴는가" 를 런타임에 증명하는 값이다.</li>
 *   <li>{@code broken}    : 고장난 릴리스 시뮬레이션. true 면 readiness 가 DOWN 이 된다.
 *                          Jenkins 파라미터 SIMULATE_BROKEN_RELEASE 로 이미지에 박힌다.</li>
 *   <li>{@code greeting}  : ConfigMap 으로 바뀌는 값. 이미지는 그대로 두고 설정만 바꾸는 배포를 관찰한다.</li>
 * </ul>
 */
@ConfigurationProperties(prefix = "app.release")
public record ReleaseProperties(String imageTag, boolean broken, String greeting) {

    public ReleaseProperties {
        if (imageTag == null || imageTag.isBlank()) {
            imageTag = "local";
        }
        if (greeting == null) {
            greeting = "hello";
        }
    }
}
