package com.exam.oauth2.exception;

import lombok.Getter;
import org.springframework.security.oauth2.core.OAuth2AuthenticationException;
import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.OAuth2ErrorCodes;

/**
 * 클라이언트 비즈니스 검증 실패 (비활성, 시크릿 만료 등)
 *
 * 왜 ApiException(RuntimeException) 이 아니라 OAuth2AuthenticationException 인가:
 *   RegisteredClientRepository.findByClientId() 는 OAuth2ClientAuthenticationFilter
 *   → ClientSecretAuthenticationProvider 안에서 호출된다.
 *   이 필터는 OAuth2AuthenticationException 만 잡아서 표준 에러 응답(401 {"error":"invalid_client"})을 만든다.
 *   그 밖의 RuntimeException 은 필터를 뚫고 올라가 서블릿 컨테이너가 500 으로 응답한다.
 *
 * 왜 응답에 상세 사유(비활성/만료)를 싣지 않나:
 *   findByClientId() 는 secret 검증 "전에" 호출된다. 즉 아직 누군지 모르는 호출자다.
 *   "이 client_id 는 존재하지만 비활성" 같은 정보를 주면 client_id 열거(enumeration)에 쓰일 수 있다.
 *   → 응답은 invalid_client 하나로 통일하고, 상세 사유(errorCode)는 서버 로그·테스트에서만 본다.
 */
@Getter
public class InvalidClientException extends OAuth2AuthenticationException {

    private final ErrorCode errorCode;

    public InvalidClientException(ErrorCode errorCode, String clientId) {
        super(new OAuth2Error(OAuth2ErrorCodes.INVALID_CLIENT),
                "[" + errorCode.getCode() + "] " + errorCode.getMessage() + " - " + clientId);
        this.errorCode = errorCode;
    }
}
