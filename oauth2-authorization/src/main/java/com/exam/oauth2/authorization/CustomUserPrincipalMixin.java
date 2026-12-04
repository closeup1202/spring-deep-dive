package com.exam.oauth2.authorization;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonTypeInfo;

/**
 * CustomUserPrincipal(record) 의 Jackson Mixin.
 *
 * - record 는 정규 생성자로 역직렬화되므로 @JsonCreator 불필요.
 * - getName() 이 "name" 속성으로 직렬화되므로, 읽을 때는 무시(ignoreUnknown).
 */
@JsonTypeInfo(use = JsonTypeInfo.Id.CLASS)
@JsonIgnoreProperties(ignoreUnknown = true)
abstract class CustomUserPrincipalMixin {
}
