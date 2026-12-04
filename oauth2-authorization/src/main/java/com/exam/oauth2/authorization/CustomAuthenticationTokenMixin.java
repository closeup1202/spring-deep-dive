package com.exam.oauth2.authorization;

import com.exam.oauth2.user.CustomUserPrincipal;
import com.fasterxml.jackson.annotation.JsonAutoDetect;
import com.fasterxml.jackson.annotation.JsonCreator;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonTypeInfo;
import org.springframework.security.core.GrantedAuthority;

import java.util.Collection;

/**
 * CustomAuthenticationToken 의 Jackson Mixin.
 *
 * 왜 필요한가:
 *   OAuth2Authorization.attributes 에는 로그인한 사용자의 Authentication(= CustomAuthenticationToken)이
 *   java.security.Principal 키로 저장된다. DB/Redis 에 JSON 으로 넣었다가 꺼내려면 역직렬화가 가능해야 한다.
 *
 * 왜 activateDefaultTyping(NON_FINAL) 로 대충 넘기면 안 되나:
 *   1) SecurityJackson2Modules 가 이미 "허용 목록(allowlist)" 기반 기본 타이핑을 켜 두었는데,
 *      activateDefaultTyping 은 이를 덮어써서 형식(WRAPPER_ARRAY)이 달라진다 → 저장한 JSON 을 다시 못 읽는다.
 *   2) 아무 클래스나 @class 로 역직렬화 허용 = Jackson 역직렬화 가젯 공격 표면.
 *   Spring Security 의 allowlist 는 "Mixin 이 등록된 클래스"를 허용하므로, Mixin 등록이 정석이다.
 *   (epki-auth 의 EpkiAuthenticationTokenMixin 과 같은 방식)
 */
@JsonTypeInfo(use = JsonTypeInfo.Id.CLASS)
@JsonAutoDetect(fieldVisibility = JsonAutoDetect.Visibility.ANY,
        getterVisibility = JsonAutoDetect.Visibility.NONE,
        isGetterVisibility = JsonAutoDetect.Visibility.NONE)
@JsonIgnoreProperties(ignoreUnknown = true)
abstract class CustomAuthenticationTokenMixin {

    // CustomAuthenticationToken 의 private 생성자(String, CustomUserPrincipal, Collection)에 대응
    @JsonCreator
    CustomAuthenticationTokenMixin(
            @JsonProperty("authCode") String authCode,
            @JsonProperty("principal") CustomUserPrincipal principal,
            @JsonProperty("authorities") Collection<? extends GrantedAuthority> authorities) {
    }
}
