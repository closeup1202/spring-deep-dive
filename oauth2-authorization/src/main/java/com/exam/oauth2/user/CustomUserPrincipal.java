package com.exam.oauth2.user;

import org.springframework.security.core.AuthenticatedPrincipal;

import java.io.Serial;
import java.io.Serializable;

/**
 * 커스텀 인증 주체(Principal) 정의
 *
 * epki-auth의 EpkiPrincipal을 참고.
 * Spring Security에서 Authentication.getPrincipal()이 반환하는 객체.
 *
 * 실무(EPKI):
 *   - cn:       인증서 CN (주민등록번호 기반 식별자)
 *   - name:     사용자 실명
 *   - instCode: 소속 기관 코드
 *
 * 학습 모듈에서는 일반적인 사용자 정보로 대체:
 *   - userId:   사용자 고유 ID
 *   - username: 사용자명
 *   - role:     역할 (ROLE_USER, ROLE_ADMIN 등)
 *
 * Serializable을 구현하는 이유:
 *   Spring Security가 SecurityContext를 세션에 직렬화해 저장하기 때문.
 *   세션 기반 인증에서 Principal은 반드시 직렬화 가능해야 한다.
 */
public record CustomUserPrincipal(
        String userId,
        String username,
        String role
) implements AuthenticatedPrincipal, Serializable {

    @Serial
    private static final long serialVersionUID = 1L;

    public static CustomUserPrincipal of(String userId, String username, String role) {
        return new CustomUserPrincipal(userId, username, role);
    }

    /**
     * Authentication.getName() → principalName → JWT sub 클레임이 되는 값.
     *
     * 함정: AuthenticatedPrincipal(또는 java.security.Principal / UserDetails)을 구현하지 않으면
     *   AbstractAuthenticationToken.getName()이 이 메서드를 무시하고 principal.toString()을 쓴다.
     *   → sub = "CustomUserPrincipal[userId=..., username=..., role=...]" 가 되어버린다.
     *
     * sub는 "변하지 않는 고유 식별자"여야 하므로 실명(username)이 아니라 userId를 반환한다.
     */
    @Override
    public String getName() {
        return userId;
    }
}
