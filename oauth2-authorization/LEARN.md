# OAuth2 Authorization Server 심층 학습

> 실무 프로젝트(epki-auth)를 분석해 Spring Authorization Server의 핵심 패턴을 정리한 학습 모듈.

---

## 목차

1. [OAuth2 개념 정리](#1-oauth2-개념-정리)
2. [Spring Authorization Server 아키텍처](#2-spring-authorization-server-아키텍처)
3. [두 개의 SecurityFilterChain 구조](#3-두-개의-securityfilterchain-구조)
4. [RegisteredClientRepository - 클라이언트 관리](#4-registeredclientrepository---클라이언트-관리)
5. [OAuth2AuthorizationService - 토큰 저장소](#5-oauth2authorizationservice---토큰-저장소)
6. [커스텀 인증 필터 + 프로바이더 패턴](#6-커스텀-인증-필터--프로바이더-패턴)
7. [JWT 토큰 커스터마이징](#7-jwt-토큰-커스터마이징)
8. [OIDC UserInfo 엔드포인트](#8-oidc-userinfo-엔드포인트)
9. [실무 적용 패턴 (epki-auth)](#9-실무-적용-패턴-epki-auth)
10. [테스트 가이드](#10-테스트-가이드)
11. [인가 흐름 보안 파라미터와 토큰 수명 관리](#11-인가-흐름-보안-파라미터와-토큰-수명-관리)

---

## 1. OAuth2 개념 정리

### OAuth2의 4가지 역할

```
┌──────────────┐    ┌──────────────────────────┐
│ Resource     │    │ Authorization Server (AS)  │
│ Owner        │───▶│  = 이 모듈                 │
│ (사용자)      │    │  - 사용자 인증              │
└──────────────┘    │  - 토큰 발급               │
                    │  - 클라이언트 검증           │
┌──────────────┐    └──────────────────────────┘
│ Client       │              │
│ (웹앱/서비스) │◀─────────────┘ (토큰)
└──────────────┘
        │ (Bearer 토큰)
        ▼
┌──────────────┐
│ Resource     │
│ Server       │
│ (API 서버)   │
└──────────────┘
```

### Grant Type(인가 방식) 비교

| Grant Type | 사용 시나리오 | 흐름 |
|-----------|-------------|------|
| **Authorization Code** | 사용자가 직접 로그인하는 웹/모바일 앱 | 사용자 → 로그인 → 인가코드 → 토큰 |
| **Client Credentials** | 서비스 간 통신 (사용자 없음) | 클라이언트 인증 → 토큰 |
| **Refresh Token** | 만료된 Access Token 갱신 | Refresh Token → 새 Access Token |
| **Device Code** | 입력이 불편한 기기 (TV, CLI) | 기기에 코드 표시 → 다른 기기로 로그인 → 기기가 폴링 |

**사라진 Grant Type (OAuth 2.1에서 제거):**

| Grant Type | 왜 없어졌나 | 대체 |
|---|---|---|
| Implicit | 토큰이 URL fragment로 바로 전달됨 → 브라우저 히스토리·Referer로 유출, RT 불가 | Authorization Code + PKCE |
| Password (ROPC) | Client가 사용자 비밀번호를 직접 받음 → 위임(delegation)이라는 OAuth의 목적 자체를 깨뜨림, MFA 불가 | Authorization Code |

> Spring AS는 처음부터 이 둘을 **지원하지 않는다.** "SPA라서 Implicit"은 옛날 얘기다.

### OAuth2 vs OIDC — 인가와 인증은 다르다

OAuth2는 **인가(authorization)** 프로토콜이다. "이 Client가 사용자 대신 API를 호출해도 되는가"만 다룬다.
Access Token은 **API(Resource Server)에게 보여주는 출입증**이지, Client에게 "이 사람이 누구인지" 알려주는 문서가 아니다.

OIDC(OpenID Connect)는 그 위에 **인증(authentication)** 계층을 얹은 것이다.

| | Access Token | ID Token |
|---|---|---|
| 프로토콜 | OAuth2 | OIDC (`scope=openid`일 때만 발급) |
| 받는 쪽(aud) | Resource Server | **Client** (aud = client_id) |
| 용도 | API 호출 (`Authorization: Bearer`) | "누가, 언제, 어떻게 로그인했나" 확인 |
| Client가 내용을 해석해도 되나 | ❌ (RS용 불투명 값으로 취급) | ✅ (서명 검증 후 읽으라고 주는 것) |
| 대표 클레임 | `scope`, `aud`, `client_id` | `sub`, `auth_time`, `nonce`, `sid`, `azp` |

OIDC가 OAuth2에 더한 것: `openid` 스코프, ID Token, `/userinfo`, `/.well-known/openid-configuration`(Discovery), `nonce`, RP-Initiated Logout.

**함정:**
- "Access Token을 디코딩해서 사용자 정보를 읽는" Client는 OAuth2를 인증으로 오용하는 것이다. AT 형식은 AS가 언제든 바꿀 수 있다(JWT → opaque).
- 반대로 ID Token을 API에 Bearer로 보내면 안 된다. aud가 client_id라서 RS가 aud를 검증하면 거부된다.

### Client 유형 — Confidential vs Public

| | Confidential | Public |
|---|---|---|
| 예 | 서버 사이드 웹앱, 백엔드 서비스 | SPA, 모바일/데스크톱 앱 |
| client_secret 보관 | 가능 (서버 안) | **불가능** (소스·바이너리에 박히면 공개된 것) |
| Client 인증 | `client_secret_basic`/`post`/`private_key_jwt` | `none` |
| 코드 가로채기 방어 | secret + PKCE(권장) | **PKCE 필수** |

Spring AS의 `ClientAuthenticationMethod`:

| 방식 | 전송 방법 | 비고 |
|---|---|---|
| `client_secret_basic` | `Authorization: Basic base64(id:secret)` | 가장 흔함. 이 모듈 기본 |
| `client_secret_post` | body에 `client_id`, `client_secret` | |
| `client_secret_jwt` | secret(HMAC)으로 서명한 JWT를 `client_assertion`으로 | secret이 네트워크에 안 실림 |
| `private_key_jwt` | **Client 개인키**로 서명한 JWT | AS는 공개키만 보관 → 금융권·공공 표준(FAPI)에서 선호 |
| `none` | client_id만 | public client. PKCE가 사실상 유일한 증명 |

> 왜 PKCE가 public client에 필수인가: secret이 없으니 /token에서 "처음 /authorize를 요청한 자가 맞는지"를 증명할 다른 수단이 없다. code_verifier가 **일회용 secret** 역할을 한다.

### Authorization Code Grant 흐름 (상세)

```
Client                    AS                        User
  │                        │                          │
  │─── GET /oauth2/authorize?client_id=...&scope=... ─▶│
  │                        │◀── 로그인 페이지 ─────────│
  │                        │    (미인증 시 redirect)    │
  │                        │                          │
  │                        │─── POST /oauth2/login ──▶│ (커스텀 인증)
  │                        │    authCode=xxx           │
  │                        │◀── 인증 완료 ─────────────│
  │                        │                          │
  │                        │─── (동의 화면) ──────────▶│
  │                        │◀── 동의 ─────────────────│
  │                        │                          │
  │◀── redirect redirect_uri?code=AUTH_CODE ─────────│
  │                        │                          │
  │─── POST /oauth2/token ─▶│
  │    code=AUTH_CODE       │
  │    client_id=...        │
  │    client_secret=...    │
  │◀── { access_token,      │
  │      refresh_token,      │
  │      id_token }         │
```

> 이 그림은 큰 흐름만 보여준다. 실제로는 /authorize에 `state`, `code_challenge`, `nonce`가 같이 실리고, 각각 누가 검증하는지는 [11장](#11-인가-흐름-보안-파라미터와-토큰-수명-관리)에서 다룬다.
> 핵심 구조: **브라우저를 거치는 구간(front channel)에는 code만** 실리고, **토큰은 서버 간 직접 통신(back channel, /token)으로만** 받는다. code가 새어도 Client 인증(secret/PKCE) 없이는 토큰이 안 나오는 이유다.

### 퀴즈

- Q. 모바일 앱을 `client_secret_basic` 클라이언트로 등록하고 secret을 앱에 넣었다. 무엇이 문제인가? → 앱을 디컴파일하면 secret이 나온다. 사실상 public client인데 confidential로 착각한 것. `none` + PKCE로 등록해야 한다.
- Q. Client가 사용자 이름을 화면에 표시하려고 Access Token을 디코딩해서 `username`을 읽는다. 무엇이 문제인가? → AT는 RS용이다. 사용자 정보는 **ID Token이나 /userinfo**에서 읽는다.
- Q. Authorization Code 흐름에서 토큰이 브라우저 URL에 한 번이라도 실리는가? → 아니다. URL에는 code만 실리고 토큰은 /token 응답 body로만 온다(Implicit과의 결정적 차이).

---

## 2. Spring Authorization Server 아키텍처

### 의존성 하나로 가능한 것들

```gradle
implementation 'org.springframework.boot:spring-boot-starter-oauth2-authorization-server'
```

이 단일 의존성이 제공하는 것:
- **JWT 발급/검증** (nimbus-jose-jwt)
- **OAuth2 엔드포인트** (/oauth2/authorize, /oauth2/token, /oauth2/jwks 등)
- **OIDC 지원** (/userinfo, /.well-known/openid-configuration)
- **토큰 인트로스펙션/폐기** (/oauth2/introspect, /oauth2/revoke)

### 핵심 인터페이스

```
RegisteredClientRepository   ← 클라이언트(앱) 정보 저장
OAuth2AuthorizationService   ← 인가 정보(토큰 등) 저장
OAuth2TokenCustomizer        ← JWT 클레임 커스터마이징
AuthorizationServerSettings  ← issuer, 엔드포인트 경로 설정
JWKSource                    ← JWT 서명 키 제공
```

### 제공되는 기본 구현체

| 인터페이스 | InMemory | JDBC | 커스텀 |
|-----------|---------|------|-------|
| `RegisteredClientRepository` | O | O | 이 모듈 |
| `OAuth2AuthorizationService` | O | O | 이 모듈 |
| `OAuth2AuthorizationConsentService` | O | O | - (기본 InMemory 사용) |

> **함정 — Consent 저장소:** 이 모듈은 `OAuth2AuthorizationConsentService` 빈을 등록하지 않아서 Spring AS가 **InMemory** 구현을 쓴다.
> 재시작하면 동의 기록이 사라지고(사용자가 동의 화면을 다시 봄), 서버가 2대 이상이면 A 서버에서 한 동의를 B 서버가 모른다.
> 클라이언트·인가 저장소만 DB/Redis로 옮기고 consent를 빠뜨리는 실수가 흔하다.

### 내부 동작 — 요청 하나가 처리되는 경로

Spring AS는 거의 모든 것을 **Spring Security의 Filter + AuthenticationProvider** 구조로 구현한다.
엔드포인트마다 전용 Filter가 있고, Filter는 요청을 "미인증 Authentication 객체"로 바꿔 `AuthenticationManager`에 넘긴다.
6장의 커스텀 로그인 필터와 **완전히 같은 패턴**이다.

```
POST /oauth2/token (grant_type=authorization_code)
  │
  ▼
OAuth2ClientAuthenticationFilter          ← ① Client 인증 (모든 토큰/인트로스펙션/폐기 엔드포인트 공통)
  │  Converter: Basic 헤더/body/client_assertion → OAuth2ClientAuthenticationToken
  │  Provider : ClientSecretAuthenticationProvider
  │             └ RegisteredClientRepository.findByClientId()  ← 4장의 커스텀 검증이 여기서 실행됨
  │             └ PasswordEncoder.matches(secret)
  │  실패 → 401 {"error":"invalid_client"}
  ▼
OAuth2TokenEndpointFilter                 ← ② grant_type별 분기
  │  Converter: grant_type 파라미터 → OAuth2AuthorizationCodeAuthenticationToken
  │  Provider : OAuth2AuthorizationCodeAuthenticationProvider
  │             ├ OAuth2AuthorizationService.findByToken(code, CODE)   ← 5장 저장소
  │             ├ code 만료/재사용/redirect_uri/PKCE 검증
  │             ├ OAuth2TokenGenerator.generate()  ×3 (access, refresh, id_token)
  │             │   └ DelegatingOAuth2TokenGenerator
  │             │       ├ JwtGenerator ── OAuth2TokenCustomizer.customize()  ← 7장
  │             │       ├ OAuth2AccessTokenGenerator (opaque 형식일 때)
  │             │       └ OAuth2RefreshTokenGenerator
  │             └ OAuth2AuthorizationService.save()
  ▼
OAuth2AccessTokenResponseHttpMessageConverter → JSON 응답
```

| 엔드포인트 | Filter | 대표 Provider |
|---|---|---|
| `/oauth2/authorize` | `OAuth2AuthorizationEndpointFilter` | `OAuth2AuthorizationCodeRequestAuthenticationProvider`, `OAuth2AuthorizationConsentAuthenticationProvider` |
| `/oauth2/token` | `OAuth2TokenEndpointFilter` | grant별: `...AuthorizationCode...`, `...ClientCredentials...`, `...RefreshToken...` |
| `/oauth2/introspect` | `OAuth2TokenIntrospectionEndpointFilter` | `OAuth2TokenIntrospectionAuthenticationProvider` |
| `/oauth2/revoke` | `OAuth2TokenRevocationEndpointFilter` | `OAuth2TokenRevocationAuthenticationProvider` |
| `/userinfo` | `OidcUserInfoEndpointFilter` | `OidcUserInfoAuthenticationProvider` |
| `/connect/logout` | `OidcLogoutEndpointFilter` | `OidcLogoutAuthenticationProvider` |

**이 구조를 알면 생기는 것 — 확장 지점이 보인다:**
- 새 grant type 추가(예: 토큰 교환) = Converter + Provider 한 쌍을 `tokenEndpoint(t -> t.accessTokenRequestConverter(..).authenticationProvider(..))`로 등록.
- 에러 응답 형식 변경 = 각 엔드포인트의 `errorResponseHandler`.
- 어떤 검증이 어디서 일어나는지 디버깅할 때 = 해당 Provider에 브레이크포인트.

### Access Token 형식 — JWT(self-contained) vs Opaque(reference)

```java
TokenSettings.builder()
    .accessTokenFormat(OAuth2TokenFormat.SELF_CONTAINED)  // 기본: JWT
    .accessTokenFormat(OAuth2TokenFormat.REFERENCE)       // 랜덤 문자열 (opaque)
```

| | JWT (SELF_CONTAINED) | Opaque (REFERENCE) |
|---|---|---|
| RS의 검증 방법 | JWKS 공개키로 **로컬에서** 서명·만료 확인 | 매 요청 AS의 `/oauth2/introspect` 호출 |
| AS 부하 | 없음 | 요청마다 발생 (캐시로 완화) |
| 즉시 폐기 | ❌ 만료까지 유효 | ✅ AS 저장소에서 지우면 즉시 무효 |
| 정보 노출 | payload는 누구나 디코딩 가능 (서명 ≠ 암호화) | 문자열만 보임 |
| 크기 | 수백 바이트~수 KB | 수십 바이트 |

> 실무 절충: **JWT + 짧은 수명(5~15분) + RT 회전.** 즉시 차단이 꼭 필요한 시스템(금융 등)은 opaque 또는 RS 쪽 블랙리스트.

### JWK — 서명 키 관리

이 모듈의 `TokenConfig.jwkSource()`는 **앱을 띄울 때마다 RSA 키 쌍을 새로 만든다.** 학습용으로는 편하지만:

| 상황 | 결과 |
|---|---|
| AS 재시작 | 새 키로 바뀜 → RS가 캐시한 공개키로는 기존 토큰 검증 실패 → **모든 사용자 강제 로그아웃** 효과 |
| AS 2대 이상 | 서버마다 키가 다름 → A가 서명한 토큰을 B의 JWKS로 검증 못 함 |

그래서 epki-auth는 **JWK 파일에서 고정 키를 로드**한다(`jwk.file-path`). 실무에서는 KMS/Vault 등에서 로드한다.

**키 로테이션과 `kid`:**
```
1) 새 키 K2 생성, JWKS에 K1과 K2를 함께 게시 (서명은 아직 K1)
2) RS들의 JWKS 캐시가 갱신될 시간만큼 대기
3) 서명을 K2로 전환 (JWT 헤더의 kid=K2)
4) K1으로 서명한 토큰이 모두 만료될 때까지 대기 → JWKS에서 K1 제거
```
RS는 JWT 헤더의 `kid`로 JWKS에서 어떤 공개키를 쓸지 고른다. 모르는 kid가 오면 JWKS를 다시 받아온다(Spring의 `NimbusJwtDecoder` 동작).

### 퀴즈

- Q. `RegisteredClientRepository.findByClientId()`는 `/oauth2/token` 처리 중 **어느 Filter 단계**에서 호출되는가? → `OAuth2ClientAuthenticationFilter`(Client 인증 단계). 토큰 발급 로직보다 먼저다.
- Q. AS를 재배포했더니 모든 API가 401을 반환한다. 사용자 토큰은 만료 전이다. 가장 유력한 원인은? → 매 기동마다 JWK를 새로 생성해서 서명 키가 바뀌었다.
- Q. JWT payload에 주민번호를 넣어도 서명되어 있으니 안전한가? → 아니다. 서명은 위변조 방지일 뿐, base64url 디코딩만 하면 누구나 읽는다.

---

## 3. 두 개의 SecurityFilterChain 구조

### 왜 두 개가 필요한가?

Spring AS의 OAuth2 엔드포인트(`/oauth2/*`)와 일반 로그인 페이지(`/login`)는
**서로 다른 보안 규칙**이 적용되어야 한다.

```java
// Chain 1 @Order(1): OAuth2 Authorization Server 전용
// 처리 경로: /oauth2/authorize, /oauth2/token, /userinfo 등
// 특징:
//   - 미인증 시 /login으로 redirect (브라우저 요청일 때만)
//   - 리소스 서버로도 동작: /userinfo 가 Bearer Access Token 을 요구하기 때문
//     (introspect/revoke 는 Bearer 가 아니라 Client 인증으로 보호됨)
//   - OAuth2 프로토콜 오류는 JSON으로 응답

@Bean
@Order(1)
public SecurityFilterChain authorizationServerSecurityFilterChain(HttpSecurity http) throws Exception {
    OAuth2AuthorizationServerConfigurer configurer = OAuth2AuthorizationServerConfigurer.authorizationServer();

    http.securityMatcher(configurer.getEndpointsMatcher())   // OAuth2 엔드포인트만 처리
        .with(configurer, authServer -> authServer
            .oidc(oidc -> oidc.userInfoEndpoint(ui -> ui.userInfoMapper(userInfoMapper)))
        )
        .exceptionHandling(e -> e
            .defaultAuthenticationEntryPointFor(
                new LoginUrlAuthenticationEntryPoint("/login"),
                new MediaTypeRequestMatcher(MediaType.TEXT_HTML)
            )
        )
        .oauth2ResourceServer(rs -> rs.jwt(Customizer.withDefaults()));

    return http.build();
}

// Chain 2 @Order(2): 기본 보안 (로그인 페이지, 커스텀 인증 등)
@Bean
@Order(2)
public SecurityFilterChain defaultSecurityFilterChain(HttpSecurity http) throws Exception {
    http.authorizeHttpRequests(auth -> auth
            .requestMatchers("/oauth2/login", "/login", "/error").permitAll()
            .anyRequest().authenticated()
        )
        .formLogin(Customizer.withDefaults())
        .addFilterBefore(customLoginFilter, UsernamePasswordAuthenticationFilter.class);

    return http.build();
}
```

### FilterChain 동작 원리

```
HTTP 요청
    │
    ▼
DispatcherServlet
    │
    ├─ GET /oauth2/authorize ──▶ Chain 1 (securityMatcher 매칭)
    ├─ POST /oauth2/token    ──▶ Chain 1
    ├─ GET /userinfo         ──▶ Chain 1
    │
    ├─ POST /oauth2/login    ──▶ Chain 2 (Chain 1 미매칭)
    ├─ GET /login            ──▶ Chain 2
    └─ 기타                  ──▶ Chain 2
```

### @Order의 중요성

```java
// @Order 숫자가 작을수록 먼저 검사
// FilterChainProxy 는 체인을 순서대로 보며 "securityMatcher 가 처음 매칭되는 체인 하나"만 실행한다.
//   → 한 요청이 두 체인을 모두 타는 일은 없다.
// Chain 1에 securityMatcher()가 없으면 모든 요청(anyRequest)을 가로채서 Chain 2 는 영영 실행되지 않음!

// 버전 차이 주의:
//   Spring AS 1.3 이하: OAuth2AuthorizationServerConfiguration.applyDefaultSecurity(http) 한 줄이
//                      securityMatcher 설정 + 엔드포인트 CSRF 제외 + authenticated() 를 다 해줬다.
//   Spring AS 1.4+ (Boot 3.4): applyDefaultSecurity 는 deprecated.
//                      authorizationServer() configurer + securityMatcher(getEndpointsMatcher()) 를 직접 쓴다.
//   → 인터넷 예제가 어느 버전 기준인지 확인할 것.
```

### 로그인 후 원래 /authorize 로 어떻게 돌아가나 — RequestCache

```
1) GET /oauth2/authorize?client_id=...      (Chain 1, 미인증)
   → ExceptionTranslationFilter 가 AuthenticationException 감지
   → RequestCache.saveRequest()  : 원래 URL 을 HttpSession 에 저장 (SavedRequest)
   → AuthenticationEntryPoint     : 302 /login

2) POST /oauth2/login?authCode=...           (Chain 2, CustomLoginFilter)
   → 인증 성공 → SecurityContext 를 세션에 저장
   → SavedRequestAwareAuthenticationSuccessHandler
       : 세션의 SavedRequest 를 꺼내 302 /oauth2/authorize?...&continue

3) GET /oauth2/authorize?...&continue        (Chain 1, 이제 인증됨)
   → 동의 화면 또는 바로 code 발급
```

- **세션(JSESSIONID)이 두 체인을 잇는 유일한 끈**이다. 1)과 2)에서 쿠키가 다르면(다른 브라우저, 쿠키 차단, 서버 간 세션 미공유) 로그인 후 `/`로 떨어진다.
- 그래서 AS를 여러 대 띄우면 **Spring Session(Redis)** 이 필요하다. epki-auth가 Redis에 Session을 두는 이유.
- epki-auth의 `LoginAccessFilter`가 "SavedRequest가 있는지"로 로그인 페이지 직접 접근을 막는 것도 이 구조를 이용한 것이다.

### 퀴즈

- Q. Chain 2를 `@Order(1)`, Chain 1을 `@Order(2)`로 바꾸면? → Chain 2는 securityMatcher가 없어서(=모든 요청) `/oauth2/token`까지 가로챈다. Client 인증 필터가 실행되지 않아 토큰 발급이 깨진다.
- Q. AS를 2대로 늘리고 L4에서 라운드로빈했더니, 로그인 후 가끔 `/`로 떨어진다. 원인은? → 1)의 SavedRequest와 2)의 로그인이 다른 서버로 갔다. 세션 공유(Spring Session) 또는 sticky session 필요.

---

## 4. RegisteredClientRepository - 클라이언트 관리

### RegisteredClient 구조

```java
RegisteredClient.withId(UUID.randomUUID().toString())
    .clientId("web-client")                              // 클라이언트 식별자
    .clientSecret("{bcrypt}$2a$...")                     // 시크릿 (BCrypt 인코딩)
    .clientAuthenticationMethod(CLIENT_SECRET_BASIC)     // 인증 방법
    .authorizationGrantType(AUTHORIZATION_CODE)          // 지원 그랜트 타입
    .redirectUri("https://app.example.com/callback")     // 허용 redirect URI
    .scope(OidcScopes.OPENID)                            // 지원 스코프
    .clientSettings(ClientSettings.builder()
        .requireAuthorizationConsent(true)               // 동의 화면 표시
        .requireProofKey(true)                           // PKCE 필수 (권장. 단 이 모듈의 web-client 는 실습 편의상 false)
        .build())
    .tokenSettings(TokenSettings.builder()
        .accessTokenTimeToLive(Duration.ofHours(1))
        .refreshTokenTimeToLive(Duration.ofDays(1))
        .reuseRefreshTokens(false)                       // 보안: 매번 새 RT 발급
        .build())
    .build();
```

### epki-auth의 커스텀 RegisteredClientRepository 패턴

```java
// EpkiRegisteredClientRepository implements RegisteredClientRepository
// → DB에서 클라이언트 조회 후 비즈니스 검증 추가

public RegisteredClient findByClientId(String clientId) {
    Client entity = repository.findByClientId(clientId)
            .orElseThrow(() -> new NoSuchClientIdException(clientId));

    validate(entity);  // ← 비즈니스 검증

    return clientHelper.toClient(entity, repository);
}

private void validate(Client client) {
    // 1. apiKeyStatusCode가 "01"이 아니면 차단 (비활성 클라이언트)
    if (!"01".equals(client.getApiKeyStatusCode())) {
        throw new NotAllowedStatusException(client.getClientId());
    }

    // 2. 프로덕션에서 테스트 키 차단
    if ("Y".equals(client.getTestKeyYn()) && profile.equals("prd")) {
        throw new NotAllowedKeyException(client.getClientId());
    }

    // 3. 만료 + 1일 grace period 이후 차단
    Instant expiredDate = client.getClientSecretExpiresAt().plus(1, ChronoUnit.DAYS);
    if (Instant.now().isAfter(expiredDate)) {
        throw new KeyExpiredException(client.getClientId());
    }
}
```

### ClientEntity ↔ RegisteredClient 변환

```
RegisteredClient (Spring AS 도메인 객체)
    ↕ ClientHelper
ClientEntity (JPA 엔티티 = DB 테이블)

변환이 복잡한 이유:
  - ClientSettings, TokenSettings: Map<String, Object> → JSON 문자열
  - ClientAuthenticationMethods: Set → 콤마 구분 문자열
  - AuthorizationGrantTypes: Set → 콤마 구분 문자열
  - Jackson 특수 모듈 필요 (OAuth2AuthorizationServerJackson2Module)
```

### 함정 — 검증 실패를 어떤 예외로 던지나

이 모듈은 처음에 검증 실패 시 `ApiException`(일반 `RuntimeException`)을 던졌고, 그 결과는 이랬다:

```bash
curl -s -w " %{http_code}" -X POST localhost:9090/oauth2/token -u service-client:wrong -d grant_type=client_credentials
# {"error":"invalid_client"} 401          ← secret 틀림: Spring AS 가 처리

curl -s -w " %{http_code}" -X POST localhost:9090/oauth2/token -u nobody:x -d grant_type=client_credentials
# {"status":500,"error":"Internal Server Error",...} 500   ← 미등록 client: 우리 ApiException (수정 전)
```

왜 500인가? `findByClientId()`는 2장에서 본 `ClientSecretAuthenticationProvider` 안에서 호출된다. `OAuth2ClientAuthenticationFilter`는 **`OAuth2AuthenticationException`만** 잡아서 표준 에러 응답(401 JSON)을 만들고, 그 밖의 `RuntimeException`은 그대로 위로 올라가 서블릿 컨테이너가 500으로 응답한다. 비활성 client도 같은 경로였다.

**수정 후 (현재 코드):**

| 상황 | 계약 / 처리 | 응답 (실측) |
|---|---|---|
| 미등록 client | `findByClientId`는 **null 반환** (interface javadoc: "if found, otherwise null") | `{"error":"invalid_client"}` 401 |
| 비활성·만료 client | `throw new InvalidClientException(ErrorCode.CLIENT_INACTIVE, clientId)` | `{"error":"invalid_client"}` 401 |
| secret 오류 | Spring AS 기본 처리 | `{"error":"invalid_client"}` 401 |

```java
// exception/InvalidClientException.java
public class InvalidClientException extends OAuth2AuthenticationException {   // ← 필터가 잡을 수 있는 타입
    private final ErrorCode errorCode;                                        // 상세 사유는 서버 쪽에만
    public InvalidClientException(ErrorCode errorCode, String clientId) {
        super(new OAuth2Error(OAuth2ErrorCodes.INVALID_CLIENT),               // 응답엔 invalid_client 만
              "[" + errorCode.getCode() + "] " + errorCode.getMessage() + " - " + clientId);
        this.errorCode = errorCode;
    }
}
```

**왜 응답에 "비활성"/"만료" 사유를 싣지 않나:** `findByClientId()`는 **secret 검증보다 먼저** 호출된다. 즉 아직 누군지 모르는 호출자다.
"이 client_id는 존재하지만 비활성"이라고 알려주면 client_id 열거(enumeration)에 쓰인다. 그래서 세 경우 모두 응답을 `invalid_client` 하나로 통일하고, 구분은 서버 로그(`Inactive client blocked: ...`)와 테스트(`getErrorCode()`)에서만 한다.

> 표준 OAuth2 Client 라이브러리는 `{"error":"invalid_client"}` 형식을 기대한다. 500은 Client 입장에서 "AS 장애"로 보여서 재시도 폭주를 부를 수 있다.
> `findById()`도 토큰 갱신·조회 중 호출되며 같은 검증을 한다. 그래서 client를 비활성화하면 **이미 발급된 RT로 갱신하는 것도** 막힌다(의도된 동작).

### 퀴즈

- Q. 수정 전 코드에서, 비활성 client가 /token을 호출하면 응답 코드는? → **500.** `ApiException`은 `OAuth2AuthenticationException`이 아니라서 필터가 처리하지 못했다.
- Q. 비활성 client에 `{"error":"invalid_client","error_description":"client is inactive"}`를 주면 친절하지 않나? → secret 검증 전이라 아무나 client_id 존재·상태를 탐색할 수 있다. 사유는 로그로.
- Q. `client_secret_expires_at`이 지났는데 grace period 1일을 두는 이유는? → 만료 당일 secret 교체가 늦은 연계 시스템이 즉시 전면 장애가 나는 것을 막기 위해. 대신 만료 임박 알림 체계가 함께 있어야 한다.

---

## 5. OAuth2AuthorizationService - 토큰 저장소

### OAuth2Authorization 생명주기

```
[Authorization Code 흐름]

1-a. GET /oauth2/authorize (사용자 인증 성공, 동의 필요)
   → save(Authorization { state=AS가 만든 consent용 state, 요청 정보, principal })
     ※ 이 state 는 Client 의 state 가 아니라 동의 화면 form 에 숨겨진 AS 내부 값

1-b. POST /oauth2/authorize (동의 제출)
   → findByToken(state, STATE)
   → save(Authorization { authCode=yyy })        ← 같은 레코드에 code 추가, state 제거

2. POST /oauth2/token code=yyy (코드 교환)
   → findByToken(yyy, CODE)
   → save(Authorization { code 무효화 표시, accessToken=aaa, refreshToken=bbb, idToken })

3. GET /resource (API 호출, JWT Access Token)
   → AS 는 호출되지 않는다!  RS 가 JWKS 공개키로 서명·만료만 로컬 검증
   (findByToken(aaa, ACCESS_TOKEN) 이 불리는 건 /oauth2/introspect, /userinfo, opaque 토큰일 때)

4. POST /oauth2/token grant_type=refresh_token (토큰 갱신)
   → findByToken(bbb, REFRESH_TOKEN)
   → save(Authorization { accessToken=ccc, refreshToken=ddd }) ← reuseRefreshTokens=false
     ※ 레코드 하나에 AT/RT 슬롯이 하나씩이라 aaa, bbb 는 덮어써져 사라진다

5. POST /oauth2/revoke (토큰 폐기)
   → findByToken → 해당 토큰에 invalidated=true 메타데이터 표시 후 save()
     (레코드를 지우는 remove() 는 Spring AS 가 code 만료 정리 등에서 쓴다)
```

**핵심: OAuth2Authorization 하나 = "사용자 × Client 의 인가 1건".** 그 안에 state/code/AT/RT/ID Token 슬롯이 있고, 흐름이 진행되며 같은 레코드가 갱신된다.
그래서 저장소는 **5가지 값 어느 것으로든 찾을 수 있어야** 하고(epki-auth의 `findByXxxValue` 5종), Redis 구현에서는 각 값에 `@Indexed`가 붙는다.

**실측으로 확인한 것 (10장 스크립트):**

| 행동 | 결과 | 이유 |
|---|---|---|
| RT로 갱신 후, 이전 AT를 introspect | `{"active":false}` | 레코드의 AT 슬롯이 새 AT로 덮어써져서 이전 AT를 못 찾음 |
| 같은 이전 AT로 JWT 검증하는 RS 호출 | **통과** (만료 전까지) | RS는 AS 저장소를 보지 않음 |
| 같은 code로 /token 두 번 | 두 번째 `invalid_grant` + **첫 번째에서 발급된 AT도 active=false** | Spring AS가 code 재사용을 감지하면 발급 토큰을 무효화 (로그: `Invalidated authorization token(s) previously issued`) |

### epki-auth의 Redis 기반 구현 vs 이 모듈의 JPA 기반 구현

```java
// epki-auth: Redis 저장소
@Repository
public interface AuthorizationRepository extends CrudRepository<Authorization, String> {
    Optional<Authorization> findByState(String state);
    Optional<Authorization> findByAuthorizationCodeValue(String code);
    Optional<Authorization> findByAccessTokenValue(String token);
    Optional<Authorization> findByRefreshTokenValue(String token);
    Optional<Authorization> findByOidcIdTokenValue(String token);
}
// Authorization 엔티티: @RedisHash + @Indexed + @TimeToLive

// 이 모듈: JPA(H2) 저장소
@Repository
public interface AuthorizationJpaRepository extends JpaRepository<AuthorizationEntity, String> {
    Optional<AuthorizationEntity> findByState(String state);
    // ...동일 메서드
}
```

### Jackson 모듈 등록이 필요한 이유

```java
// OAuth2Authorization.attributes에는 복잡한 Spring Security 객체들이 저장됨:
// - EpkiAuthenticationToken (사용자 인증 정보)
// - Map<String, Object> (추가 속성)

// 기본 Jackson으로는 역직렬화 불가 → 전용 모듈 등록 필요
objectMapper.registerModules(SecurityJackson2Modules.getModules(classLoader));
objectMapper.registerModule(new OAuth2AuthorizationServerJackson2Module());

// epki-auth: 커스텀 토큰도 Mixin으로 등록
objectMapper.addMixIn(EpkiAuthenticationToken.class, EpkiAuthenticationTokenMixin.class);

// 이 모듈: 같은 방식 (authorization/CustomAuthenticationTokenMixin, CustomUserPrincipalMixin)
objectMapper.addMixIn(CustomAuthenticationToken.class, CustomAuthenticationTokenMixin.class);
objectMapper.addMixIn(CustomUserPrincipal.class, CustomUserPrincipalMixin.class);
```

**왜 Mixin이 필요한가 — Spring Security의 allowlist:**
`SecurityJackson2Modules`를 등록하면 ObjectMapper에 **허용 목록 기반 기본 타이핑**이 켜진다. JSON의 `"@class"` 값을 보고 객체를 만들되,
① Spring Security가 아는 클래스, ② **Mixin이 등록된 클래스**, ③ Jackson 어노테이션이 붙은 클래스만 허용한다.
이렇게 막는 이유는 **Jackson 역직렬화 가젯 공격**: DB에 `"@class":"악성 클래스"`가 들어가면 꺼낼 때 임의 코드가 실행될 수 있다.

Mixin 작성 요령 (`CustomAuthenticationTokenMixin` 참고):
- `@JsonTypeInfo(use = CLASS)` — `@class` 기록
- `@JsonAutoDetect(fieldVisibility = ANY, getterVisibility = NONE)` — getter 대신 필드로 직렬화
- `@JsonCreator` 생성자 — 대상 클래스의 (private이어도 됨) 생성자와 **파라미터 타입이 같게**
- `@JsonIgnoreProperties(ignoreUnknown = true)` — 읽을 때 남는 속성 무시

> **함정 (실제로 이 모듈에 있던 버그):** Mixin을 쓰기 귀찮아서 `objectMapper.activateDefaultTyping(..., NON_FINAL)`을 호출했었다.
> 이것은 Security 모듈의 allowlist 타이핑을 **덮어쓰고 형식도 바꿔서**(`WRAPPER_ARRAY`), 저장한 JSON을 다시 읽을 때
> `MismatchedInputException: expected START_ARRAY ... for class java.util.Map` 이 났다.
> 증상: 로그인까지는 되는데 **동의 화면 제출(POST /oauth2/authorize)에서 500**. 저장(write)은 성공하고 조회(read)에서만 터지기 때문에, 1-a 단계는 통과하고 1-b에서 처음 드러난다.
> 게다가 allowlist가 꺼지니 보안상으로도 더 나쁘다. → Mixin 등록으로 수정함.

### Redis가 더 적합한 이유 (실무 관점)

| 항목 | Redis | JPA(DB) |
|------|-------|---------|
| TTL 자동 삭제 | ✅ 내장 | ❌ 배치 필요 |
| 성능 | ✅ 인메모리 | ⚠️ 네트워크 I/O |
| 수평 확장 | ✅ 클러스터 | ⚠️ 복잡 |
| 영속성 | ⚠️ 선택적 | ✅ 기본 제공 |

> TTL 값 정하기: 레코드는 **가장 오래 사는 토큰(보통 RT)** 만큼 살아야 한다. epki-auth가 `authorization-ttl`과 `refresh-token-timeout`을 같은 43200초로 두는 이유. TTL을 AT 수명에 맞추면 RT로 갱신하려는 순간 레코드가 이미 없다.
> JPA로 갈 때는 만료 레코드 정리 배치(`@Scheduled` + `DELETE ... WHERE refresh_token_expires_at < now()`)가 필요하다. 이 모듈은 H2 메모리 DB라 생략했다.

### 퀴즈

- Q. Resource Server가 JWT Access Token을 받을 때마다 `OAuth2AuthorizationService.findByToken()`이 호출되는가? → **아니다.** RS는 공개키로 로컬 검증한다. 저장소 조회는 introspect·userinfo·opaque 토큰일 때만.
- Q. RT로 갱신한 직후, 이전 Access Token을 introspect하면? JWT로 검증하는 RS에 보내면? → introspect는 `active:false`(레코드에서 덮어써짐), RS는 **통과**(서명·만료만 봄). 같은 토큰인데 답이 갈린다.
- Q. Redis TTL을 AT 수명(1시간)에 맞췄다. 2시간 뒤 RT로 갱신하면? → 레코드가 지워져 RT를 못 찾음 → `invalid_grant` → 재로그인.
- Q. `activateDefaultTyping(NON_FINAL)`을 켰더니 저장은 되는데 조회 때 예외가 났다. 왜 저장 때는 괜찮았나? → 쓰는 쪽은 어떤 형식으로든 JSON을 만든다. 쓴 형식과 읽을 때 기대하는 형식이 다르다는 건 **읽을 때** 처음 드러난다.

---

## 6. 커스텀 인증 필터 + 프로바이더 패턴

### epki-auth의 EPKI 인증 흐름

```
외부 EPKI 인증 시스템
    │ 인증서 검증 완료
    │ authInfo(cn, name, instCode) → Redis에 저장
    │ authCode 발급
    │
    ▼ (브라우저 redirect)
POST /oauth2/authenticate?authCode=xxx
    │
    ▼
EpkiAuthenticationFilter (AbstractAuthenticationProcessingFilter 상속)
    │ validateRequest() - POST만 허용, Referer 도메인 검증
    │ authCode 파라미터 추출
    │ AuthCodeValidator → Redis에서 authCode로 AuthInfo 조회+삭제
    │ EpkiAuthenticationToken(cn, name, instCode) 생성 (미인증)
    │
    ▼
ProviderManager
    │ supports(EpkiAuthenticationToken.class) == true
    │
    ▼
EpkiAuthenticationProvider
    │ EpkiPrincipal(cn, name, instCode) 생성
    │ EpkiAuthenticationToken(principal) 반환 (인증완료)
    │
    ▼
SecurityContext에 저장
    │
    ▼
SavedRequestAwareAuthenticationSuccessHandler
    → 원래 /oauth2/authorize로 redirect
```

### AbstractAuthenticationProcessingFilter가 제공하는 것

```java
// 직접 구현 필요: attemptAuthentication()
public Authentication attemptAuthentication(request, response) throws AuthenticationException {
    // 1. 요청 검증
    // 2. 파라미터 추출
    // 3. 미인증 토큰 생성
    // 4. AuthenticationManager.authenticate() 호출
    return getAuthenticationManager().authenticate(token);
}

// 자동으로 처리됨:
// - requiresAuthentication(): URL 매처로 이 필터가 처리할지 결정
// - successfulAuthentication(): SecurityContext 저장 + successHandler 호출
// - unsuccessfulAuthentication(): SecurityContext 초기화 + failureHandler 호출
```

### AuthenticationProvider.supports() 의 중요성

```java
// ProviderManager는 등록된 모든 Provider를 순서대로 확인
// → supports(authentication.getClass()) == true인 Provider에만 위임

public boolean supports(Class<?> authentication) {
    // CustomAuthenticationToken과 그 서브클래스만 처리
    return CustomAuthenticationToken.class.isAssignableFrom(authentication);
}

// 결과:
// - CustomAuthenticationToken → CustomAuthenticationProvider 처리
// - UsernamePasswordAuthenticationToken → DaoAuthenticationProvider 처리
// - 해당 Provider 없음 → ProviderNotFoundException
```

### 함정 — `Authentication.getName()` 이 무엇을 반환하나 (= JWT `sub`)

Spring AS는 `authentication.getName()`을 **principalName**으로 저장하고, 이것이 Access Token·ID Token의 **`sub` 클레임**이 된다.
`AbstractAuthenticationToken.getName()`의 실제 구현:

```java
public String getName() {
    if (getPrincipal() instanceof UserDetails ud)            return ud.getUsername();
    if (getPrincipal() instanceof AuthenticatedPrincipal ap) return ap.getName();
    if (getPrincipal() instanceof Principal p)               return p.getName();
    return (getPrincipal() == null) ? "" : getPrincipal().toString();   // ← 셋 다 아니면 toString()!
}
```

이 모듈의 `CustomUserPrincipal`은 처음에 `getName()` 메서드만 있고 **인터페이스는 구현하지 않았다.** 그래서 메서드가 무시되고
`sub = "CustomUserPrincipal[userId=user001, username=홍길동, role=ROLE_USER]"` 가 되는 버그가 있었다.
→ `implements AuthenticatedPrincipal`을 추가해 수정했다.

**`sub`에는 무엇을 넣어야 하나:** OIDC는 sub를 "이 AS 안에서 **절대 재할당되지 않는** 고유 식별자"로 정의한다.
- 실명(username): 동명이인, 개명 → ❌
- 이메일: 변경 가능 → ❌ (그래서 별도 `email` 클레임이 있다)
- 내부 userId / UUID → ✅ (이 모듈은 `userId`를 반환하도록 수정)
- EPKI의 cn: 인증서 재발급 시 바뀌는지 확인이 필요한 지점.

### 퀴즈

- Q. 커스텀 principal 클래스에 `getName()`만 만들고 인터페이스를 안 붙였다. sub는? → `toString()` 결과. record면 `ClassName[field=...]` 전체가 sub에 들어간다(개인정보 노출까지).
- Q. `AbstractAuthenticationProcessingFilter`를 상속한 필터에서 인증 성공 후 SecurityContext를 세션에 저장하는 건 누구 책임인가? → 부모 클래스의 `successfulAuthentication()` → `SecurityContextRepository.saveContext()`. 직접 `SecurityContextHolder.setContext()`만 하고 끝내면 다음 요청(3장의 3단계)에서 인증이 사라진다.

---

## 7. JWT 토큰 커스터마이징

### 기본 JWT 클레임 (Spring AS 자동 추가)

```json
{
  "iss": "http://localhost:9090",
  "sub": "user001",          // principalName
  "aud": ["web-client"],
  "exp": 1700000000,
  "iat": 1699996400,
  "jti": "uuid-...",
  "scope": "openid read"
}
```

### 커스텀 클레임 추가 (OAuth2TokenCustomizer)

```java
@Component
public class CustomTokenCustomizer implements OAuth2TokenCustomizer<JwtEncodingContext> {

    @Override
    public void customize(JwtEncodingContext context) {
        // Access Token에만 커스텀 클레임 추가
        if (!OAuth2TokenType.ACCESS_TOKEN.equals(context.getTokenType())) return;

        Authentication principal = context.getPrincipal();

        // Authorization Code Grant: 사용자 정보 추가
        if (principal instanceof CustomAuthenticationToken token
                && token.getPrincipal() instanceof CustomUserPrincipal user) {

            context.getClaims().claims(claims -> {
                claims.put("user_id", user.userId());
                claims.put("username", user.username());
                claims.put("role", user.role());
            });
        }
        // Client Credentials: 추가 클레임 없음 (서비스 간 통신)
    }
}
```

### epki-auth의 JWT 커스터마이징

```java
// JwtTokenCustomizerService - EPKI 인증서 정보를 JWT에 추가
public void customize(JwtEncodingContext context) {
    if (OAuth2TokenType.ACCESS_TOKEN.equals(context.getTokenType())) {
        context.getClaims().claims((claims) -> {
            Authentication authentication = context.getPrincipal();
            if (authentication.getPrincipal() instanceof EpkiPrincipal epkiPrincipal) {
                claims.put("name", epkiPrincipal.name());        // 사용자 실명
                claims.put("cn", epkiPrincipal.cn());           // 인증서 CN (식별자)
                claims.put("instCode", epkiPrincipal.instCode()); // 기관 코드
            }
        });
    }
}
```

### 결과 JWT (실제 발급된 값, test-code-001 로그인)

```json
// Access Token payload
{
  "iss": "http://localhost:9090",
  "sub": "user001",                         // getName() = userId
  "aud": "web-client",
  "nbf": 1796349787, "iat": 1796349787, "exp": 1796353387,
  "jti": "a97123b9-...",
  "scope": ["read", "openid", "profile"],   // JWT 안에서는 배열 (introspect 응답에서는 "read openid profile" 문자열)
  "user_id": "user001",                     // ↓ CustomTokenCustomizer 가 추가
  "username": "홍길동",
  "role": "ROLE_USER"
}

// ID Token payload — 커스텀 클레임 없음 (Customizer 가 ACCESS_TOKEN 만 처리)
{
  "iss": "http://localhost:9090",
  "sub": "user001",
  "aud": "web-client",                      // ID Token 의 aud 는 항상 client_id
  "azp": "web-client",
  "auth_time": 1796349786,                  // 사용자가 실제로 로그인한 시각
  "nonce": "n1",                            // /authorize 에 보낸 nonce 그대로
  "sid": "t2vxWevD...",                     // AS 세션 ID (로그아웃에 사용)
  "iat": 1796349787, "exp": 1796351587, "jti": "d0a05691-..."
}
```

### 어떤 클레임을 어디에 넣을까

| 넣을 곳 | 기준 | 예 |
|---|---|---|
| Access Token | **RS가 인가 판단에 필요한 것** | `role`, `scope`, 테넌트/기관 코드(`instCode`) |
| ID Token | **Client가 로그인 사용자를 식별·표시하는 데 필요한 것** | `name`, `email`, `preferred_username` |
| 어디에도 X | 민감 정보 (JWT는 누구나 디코딩) | 주민번호, 전화번호 원문 |

- `context.getTokenType()`으로 분기: `OAuth2TokenType.ACCESS_TOKEN` vs `new OAuth2TokenType(OidcParameterNames.ID_TOKEN)`.
- 표준 클레임 이름(`name`, `email`, `preferred_username` ...)이 있으면 그것을 쓴다. Client 라이브러리가 바로 인식한다.
- AT에 넣는 클레임이 늘수록 **모든 API 요청의 헤더 크기**가 커진다. 권한 목록 수백 개를 넣는 건 안티패턴.

### 퀴즈

- Q. `CustomTokenCustomizer`가 `ACCESS_TOKEN`일 때만 클레임을 추가한다. Client가 ID Token에서 `username`을 읽으려 하면? → 없다. ID Token에 넣으려면 `ID_TOKEN` 분기를 따로 추가해야 한다.
- Q. Client Credentials로 발급한 토큰의 `sub`는? → **client_id** (`service-client`). 사용자가 없으므로 principal이 Client 자신이다. RS가 sub만 보고 "사용자"라고 가정하면 안 되는 이유.

---

## 8. OIDC UserInfo 엔드포인트

### 흐름

```
클라이언트
  │
  │ GET /userinfo
  │ Authorization: Bearer {access_token}
  │
  ▼
Chain 1 (oauth2ResourceServer.jwt())
  │ access_token 검증 (JWKSource로 서명 검증)
  │ JwtAuthenticationToken 생성
  │
  ▼
OidcUserInfoEndpointFilter
  │ OidcUserInfoAuthenticationToken 생성
  │
  ▼
userInfoMapper.apply(context)
  │ context.getAuthentication() → OidcUserInfoAuthenticationToken
  │ authentication.getPrincipal() → JwtAuthenticationToken
  │ principal.getToken().getClaims() → Map<String, Object>
  │
  ▼
OidcUserInfo(claims) 반환
  │
  ▼
JSON 응답:
{
  "sub": "user001",
  "username": "홍길동",
  "role": "ROLE_USER",
  ...
}
```

### UserInfoMapper 구현

```java
@Bean
public Function<OidcUserInfoAuthenticationContext, OidcUserInfo> userInfoMapper() {
    return context -> {
        OidcUserInfoAuthenticationToken authentication = context.getAuthentication();
        JwtAuthenticationToken principal = (JwtAuthenticationToken) authentication.getPrincipal();

        // JWT access_token의 클레임을 그대로 UserInfo로 반환
        // → CustomTokenCustomizer에서 넣은 user_id, username, role이 포함됨
        return new OidcUserInfo(principal.getToken().getClaims());
    };
}
```

### SecurityConfig에 등록

```java
http.with(configurer, authServer -> authServer
    .oidc(oidc -> oidc
        .userInfoEndpoint(ui -> ui.userInfoMapper(userInfoMapper))
    )
);
```

### 함정 — AT 클레임을 통째로 반환하면

실제 `/userinfo` 응답:

```json
{"sub":"user001","aud":["web-client"],"nbf":1796349839.000000000,"role":"ROLE_USER","user_id":"user001",
 "scope":["read","openid","profile"],"iss":"http://localhost:9090","exp":1796353439.000000000,
 "iat":1796349839.000000000,"jti":"c9e8...","username":"홍길동"}
```

문제점:
1. `iss`, `aud`, `exp`, `nbf`, `jti`, `scope` 같은 **토큰 메타데이터가 사용자 정보로 섞여 나간다.** UserInfo는 "사용자에 대한 클레임"만 담는 응답이다.
2. 시각 값이 `1796349839.000000000`처럼 소수로 나온다 (JWT 디코더가 `Instant`로 바꾼 것을 다시 직렬화). 정수를 기대하는 Client가 깨질 수 있다.
3. **scope 기반 필터링이 없다.** OIDC는 scope별로 돌려줄 클레임을 정해 두었다: `profile` → `name`, `preferred_username` 등 / `email` → `email`, `email_verified`. `openid`만 받은 Client에게는 `sub`만 줘야 한다.

개선 예:

```java
return context -> {
    JwtAuthenticationToken principal = (JwtAuthenticationToken) context.getAuthentication().getPrincipal();
    Jwt jwt = principal.getToken();
    Set<String> scopes = context.getAuthorization().getAuthorizedScopes();

    OidcUserInfo.Builder b = OidcUserInfo.builder().subject(jwt.getSubject());   // sub 는 필수
    if (scopes.contains(OidcScopes.PROFILE)) {
        b.preferredUsername(jwt.getClaimAsString("user_id"))
         .name(jwt.getClaimAsString("username"));
    }
    return b.build();
};
```

> 더 정석은 AT 클레임에 의존하지 않고 `sub`로 **사용자 저장소를 조회**하는 것이다. AT 클레임은 토큰 발급 시점의 스냅샷이라, 그 사이 바뀐 정보(개명, 권한 변경)가 반영되지 않는다.

### 퀴즈

- Q. `/userinfo`에 ID Token을 Bearer로 보내면? → 거부된다. UserInfo는 **Access Token**으로 호출한다(그리고 AT에 `openid` scope가 있어야 한다).
- Q. `scope=openid`만 받은 Client가 /userinfo를 호출했는데 `username`, `role`까지 받았다. 무엇이 잘못됐나? → scope별 클레임 필터링이 없다. 동의하지 않은 정보가 나간다.

---

## 9. 실무 적용 패턴 (epki-auth)

### 전체 아키텍처 다이어그램

```
┌─────────────────────────────────────────────────────────────────┐
│                      epki-auth (AS)                             │
│                                                                 │
│  ┌────────────────┐    ┌─────────────────┐    ┌─────────────┐   │
│  │ LoginAccessFilter│  │ EpkiAuth Filter  │  │OAuth2Logging│   │
│  │ (login 접근 검증)│  │ (EPKI 인증 처리)  │  │Filter (로깅)│   │
│  └────────────────┘    └─────────────────┘    └─────────────┘   │
│                               │                                  │
│  ┌───────────────────────────────────────────────────────────┐   │
│  │ SecurityFilterChain (Chain 1 - OAuth2 AS)                 │   │
│  │   /oauth2/authorize  /oauth2/token  /oauth2/introspect    │   │
│  │   /userinfo  /connect/logout  /.well-known/*              │   │
│  └───────────────────────────────────────────────────────────┘   │
│                                                                 │
│  ┌───────────────────────────────────────────────────────────┐   │
│  │ SecurityFilterChain (Chain 2 - Default)                   │   │
│  │   /oauth2/authenticate  /login.html  /error               │   │
│  └───────────────────────────────────────────────────────────┘   │
│                                                                 │
│  ┌─────────────────┐    ┌──────────────────┐                    │
│  │ PostgreSQL       │    │ Redis            │                    │
│  │ (tb_epls_client) │    │ (Authorization,  │                    │
│  │ (API Call Logs)  │    │  Session,        │                    │
│  │                  │    │  AuthCode)       │                    │
│  └─────────────────┘    └──────────────────┘                    │
└─────────────────────────────────────────────────────────────────┘
```

### epki-auth 보안 검증 체계

```
요청 수신
    │
    ├─ Chain 1 (OAuth2 엔드포인트)
    │     │
    │     └─ OAuth2LoginAuthenticationEntryPoint
    │          - 미인증 시 /login 페이지로 redirect
    │          - HMAC-SHA256 서명 토큰 생성 (LoginAccessTokenGenerator)
    │          - 서명 토큰을 redirect URL에 포함
    │
    ├─ Chain 2 (로그인 페이지 등)
    │     │
    │     ├─ LoginAccessFilter
    │     │    - HttpSession에 SavedRequest 존재 확인
    │     │    - /oauth2/authorize를 통해서만 로그인 페이지 접근 허용
    │     │    (직접 접근 차단)
    │     │
    │     └─ EpkiAuthenticationFilter
    │          - POST 메서드 검증
    │          - Referer 헤더 도메인 검증
    │          - authCode 파라미터 → Redis 조회+삭제
    │          - EpkiAuthenticationToken 생성
    │
    └─ EpkiRegisteredClientRepository (클라이언트 검증)
          - apiKeyStatusCode == "01"
          - testKeyYn != "Y" (프로덕션)
          - secretExpiresAt + 1일 > now()
```

### OAuth2 로깅 패턴

```java
// epki-auth: OpenTelemetry 트레이스 + DB 로그
@NewSpan  // 새 OpenTelemetry span 시작
protected void doFilterInternal(request, response, filterChain) {
    String traceId = tracer.currentSpan().context().spanId();
    String clientId = clientIdService.extract(request);
    long start = System.currentTimeMillis();

    filterChain.doFilter(request, response);

    if (OAuth2Endpoint.match(requestURI)) {
        long duration = System.currentTimeMillis() - start;
        ApiCallLogModel model = ApiCallLogModel.onSuccess(request, response, clientId, duration);
        logService.save(model);  // DB 저장
    }
}

// 저장 정보:
// - linkServiceId (client ID)
// - traceId (OpenTelemetry span ID)
// - httpMethod, path, statusCode
// - elapseHour (요청 처리 시간 ms)
// - requestAt
```

### 환경별 설정 (application-{profile}.yml)

```yaml
# application-dev.yml
epki:
  token-secret: epki-authenticate-secret-saas
  auth:
    oauth2:
      authorization-ttl: 43200      # 12시간 (Redis TTL)
      refresh-token-timeout: 43200   # 12시간
      access-token-timeout: 120      # 2분 (개발 시 짧게)
      jwk:
        file-path: /saas/auth/jwk/epki-jwk.json  # 고정 JWK 파일

# application-prd.yml
epki:
  auth:
    oauth2:
      access-token-timeout: 3600    # 1시간 (프로덕션)
```

---

## 10. 테스트 가이드

### 서버 실행

```bash
# spring-deep-dive 루트에서
./gradlew :oauth2-authorization:bootRun

# 또는 IntelliJ에서 OAuth2AuthorizationApplication 실행
```

### 엔드포인트 확인

```bash
# OIDC Discovery 문서 (모든 엔드포인트 URL 포함)
curl http://localhost:9090/.well-known/openid-configuration

# JWK Set (공개키)
curl http://localhost:9090/oauth2/jwks

# H2 Console (DB 직접 조회)
# http://localhost:9090/h2-console
# JDBC URL: jdbc:h2:mem:oauth2db
```

### Client Credentials 흐름 테스트

```bash
# 1. Access Token 발급
curl -X POST http://localhost:9090/oauth2/token \
  -u service-client:service-secret \
  -d "grant_type=client_credentials&scope=read"

# 응답:
# {
#   "access_token": "eyJ...",
#   "token_type": "Bearer",
#   "expires_in": 1800,
#   "scope": "read"
# }

# 2. 토큰 디코딩 (jwt.io에서 확인)
# Header: {"alg":"RS256","kid":"..."}
# Payload: {"iss":"http://localhost:9090","sub":"service-client",...}
```

### Authorization Code 흐름 테스트

브라우저 없이 **curl만으로 끝까지** 진행하는 스크립트 (Git Bash에서 검증함). 핵심은 `-c/-b c.txt`로 **JSESSIONID를 유지**하는 것이다(3장의 RequestCache 참고).

```bash
B=http://localhost:9090; rm -f c.txt
AUTH="$B/oauth2/authorize?client_id=web-client&response_type=code&scope=openid%20profile%20read&redirect_uri=http://localhost:8080/authorized&state=s1&nonce=n1"

# 1. /authorize → 미인증이므로 302 /login  (이때 세션에 SavedRequest 저장)
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" -c c.txt -b c.txt -H "Accept: text/html" "$AUTH"
#   302 http://localhost:9090/login
#   ※ Accept: text/html 이 없으면 LoginUrlAuthenticationEntryPoint 가 매칭되지 않아 401

# 2. 커스텀 로그인 (같은 세션). 성공하면 SavedRequest 로 302
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" -c c.txt -b c.txt \
  -X POST -H "Referer: $B/login" "$B/oauth2/login?authCode=test-code-001"
#   302 http://localhost:9090/oauth2/authorize?...&continue
#   ※ test-code-001/002/admin 은 1회용. 다 쓰면 서버 재시작

# 3. 다시 /authorize → 동의 화면 HTML. 숨은 state(AS 내부 값)를 꺼낸다
curl -s -c c.txt -b c.txt -H "Accept: text/html" "$AUTH" -o consent.html
ST=$(grep -o 'name="state" value="[^"]*"' consent.html | head -1 | sed 's/.*value="//;s/"//')

# 4. 동의 제출 → redirect_uri 로 302 (code + Client 의 state=s1)
LOC=$(curl -s -o /dev/null -w "%{redirect_url}" -c c.txt -b c.txt -X POST "$B/oauth2/authorize" \
  --data-urlencode "client_id=web-client" --data-urlencode "state=$ST" -d "scope=read" -d "scope=profile")
echo "$LOC"      # http://localhost:8080/authorized?code=kXGj...&state=s1
CODE=$(echo "$LOC" | sed 's/.*code=\([^&]*\).*/\1/')

# 5. 토큰 교환 (back channel)
curl -s -X POST $B/oauth2/token -u web-client:web-secret \
  -d grant_type=authorization_code --data-urlencode "code=$CODE" \
  -d redirect_uri=http://localhost:8080/authorized
#   {"access_token":"eyJ...","refresh_token":"...","scope":"read openid profile","id_token":"eyJ...","token_type":"Bearer","expires_in":3599}
```

> 3·4단계의 `state`가 두 개라는 점에 주목: 동의 form의 state는 **AS가 자기 레코드를 찾으려고** 만든 값이고, 콜백의 `state=s1`은 **Client가 보낸 값**을 그대로 돌려준 것이다(11-1).
> `openid`는 동의 화면에 나오지 않는다. OIDC 로그인 자체를 뜻하므로 동의 대상이 아니라 자동 포함된다.

```bash
# 6. Refresh Token으로 갱신
curl -X POST http://localhost:9090/oauth2/token \
  -u web-client:web-secret \
  -d "grant_type=refresh_token" \
  -d "refresh_token=REFRESH_TOKEN"

# 7. UserInfo 조회 (openid 스코프 포함 시)
curl http://localhost:9090/userinfo \
  -H "Authorization: Bearer ACCESS_TOKEN"

# 8. 토큰 인트로스펙션
curl -X POST http://localhost:9090/oauth2/introspect \
  -u web-client:web-secret \
  -d "token=ACCESS_TOKEN"

# 9. 토큰 폐기
curl -X POST http://localhost:9090/oauth2/revoke \
  -u web-client:web-secret \
  -d "token=REFRESH_TOKEN"
```

### 에러 케이스 테스트

```bash
# 비활성 클라이언트 (CLIENT_INACTIVE)
# → 기동 직후 inactive-client 는 active=true 상태다 (호출하면 200 으로 토큰이 나옴).
#   H2 Console 에서 아래 UPDATE 로 active=false 로 바꾼 뒤 호출
curl -X POST http://localhost:9090/oauth2/token \
  -u inactive-client:inactive-secret \
  -d "grant_type=client_credentials"
# → 401 {"error":"invalid_client"}  (서버 로그: Inactive client blocked: inactive-client)

# 미등록 클라이언트 → 401 {"error":"invalid_client"}
curl -X POST http://localhost:9090/oauth2/token -u nobody:x -d "grant_type=client_credentials"

# secret 오류 → 401 {"error":"invalid_client"} (Spring AS 가 처리)
curl -X POST http://localhost:9090/oauth2/token -u service-client:wrong -d "grant_type=client_credentials"

# 같은 code 두 번 교환 → 두 번째 invalid_grant, 첫 번째로 받은 AT 도 introspect 시 active=false

# 잘못된 authCode (INVALID_AUTH_CODE)
curl -X POST "http://localhost:9090/oauth2/login?authCode=wrong-code" \
  -H "Referer: http://localhost:9090" \
  -c cookies.txt -b cookies.txt

# Referer 없는 요청 (INVALID_REFERER)
curl -X POST "http://localhost:9090/oauth2/login?authCode=test-code-001"
# → Referer 헤더 없어서 BadCredentialsException
```

### H2 Console 활용

```sql
-- 저장된 클라이언트 확인
SELECT client_id, client_name, active, client_secret_expires_at
FROM oauth2_client;

-- 발급된 Authorization 확인
SELECT id, registered_client_id, principal_name, authorization_grant_type
FROM oauth2_authorization;

-- 비활성 클라이언트 테스트 (검증 로직 확인)
UPDATE oauth2_client SET active = false WHERE client_id = 'inactive-client';
```

---

## 11. 인가 흐름 보안 파라미터와 토큰 수명 관리

> 퀴즈로 학습한 내용 정리: state, PKCE, nonce, redirect_uri, Authorization Code, Refresh Token Rotation, scope/aud, 로그아웃.
> 각 항목은 **"무엇을 막는가 → 어떻게 동작하나 → 함정 → 퀴즈"** 순서로 정리한다.

### 한눈에 보기

| 파라미터/장치 | 누가 만들고 | 누가 검증 | 막는 공격 |
|---|---|---|---|
| `state` | Client | **Client** (콜백에서) | CSRF / 로그인 바꿔치기 (공격자 code 주입) |
| PKCE (`code_verifier`/`code_challenge`) | Client | **AS** (/token에서) | 인가 코드 가로채기 후 토큰 교환 |
| `nonce` | Client | **Client** (ID Token 안에서) | ID Token 재전송(replay) / 토큰 주입 |
| `redirect_uri` 완전 일치 | AS에 등록 | **AS** | code/토큰을 공격자 주소로 유출 |
| Code 1회용 + 짧은 수명 | AS | **AS** | 유출된 code 재사용 |
| Refresh Token Rotation | AS | **AS** | 유출된 RT 장기 악용 |
| `scope` / `aud` | Client 요청 / AS 발급 | **RS** | 토큰 권한·사용처 남용 |

> 외우는 법: **state·nonce는 Client가 검증**, **PKCE·redirect_uri·code·RT는 AS가 검증**, **scope·aud는 RS가 검증**.

---

### 11-1. state — 요청과 콜백을 묶는 값

**막는 것:** 공격자가 **자기 계정의 code**가 담긴 콜백 URL을 피해자 브라우저에서 열게 만들면, 피해자는 공격자 계정으로 로그인된다 (Login CSRF). 피해자가 이후 입력한 정보(카드, 파일 등)는 공격자 계정에 쌓인다.

**동작:**

```
Client                         브라우저                       AS
  │ state=랜덤 생성,               │                            │
  │ 세션에 저장                    │                            │
  │── 302 /authorize?...&state=abc ─▶│── GET /authorize ─────────▶│
  │                                │◀── 302 redirect_uri?code=..&state=abc
  │◀── GET /callback?code=..&state=abc                            │
  │ 세션의 state == abc ? → 통과 / 불일치·없음 → 거부              │
```

- AS는 state를 **그대로 돌려줄 뿐** 검증하지 않는다. 검증 책임은 Client.
- 핵심은 "랜덤"이 아니라 **"내 세션에 저장된 값과 비교"**. 세션 바인딩이 없으면 의미 없다.

**함정:**
- 고정값(`state=1234`)이나 세션 비교 없이 "존재 여부"만 보면 막지 못한다.
- AS가 중간에 state를 버리면(예: 앱 투 앱 응답에서 `{"code":...}`만 반환) Client가 검증할 방법이 사라진다.

**퀴즈**
- Q. Client가 state를 생성은 하는데 콜백에서 비교하지 않는다. CSRF가 막히나? → **안 막힘.** 검증하지 않는 state는 장식이다.
- Q. state 검증이 실패했을 때 Client가 해야 할 일은? → code를 **토큰 교환에 쓰지 않고** 즉시 거부.

---

### 11-2. PKCE — 가로챈 code를 쓸모없게 만들기

**막는 것:** code가 노출되는 경로(모바일 커스텀 스킴 가로채기, 로그, Referer)로 공격자가 code를 얻어도 **토큰으로 바꾸지 못하게** 한다. client_secret을 안전히 보관할 수 없는 public client(모바일/SPA)의 필수 장치.

**동작:**

```
1) Client: code_verifier = 랜덤(43~128자), 보관
           code_challenge = BASE64URL(SHA256(code_verifier))
2) /authorize?...&code_challenge=X&code_challenge_method=S256
   → AS가 code와 함께 challenge 저장
3) /token?code=...&code_verifier=원문
   → AS: SHA256(verifier) == 저장된 challenge ? 발급 : invalid_grant
```

- 공격자는 code는 가로채도 verifier(Client 메모리에만 있음)는 모른다.
- **state와의 차이:** state는 "콜백이 내 요청의 결과인가"(Client 측), PKCE는 "토큰을 요청하는 자가 처음 요청한 자인가"(AS 측).

**함정:**
- `plain` 방식은 challenge = verifier라서, /authorize URL이 노출되면 그대로 뚫린다. **S256만 허용**하는 게 안전.
- AS가 PKCE를 "선택"으로 두면 공격자는 challenge 없이 시작한 흐름을 쓰면 된다. public client는 `requireProofKey(true)`로 강제.
- PKCE는 CSRF도 일부 막아 주지만(OAuth 2.1 관점), OIDC/레거시 Client 호환을 위해 state는 계속 쓴다.

**퀴즈**
- Q. 공격자가 code를 가로챘고, 원래 Client는 S256 PKCE를 썼다. 공격자가 /token을 호출하면? → **invalid_grant.** verifier가 없다.
- Q. verifier를 /authorize 요청에 같이 보내면? → challenge를 쓰는 의미가 없어진다. verifier는 **/token에서만** 보낸다.

---

### 11-3. nonce — ID Token을 이번 요청에 묶기

**막는 것:** 예전에 발급된(또는 다른 곳에서 훔친) **ID Token을 재사용**해 로그인하는 것.

**동작:**
- Client가 nonce를 생성해 세션에 저장하고 `/authorize?...&nonce=n1`로 보낸다.
- AS는 ID Token의 `nonce` 클레임에 n1을 **그대로 넣는다**.
- Client는 ID Token의 nonce == 세션의 nonce 인지 확인한다.

| | state | nonce |
|---|---|---|
| 어디로 돌아오나 | 콜백 URL 쿼리 | ID Token 클레임 안 |
| 무엇을 묶나 | 요청 ↔ 콜백 | 요청 ↔ ID Token |
| OIDC 전용? | 아니오 (OAuth2) | 예 |

**실무 교훈 — "노출되는 값만으로 로그인되면 안 된다":**
QR/딥링크에 실리는 nonce처럼 **외부에 보이는 값**이 로그인 자격이 되면, 그 값을 본 다른 브라우저가 로그인할 수 있다. 해결은 state와 같다. **값을 시작한 세션에 저장해 두고, 로그인 요청의 값과 세션 값이 같을 때만 통과**시킨다. 그리고 "검증 완료" 상태인지도 함께 확인한다.

```java
String sessionNonce = (String) request.getSession(false).getAttribute("nonce");
if (sessionNonce == null || !sessionNonce.equals(nonce)) throw ...;   // ① 세션 바인딩
if (qrTable.getStep() != STEP_VERIFIED) throw ...;                     // ② 검증 완료 여부
```

---

### 11-4. redirect_uri — 완전 일치

**막는 것:** code를 공격자 서버로 보내게 만드는 것 (open redirect 결합 공격).

- Spring AS는 등록된 redirect_uri와 **문자열 완전 일치**로 비교한다 (loopback IP만 포트 예외).
- /token 요청의 redirect_uri도 /authorize 때와 **같아야** 한다.

**퀴즈** (등록값: `https://app.example.com/callback`)
- (a) `https://app.example.com/callback/` → **실패** (끝 슬래시 하나도 다른 문자열)
- (b) `https://app.example.com/callback?x=1` → **실패**
- (c) `https://evil.com/?r=https://app.example.com/callback` → **실패**

> prefix/와일드카드 매칭은 편하지만 하위 경로에 open redirect가 하나만 있어도 code가 샌다. 환경(dev/stg/prd)마다 **정확한 URI를 각각 등록**한다.

---

### 11-5. Authorization Code — 1회용, 짧은 수명

- 수명은 보통 **몇 분**(Spring AS 기본 5분). 길 이유가 없다: 콜백 직후 바로 교환하니까.
- **1회용.** 두 번째 교환 시도는 실패해야 하고, RFC 6749는 재사용이 감지되면 그 code로 **이미 발급한 토큰도 폐기하라**(SHOULD)고 권고한다. 재사용 = 유출 신호이기 때문.
- 수명이 길어질수록 유출된 code가 쓰일 수 있는 시간 창이 **커진다.**

**퀴즈**
- Q. 같은 code로 /token을 두 번 호출하면? → 두 번째는 실패하고, 첫 번째로 발급된 토큰도 폐기(권고).
- Q. code 수명을 30분으로 늘리면 위험은? → 유출 시 악용 가능한 시간 창이 커진다.

---

### 11-6. Refresh Token Rotation

**막는 것:** 유출된 RT가 장기간 조용히 쓰이는 것.

```
정상:   RT1 → (AT2, RT2)  RT1 폐기
        RT2 → (AT3, RT3)  RT2 폐기
유출:   공격자가 RT2 사용 → (AT3', RT3')
        정상 Client가 RT2 사용 → 이미 쓰인 RT = 재사용 감지
        → 해당 authorization 전체 폐기 (공격자의 RT3'도 무효)
```

- Spring AS: `TokenSettings.reuseRefreshTokens(false)` = 회전. **기본값은 true(재사용)** 이라 명시해야 한다.
- 단, Spring AS 기본 구현은 "회전"만 하고 **재사용 감지 시 전체 폐기는 하지 않는다** (옛 RT는 단순히 invalid_grant). 계보 전체 폐기가 필요하면 직접 구현.
- 회전 시 Client는 **응답의 새 RT로 반드시 교체 저장**해야 한다. 동시 요청 두 개가 같은 RT로 갱신하면 하나는 실패하므로 갱신 로직은 직렬화.
- **실측 (이 모듈):** RT1으로 갱신 → RT2 수령 → RT1 재사용 시 `invalid_grant` → 그 뒤에도 **RT2로 갱신 성공.** 즉 재사용을 감지해도 계보는 살아 있다.

**퀴즈**
- Q. 회전을 켰는데 Client가 새 RT를 저장하지 않는다면? → 다음 갱신 때 옛 RT로 요청 → 실패 → 재로그인.
- Q. 재사용 감지(code 재사용, RT 재사용)의 공통 원리는? → "1회용 값이 두 번 쓰였다 = 누군가 복사했다"로 보고 관련 토큰을 폐기.

---

### 11-7. scope와 aud — 권한과 사용처 제한

- **scope**: 토큰으로 **무엇을** 할 수 있나 (`read`, `profile` ...). Client가 요청하고 AS가 허용 범위 안에서 발급.
- **aud (audience)**: 토큰을 **어느 RS에 쓸 수 있나**. RS는 aud에 자신이 없으면 거부해야 한다.
- ID Token의 aud는 **client_id**. ID Token을 API 호출(Bearer)에 쓰면 안 되는 이유이기도 하다.
- 이 모듈의 AT는 `aud=web-client`(Spring AS 기본: aud = 요청한 client_id)다. RS별로 aud를 나누려면 `OAuth2TokenCustomizer`에서 `claims.audience(List.of("order-api"))`처럼 바꾼다.

**RS 쪽 설정 (Spring Boot Resource Server):**

```yaml
spring.security.oauth2.resourceserver.jwt:
  issuer-uri: http://localhost:9090      # 기동 시 /.well-known/openid-configuration 조회 → jwks_uri 자동 설정 + iss 검증
  audiences: order-api                   # Boot 3.2+: aud 검증. 없으면 aud 는 검사하지 않는다!
```

- `issuer-uri`만 주면 서명·만료·`iss`는 검증되지만 **aud는 검증되지 않는다.** 아래 퀴즈의 상황이 기본값이다.
- `jwk-set-uri`만 주면 `iss` 검증도 빠진다. 다른 AS가 서명한 토큰을 거르려면 issuer 검증이 필요하다.
- scope는 `SCOPE_read` 권한으로 매핑된다 → `.requestMatchers("/orders/**").hasAuthority("SCOPE_read")`.
  커스텀 `role` 클레임을 권한으로 쓰려면 `JwtAuthenticationConverter`를 직접 설정해야 한다.

**퀴즈**
- Q. 모든 RS가 aud를 검증하지 않고, 서명·만료만 본다. A 서비스용 토큰이 유출되면? → **다른 RS(B, C …)까지 피해**가 번진다. aud 검증이 그 범위를 자른다.
- Q. JWT AT를 즉시 무효화할 수 있나? → 자체 검증(self-contained) JWT는 **만료 전까지 못 막는다.** 그래서 AT는 짧게, 즉시 차단이 필요하면 introspection(opaque 토큰)이나 블랙리스트.

---

### 11-8. 로그아웃 (RP-Initiated Logout)

```
Client ── GET /connect/logout?id_token_hint=<ID Token>
                            &post_logout_redirect_uri=<등록된 URI>
                            &state=xyz ──▶ AS
AS: id_token_hint 검증 → AS 세션 무효화 → post_logout_redirect_uri?state=xyz 로 302
```

- `id_token_hint`: 누가 로그아웃하는지 증명. `post_logout_redirect_uri`도 redirect_uri처럼 **등록값과 완전 일치**해야 한다.
- `sid` 클레임: ID Token에 담긴 AS 세션 ID. 힌트의 sid와 현재 AS 세션이 일치해야 한다.

**함정 (Spring AS 기준):**
- 로그아웃은 **AS 세션만** 무효화한다. 발급된 OAuth2Authorization(AT/RT)은 **지워지지 않는다** → 로그아웃 후에도 RT로 갱신 가능. 막으려면 로그아웃 핸들러에서 authorization을 직접 삭제(revoke)한다.
- RT로 갱신하면 새 ID Token이 authorization의 id_token을 **덮어쓴다**. Client가 옛 ID Token을 id_token_hint로 보내면 조회 실패로 로그아웃이 거부될 수 있다 → Client는 **가장 최근 ID Token**을 보관해야 한다.
- Client 쪽 세션 삭제, AS 세션 삭제, 토큰 폐기는 **별개의 작업**이다. 셋 다 해야 "완전한 로그아웃".
- **실측 (이 모듈):** RT로 두 번 갱신한 뒤 ① 최초 ID Token을 hint로 로그아웃 → **400**, ② 최신 ID Token → **302** 성공, ③ 로그아웃 후 RT로 갱신 → **성공**(새 토큰 발급). 위 두 함정이 그대로 재현된다.

**퀴즈**
- Q. Spring AS에서 RP-Initiated Logout 후 Client가 가진 RT는? → **여전히 유효** (authorization이 안 지워짐).
- Q. 로그아웃 시 토큰까지 막으려면? → 로그아웃 성공 시 해당 사용자/세션의 **authorization 삭제**.

---

### 11장 요약

```
요청 시작          콜백                토큰 교환             토큰 사용          종료
──────────────────────────────────────────────────────────────────────────────────
state 생성   →   state 비교(Client)
nonce 생성   →                      ID Token nonce 비교(Client)
challenge    →                      verifier 검증(AS)
redirect_uri →   완전 일치(AS)  →   동일 값 재확인(AS)
                 code 발급(짧게) →  1회용 소비(AS)
                                    RT 회전(AS)         scope/aud(RS)   AS 세션+토큰 폐기
```

---

## 핵심 정리

### OAuth2 Authorization Server 3대 구성 요소

```
1. RegisteredClientRepository
   "어떤 클라이언트(앱)이 이 AS를 사용할 수 있는가?"
   → 클라이언트 등록, 검증, 설정 관리

2. OAuth2AuthorizationService
   "현재 진행 중인 인가 흐름과 발급된 토큰을 어디에 저장하는가?"
   → 인가 코드, 액세스 토큰, 리프레시 토큰 저장/조회

3. JWKSource
   "JWT를 어떤 키로 서명하는가?"
   → RSA 키 쌍 관리, /oauth2/jwks 엔드포인트 제공
   → 기동마다 새로 만들면 재시작 = 전 토큰 무효. 실무는 고정 키 + kid 로테이션

(+ OAuth2AuthorizationConsentService — 빠뜨리기 쉬운 네 번째 저장소)
```

### 이 모듈에서 실제로 밟았던 함정 (복습용)

| 증상 | 원인 | 장 |
|---|---|---|
| 동의 화면 제출 시 500 | `activateDefaultTyping`이 Security allowlist 타이핑을 덮어씀 → 저장한 JSON 재조회 실패 | 5 |
| `sub`가 `CustomUserPrincipal[userId=...]` | principal이 `AuthenticatedPrincipal` 미구현 → `toString()` | 6 |
| 미등록·비활성 client가 401이 아니라 500 | `findByClientId`에서 `OAuth2AuthenticationException`이 아닌 예외 → null 반환 / `InvalidClientException`으로 수정 | 4 |
| UserInfo에 `iss`, `exp`, `scope`까지 노출 | AT 클레임 통째 반환, scope 필터링 없음 | 8 |
| 로그아웃 후에도 RT로 갱신됨 | Spring AS 로그아웃은 세션만 무효화 | 11-8 |

### 실무에서 커스텀이 필요한 지점

```
표준 구현 (InMemory/JDBC)     커스텀이 필요한 이유
────────────────────────────────────────────────────
RegisteredClientRepository  → 비즈니스 검증 (만료, 상태, 환경별 제한)
OAuth2AuthorizationService  → Redis TTL 자동 삭제, 성능 최적화
Authentication (Filter+Provider) → 비밀번호 이외의 인증 방식 (EPKI 인증서, MFA 등)
OAuth2TokenCustomizer       → 도메인별 JWT 클레임 (userId, role, instCode 등)
UserInfoMapper              → OIDC UserInfo를 scope 에 맞춰 매핑
JWKSource                   → 고정 키 로드(파일/KMS), 다중 인스턴스 공유
Jackson Mixin               → 커스텀 Authentication 을 저장소에 안전하게 직렬화
```
