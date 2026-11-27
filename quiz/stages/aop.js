STAGES.push({
  id: 'aop', title: 'Spring AOP', short: '프록시의 정체',
  desc: '주입받은 빈이 진짜 객체인지 프록시인지, advice 가 언제·어떤 순서로 걸리고 언제 조용히 빠지는지 예측해 봅니다.',
  setup: `Spring Boot 3.x / Java 17, application.properties 는 기본값 (spring.aop.proxy-target-class 미설정)
LoggingAspect: @Pointcut("execution(* com.exam.springdeepdive.aop.*Service*.*(..))")
  + 같은 클래스 안에 @Around / @Before / @After / @AfterReturning / @AfterThrowing 각각 1개씩
MyService(인터페이스) ← MyServiceImpl, NoInterfaceService(인터페이스 없음)`,
  questions: [
    { id: 'AOP-1', title: '인터페이스가 있으면 JDK 프록시?', src: 'aop · ProxyCheckRunner',
      scenario: `// ProxyCheckRunner (MyServiceImpl implements MyService)
System.out.println(myService.getClass().getName());
System.out.println(AopUtils.isCglibProxy(myService));
System.out.println(AopUtils.isJdkDynamicProxy(myService));`,
      parts: [
        one('Boot 3 기본 설정에서 `isCglibProxy` / `isJdkDynamicProxy` 출력은?', ['false / true', 'true / false', 'true / true', 'false / false'], 1),
        one('첫 줄 클래스 이름은 어떤 모양일까?', ['`jdk.proxy2.$Proxy58`', '`com.exam...MyServiceImpl`', '`com.exam...MyServiceImpl$$SpringCGLIB$$0`', '`com.exam...MyServiceImpl$$EnhancerBySpringCGLIB$$a1b2`'], 2),
      ],
      explain: `<p>Spring Boot 2.0부터 <code>spring.aop.proxy-target-class</code> 기본값이 <b>true</b> 라서, 인터페이스가 있어도 <b>CGLIB</b> 로 클래스를 상속한 프록시를 만듭니다. (LEARN.md 의 "인터페이스 → JDK" 는 순수 Spring 기본값 기준 설명)</p>
<p>Spring 6(Boot 3)부터 CGLIB 프록시 이름은 <code>$$SpringCGLIB$$0</code> 형식입니다. <code>$$EnhancerBySpringCGLIB$$</code> 는 Spring 5 시절 이름이고, JDK 프록시는 Java 16+ 에서 <code>com.sun.proxy</code> 대신 <code>jdk.proxyN.$ProxyNN</code> 형태로 나옵니다.</p>` },

    { id: 'AOP-2', title: 'JDK 프록시로 바꾸면 깨지는 곳', src: 'aop · application.properties',
      scenario: `# application.properties
spring.aop.proxy-target-class=false

@Component
class SomeRunner {
    SomeRunner(MyServiceImpl impl) { ... }   // 인터페이스가 아니라 구현 클래스로 주입
}`,
      parts: [
        one('애플리케이션을 띄우면?', ['정상 기동, `impl` 에는 원본 객체가 주입된다', '정상 기동, `impl` 에는 CGLIB 프록시가 주입된다', '기동 실패 — 빈이 `MyServiceImpl` 타입이 아니라는 예외', '기동은 되지만 `impl` 호출 시 advice 가 적용되지 않는다'], 2),
        many('이 설정에서도 `NoInterfaceService` 에 대해 맞는 것을 모두 고르세요', ['여전히 CGLIB 프록시가 만들어진다', '인터페이스가 없으니 프록시를 만들 수 없어 AOP 가 빠진다', '`AopUtils.isAopProxy()` 는 true 이다', '기동 시 예외가 난다'], [0, 2]),
      ],
      explain: `<p>JDK 동적 프록시는 <b>인터페이스만 구현</b>한 별도 클래스(<code>$Proxy</code>)입니다. 컨테이너에는 원본 대신 이 프록시가 등록되므로 <code>MyServiceImpl</code> 타입으로는 찾을 수 없어 <code>BeanNotOfRequiredTypeException</code>(→ <code>UnsatisfiedDependencyException</code>) 으로 기동이 실패합니다.</p>
<p>반면 인터페이스가 없는 <code>NoInterfaceService</code> 는 설정과 상관없이 CGLIB 로 프록시됩니다. 실무 교훈: <b>구현 클래스 타입으로 주입받는 코드</b>는 프록시 방식이 바뀌는 순간 터집니다.</p>` },

    { id: 'AOP-3', title: '한 Aspect 안의 advice 순서', src: 'aop · LoggingAspect',
      scenario: `myService.hello("Spring");   // 정상 반환

// 출력 후보 라벨
A: [AOP] Around before     B: [AOP] Before
C: Hello Spring in MyServiceImpl (실제 메서드)
D: [AOP] Around after      E: [AOP] AfterReturning
F: [AOP] After`,
      parts: [
        one('실제 출력 순서는?', ['A B C D E F', 'B A C D E F', 'A B C E F D', 'A B C F E D'], 2),
      ],
      explain: `<p>Spring 5.2.7+ 에서 같은 Aspect 안의 우선순위는 <code>@Around</code> → <code>@Before</code> → <code>@After</code> → <code>@AfterReturning</code> → <code>@AfterThrowing</code> 입니다. 우선순위가 높을수록 <b>바깥쪽</b>을 감쌉니다.</p>
<p>그래서 <code>@Around</code> 가 가장 바깥 껍질 — <code>proceed()</code> 가 돌아온 뒤의 "Around after" 는 안쪽의 AfterReturning·After 가 모두 끝난 <b>맨 마지막</b>에 찍힙니다. <code>@After</code> 는 finally 처럼 AfterReturning/AfterThrowing 을 감싸므로 그 둘보다 뒤입니다.</p>
<p>※ 예전 LEARN.md 다이어그램은 Around after 를 AfterReturning 앞에 그려 두었는데(지금은 수정됨), 실제 실행 결과는 위와 같습니다. 직접 돌려 확인해 보세요.</p>` },

    { id: 'AOP-4', title: 'boom() — 예외가 터지면', src: 'aop · ProxyCheckRunner',
      scenario: `try {
    myService.boom();   // throw new RuntimeException("Boom!")
} catch (Exception e) {
    System.out.println("Caught exception: " + e.getMessage());
}`,
      parts: [
        many('출력되는 줄을 모두 고르세요', ['[AOP] Before', '[AOP] AfterReturning', '[AOP] AfterThrowing', '[AOP] After', '[AOP] Around after', '[AOP] Around error', 'Caught exception: Boom!'], [0, 2, 3, 5, 6]),
        one('"Around error" 와 "AfterThrowing" 중 먼저 찍히는 것은?', ['Around error', 'AfterThrowing', '실행마다 다르다'], 1),
      ],
      explain: `<p>예외 시 AfterReturning 은 건너뛰고 AfterThrowing → After(finally) 가 안쪽에서 먼저 실행됩니다. 예외가 가장 바깥의 <code>@Around</code> 까지 올라와야 <code>catch</code> 의 "Around error" 가 찍히고, <code>throw e</code> 로 다시 던지므로 호출부의 catch 까지 전파됩니다.</p>
<p>"Around after" 는 <code>proceed()</code> 다음 줄이라 예외 때문에 실행되지 않습니다. 만약 Around 에서 예외를 삼키고 값을 return 하면 호출부는 예외를 전혀 모르게 됩니다.</p>` },

    { id: 'AOP-5', title: 'final 메서드의 함정', src: 'aop · NoInterfaceService',
      scenario: `@Service
public class NoInterfaceService {
    private final Clock clock;               // 생성자 주입된 의존성 (가정)
    public NoInterfaceService(Clock clock) { this.clock = clock; }

    public final void doFinalAction() {
        System.out.println("FINAL");
    }
    public final void doFinalWithField() {
        System.out.println(clock.instant()); // 필드 사용
    }
}
// 주입받은 noInterfaceService(=CGLIB 프록시)로 호출`,
      parts: [
        one('`doFinalAction()` 호출 결과는?', ['AOP 로그 + FINAL', 'FINAL 만 출력 (AOP 로그 없음)', '기동 시점에 예외 — final 메서드는 프록시 불가', '아무것도 출력되지 않음'], 1),
        one('`doFinalWithField()` 호출 결과는?', ['정상 출력 (AOP 로그 없음)', 'AOP 로그 + 정상 출력', '`NullPointerException`', '`AopInvocationException`'], 2),
      ],
      explain: `<p>CGLIB 프록시는 타겟을 <b>상속해 메서드를 override</b> 하는 방식이라 <code>final</code> 메서드는 가로챌 수 없습니다. 에러 없이 조용히 AOP 가 빠집니다.</p>
<p>더 무서운 점: final 메서드는 타겟이 아니라 <b>프록시 인스턴스 자신</b>에서 실행됩니다. 프록시는 생성자 없이(Objenesis) 만들어져 필드가 모두 <code>null</code> 이므로, 필드를 쓰는 순간 <b>NPE</b> 가 납니다. Kotlin 클래스(기본 final)에서 자주 보는 사고입니다.</p>` },

    { id: 'AOP-6', title: 'this.method() 는 프록시를 탈까', src: 'aop · LEARN.md §4 Self-Invocation',
      scenario: `@Service
public class NoInterfaceService {
    public void outer() {
        System.out.println("outer");
        inner();                 // == this.inner()
    }
    public void inner() {
        System.out.println("inner");
    }
}
noInterfaceService.outer();   // 외부(프록시)에서 호출`,
      parts: [
        one('"[AOP] Before method: ..." 로그는 몇 번 찍힐까?', ['0번', '1번 (outer)', '2번 (outer, inner)', '1번 (inner)'], 1),
        many('`inner()` 에도 advice 를 적용하는 방법을 모두 고르세요', ['`inner()` 를 별도 빈으로 분리해 주입받아 호출', '`@Lazy` 로 자기 자신(프록시)을 주입받아 `self.inner()` 호출', '`inner()` 를 `private` 으로 바꾼다', '`exposeProxy=true` 설정 후 `((NoInterfaceService) AopContext.currentProxy()).inner()`'], [0, 1, 3]),
      ],
      explain: `<p>프록시는 <b>바깥에서 들어오는 호출</b>만 가로챕니다. <code>outer()</code> 는 프록시 → advice → 타겟으로 들어오지만, 타겟 내부의 <code>inner()</code> 는 <code>this</code>(=원본 객체) 호출이라 프록시를 거치지 않습니다.</p>
<p>해결은 결국 "프록시를 통해 다시 호출"하는 것: 별도 빈 분리(가장 권장), 자기 프록시 주입, <code>AopContext.currentProxy()</code>. <code>private</code> 으로 바꾸면 오버라이드 자체가 불가능해 오히려 영원히 적용되지 않습니다.</p>` },

    { id: 'AOP-7', title: '포인트컷은 어디까지 잡나', src: 'aop · LoggingAspect.serviceMethods',
      scenario: `@Pointcut("execution(* com.exam.springdeepdive.aop.*Service*.*(..))")

// 같은 패키지의 빈들
AopApplication, LoggingAspect, ProxyCheckRunner,
MyServiceImpl, NoInterfaceService`,
      parts: [
        many('프록시로 감싸지는 빈을 모두 고르세요', ['`MyServiceImpl`', '`NoInterfaceService`', '`ProxyCheckRunner`', '`LoggingAspect`', '`AopApplication`'], [0, 1]),
        one('패키지를 `com.exam.springdeepdive.aop.*Service*` → `com.exam.springdeepdive..*Service*` 로 바꾸면 달라지는 점은?', ['차이 없다', '하위 패키지(`aop.order.OrderService` 등)의 클래스까지 매칭된다', '`..` 은 파라미터 전용이라 문법 오류', '메서드 파라미터가 0개인 것만 매칭된다'], 1),
      ],
      explain: `<p><code>*Service*</code> 는 <b>클래스(타입) 이름</b> 패턴입니다. "Service" 가 이름 중간에라도 들어가면 매칭되므로 <code>MyServiceImpl</code>, <code>NoInterfaceService</code> 둘 다 해당하고, Runner·Aspect·Application 은 프록시되지 않습니다. (Aspect 빈 자신은 원래 자동 프록시 대상에서 제외됩니다.)</p>
<p>패키지 위치의 <code>.</code> 은 정확히 그 패키지, <code>..</code> 은 <b>하위 패키지 전체</b>입니다. 괄호 안의 <code>(..)</code> 은 "파라미터 0개 이상" 이라는 별개 의미입니다. 이름 패턴 포인트컷은 <code>UserServiceClient</code> 처럼 의도치 않은 클래스까지 잡기 쉬우니 테스트로 범위를 확인하세요.</p>` },

    { id: 'AOP-8', title: 'proceed() 를 깜빡하면', src: 'aop · LoggingAspect.logAround',
      scenario: `@Around("serviceMethods()")
public Object logAround(ProceedingJoinPoint pjp) throws Throwable {
    System.out.println("[AOP] Around before");
    return null;              // proceed() 호출을 빠뜨림
}

String r = myService.hello("Spring");
int n = someService.count();   // 반환 타입이 int 인 메서드 (가정)`,
      parts: [
        one('`hello("Spring")` 호출 결과는?', ['"Hello Spring in MyServiceImpl" 출력, `r` = "Hello Spring"', '실제 메서드는 실행되지 않고 `r` = null', '`r` = "Hello Spring" (프록시가 자동으로 proceed)', '컴파일 에러'], 1),
        one('`count()` 호출 결과는?', ['`n` = 0', '`n` = null 이 들어가 나중에 NPE', '`AopInvocationException` (null 을 primitive 로 반환 불가)', '실제 메서드가 실행되어 정상 값'], 2),
      ],
      explain: `<p><code>@Around</code> 는 타겟 실행 여부를 <b>advice 가 결정</b>합니다. <code>proceed()</code> 를 호출하지 않으면 실제 메서드는 아예 실행되지 않고, advice 가 반환한 값이 그대로 호출자에게 갑니다.</p>
<p>참조 타입이면 조용히 <code>null</code> 이 반환되어 버그가 늦게 드러나고, primitive 반환 타입이면 Spring 이 <code>AopInvocationException: Null return value from advice does not match primitive return type</code> 을 던집니다. 캐시·권한 체크처럼 일부러 proceed 를 생략하는 경우가 아니라면 반드시 <code>return pjp.proceed();</code>.</p>` },

    { id: 'AOP-9', title: '여러 Aspect 의 순서 (@Order)', src: 'aop · LEARN.md §8',
      scenario: `@Aspect @Order(1) @Component
class SecurityAspect { @Around(...) // "S-in" → proceed → "S-out" }

@Aspect @Order(2) @Component
class LoggingAspect  { @Around(...) // "L-in" → proceed → "L-out" }`,
      parts: [
        one('같은 메서드 호출 시 출력은?', ['S-in L-in [메서드] S-out L-out', 'S-in L-in [메서드] L-out S-out', 'L-in S-in [메서드] S-out L-out', '순서 보장 없음'], 1),
        one('`@Order` 를 클래스가 아니라 각 `@Around` 메서드에 붙였다면?', ['메서드 단위로 정확히 순서가 정해진다', '효과 없음 — 순서는 Aspect 클래스 단위로만 지정 가능', '숫자가 큰 쪽이 먼저 실행된다', '기동 시 예외'], 1),
      ],
      explain: `<p><code>@Order</code> 숫자가 낮을수록 우선순위가 높고 = <b>바깥쪽</b>을 감쌉니다. 들어갈 땐 Security 가 먼저, 나올 땐 Security 가 마지막 — 양파 껍질 구조입니다.</p>
<p>Aspect 간 순서는 <b>Aspect 클래스</b>에 <code>@Order</code>/<code>Ordered</code> 로만 지정됩니다. advice 메서드에 붙인 <code>@Order</code> 는 무시되므로, 같은 Aspect 안에서 순서를 나누고 싶으면 Aspect 클래스를 분리해야 합니다. 실무에선 <code>@Transactional</code> 과 커스텀 락/재시도 Aspect 의 순서(락이 트랜잭션 바깥이어야 함)에서 이 문제가 자주 터집니다.</p>` },

    { id: 'AOP-10', title: '@Transactional 도 결국 프록시', src: 'aop + bean-post-processor · TraceBeanPostProcessor',
      scenario: `@Service
public class OrderService {
    public void place(Order o) {
        save(o);                          // 내부 호출
    }
    @Transactional
    public void save(Order o) {
        orderRepository.save(o);
        throw new RuntimeException("결제 실패");
    }
}
orderService.place(order);   // 컨트롤러에서 호출`,
      parts: [
        one('예외 후 DB 상태는? (JPA, 다른 트랜잭션 없음)', ['롤백되어 주문이 저장되지 않는다', '트랜잭션이 아예 없어 주문 저장이 롤백되지 않는다 (상황에 따라 저장된 채 남음)', '`save` 를 프록시가 감싸 정상 롤백된다', '기동 시 예외'], 1),
        text('이 버그가 생기는 이유를 "프록시가 언제·어떻게 만들어지는지(BeanPostProcessor)"와 연결해 설명하고, 해결책 하나를 쓰세요.', `<p>트랜잭션 처리도 AOP 프록시가 담당합니다. 빈 초기화가 끝난 뒤 <code>BeanPostProcessor</code>(<code>AnnotationAwareAspectJAutoProxyCreator</code>)의 <code>postProcessAfterInitialization</code> 에서 원본 대신 프록시를 컨테이너에 등록합니다 — <code>TraceBeanPostProcessor</code> 가 <code>ProxyFactory</code> 로 하는 일과 같은 구조입니다.</p><p>컨트롤러는 프록시의 <code>place()</code> 를 부르지만 <code>place()</code> 에는 <code>@Transactional</code> 이 없어 그냥 타겟으로 위임되고, 타겟 내부의 <code>save()</code> 는 <code>this</code> 호출이라 트랜잭션 인터셉터를 거치지 않습니다.</p><p>해결: <code>save()</code> 를 별도 빈으로 분리하거나, <code>place()</code> 에 <code>@Transactional</code> 을 붙이거나, 자기 프록시를 주입받아 호출.</p>`),
      ],
      explain: `<p><code>@Transactional</code> 은 마법이 아니라 <code>TransactionInterceptor</code> 를 단 <b>AOP 프록시</b>입니다. 그래서 self-invocation, <code>private</code>/<code>final</code> 메서드, <code>@PostConstruct</code> 안(아직 프록시 이전의 <code>this</code>)에서의 호출에는 트랜잭션이 걸리지 않습니다.</p>
<p>트랜잭션이 없으면 <code>save()</code> 는 리포지토리 자체 트랜잭션으로 즉시 커밋되고, 이후 던진 예외는 되돌릴 대상이 없습니다. "롤백이 안 돼요" 문의의 단골 원인입니다.</p>` },
  ]
});
