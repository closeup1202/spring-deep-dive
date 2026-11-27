STAGES.push({
  id: 'tx', title: '@Transactional', short: '프록시·전파·롤백',
  desc: '롤백 규칙, 프록시 우회(self-invocation), 전파 옵션, readOnly 함정을 "그래서 DB에 남나?" 관점으로 예측해 봅니다.',
  setup: `Spring Boot 3 + Spring Data JPA(Hibernate 6) + H2.
@Service 빈은 CGLIB 프록시로 감싸져 있고, 각 테스트 시작 시 DB 는 비어 있다고 가정.
"외부에서 호출" = 다른 빈(또는 테스트 코드)이 주입받은 프록시를 통해 호출.`,
  questions: [
    { id: 'TX-1', title: '예외 종류별 롤백 규칙', src: 'transaction · TxRunner / MemberService',
      scenario: `@Transactional
public void saveAndThrowUncheckedException(String name) {
    memberRepository.save(new Member(name));          // Member1
    throw new RuntimeException("...");
}
@Transactional
public void saveAndThrowCheckedException(String name) throws Exception {
    memberRepository.save(new Member(name));          // Member2
    throw new Exception("...");
}
@Transactional(rollbackFor = Exception.class)
public void saveAndThrowCheckedExceptionWithRollbackOption(String name) throws Exception {
    memberRepository.save(new Member(name));          // Member3
    throw new Exception("...");
}
// TxRunner 가 세 메서드를 차례로 호출하고 예외는 각각 catch`,
      parts: [
        many('세 호출이 끝난 뒤 DB 에 남아 있는 회원을 모두 고르세요 (중간 deleteAll 은 없다고 가정)', ['Member1', 'Member2', 'Member3'], [1]),
        one('`Error`(예: `OutOfMemoryError`)가 던져지면 기본 설정에서는?', ['커밋된다 (Checked 와 같은 취급)', '롤백된다', '트랜잭션 매니저가 예외를 삼키고 커밋한다'], 1),
      ],
      explain: `<p>기본 롤백 규칙은 <b><code>RuntimeException</code> 과 <code>Error</code> 만 롤백</b>, Checked 예외는 <b>커밋</b>입니다(<code>DefaultTransactionAttribute.rollbackOn</code>).</p>
<p>그래서 Member2 만 남습니다. Checked 예외를 "복구 가능한 비즈니스 예외"로 보는 EJB 시절 관례를 이어받은 것이라, <code>InsufficientFundsException</code> 같은 Checked 예외를 던지는 이체 코드는 출금만 커밋되는 사고가 납니다. <code>rollbackFor</code> 를 쓰거나 RuntimeException 계열로 설계하세요.</p>` },

    { id: 'TX-2', title: '같은 클래스 내부 호출', src: 'transaction · ProxyBypassService',
      scenario: `@Service
public class ProxyBypassService {
    public void testProxyBypass() {             // @Transactional 없음
        try {
            saveWithTransaction();              // this.saveWithTransaction()
        } catch (Exception e) { log.error(...); }
    }

    @Transactional
    public void saveWithTransaction() {
        memberRepository.save(new Member("ProxyBypass-Before-Exception"));
        throw new RuntimeException("Intentional");
    }
}
// 외부에서 proxyBypassService.testProxyBypass() 호출`,
      parts: [
        one('"ProxyBypass-Before-Exception" 회원은?', ['롤백되어 DB 에 없다', 'DB 에 남는다', 'save 시점에 TransactionRequiredException 이 난다'], 1),
        many('이 문제를 고치는 방법으로 올바른 것을 모두 고르세요', ['`saveWithTransaction` 을 별도 빈으로 분리해 주입받아 호출', '`testProxyBypass` 에도 `@Transactional` 을 붙인다 (catch 는 그대로)', '`saveWithTransaction` 을 `private` 으로 바꾼다', '`TransactionTemplate` 으로 해당 블록을 감싼다'], [0, 3]),
      ],
      explain: `<p><code>this.saveWithTransaction()</code> 은 프록시가 아니라 <b>원본 객체</b>의 메서드를 직접 부르므로 트랜잭션 어드바이스가 끼어들 틈이 없습니다. 그런데 <code>SimpleJpaRepository.save()</code> 자체가 <code>@Transactional</code> 이라, save 는 <b>자기만의 짧은 트랜잭션으로 즉시 커밋</b>되고 뒤의 예외는 아무것도 되돌리지 못합니다.</p>
<p>바깥 메서드에 <code>@Transactional</code> 만 붙이면 save 가 그 트랜잭션에 참여하긴 하지만, 예외를 안에서 catch 해 정상 종료하므로 <b>여전히 커밋</b>됩니다 — 함정 보기. 가장 확실한 건 빈 분리 또는 <code>TransactionTemplate</code> 입니다. <code>private</code> 은 오히려 프록시가 아예 못 가로챕니다.</p>` },

    { id: 'TX-3', title: '삼킨 예외와 rollback-only', src: 'transaction · anti-patterns ④ / LEARN 2',
      scenario: `@Service class OrderService {
    @Transactional
    public void order() {
        orderRepository.save(new Order());          // A
        try {
            pointService.addPoint();                // 다른 빈, @Transactional(REQUIRED)
        } catch (RuntimeException e) {              // addPoint 가 RuntimeException 던짐
            log.warn("포인트 실패, 주문은 계속");
        }
    }
}
// 외부에서 orderService.order() 호출`,
      parts: [
        one('order() 를 호출한 쪽은 무엇을 받나?', ['정상 리턴, 주문 A 커밋', '정상 리턴, 주문 A 롤백', '`UnexpectedRollbackException`, 주문 A 롤백', '`RuntimeException`(원래 예외), 주문 A 롤백'], 2),
        one('같은 코드에서 `pointService.addPoint()` 가 아니라 같은 클래스의 `this.addPoint()` 였다면? (예외는 똑같이 catch)', ['정상 리턴, 주문 A 커밋', '`UnexpectedRollbackException`, 주문 A 롤백', '주문 A 는 커밋, 포인트 변경만 롤백'], 0),
      ],
      explain: `<p>REQUIRED 로 <b>참여</b>한 내부 트랜잭션에서 RuntimeException 이 프록시를 빠져나가면, 내부는 물리 트랜잭션을 직접 롤백할 수 없으니 <b>공유 트랜잭션에 rollback-only 마크</b>만 남깁니다. 바깥이 예외를 삼켜 커밋을 시도하면 매니저가 마크를 보고 롤백한 뒤 "커밋하려 했는데 롤백됐다"는 뜻으로 <code>UnexpectedRollbackException</code> 을 던집니다.</p>
<p>self-invocation 이면 내부 프록시를 안 거치므로 마크도 안 찍히고, 그냥 catch 된 평범한 예외 → <b>커밋</b>됩니다. 이 경우 addPoint 가 예외 전에 바꾼 것도 같이 커밋되니 주의. 부분 실패를 허용하려면 내부를 <code>REQUIRES_NEW</code> 로 분리하세요.</p>` },

    { id: 'TX-4', title: 'REQUIRES_NEW 데이터 불일치?', src: 'transaction · PropagationConflictService.testDataInconsistency',
      scenario: `@Service public class PropagationConflictService {
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void requiresNewMethod() {
        memberRepository.save(member("RequiresNew-Member"));
    }

    @Transactional
    public void testDataInconsistency() {
        memberRepository.save(member("Outer-Member"));
        requiresNewMethod();                         // 같은 클래스!
        throw new RuntimeException("Outer rollback!");
    }
}
// 외부에서 testDataInconsistency() 호출
// 코드 주석: "Outer 는 롤백, RequiresNew 는 커밋 -> 데이터 불일치!"`,
      parts: [
        one('실제로 DB 에 남는 것은?', ['RequiresNew-Member 만', 'Outer-Member 만', '둘 다 남음', '둘 다 없음'], 3),
        one('`requiresNewMethod` 를 다른 빈으로 옮겨 프록시로 호출하면?', ['RequiresNew-Member 만 남음', '둘 다 없음', '둘 다 남음', 'Outer-Member 만 남음'], 0),
      ],
      explain: `<p>함정입니다. <code>requiresNewMethod()</code> 는 self-invocation 이라 <code>REQUIRES_NEW</code> 가 <b>무시</b>되고 바깥 트랜잭션 안에서 실행됩니다. 바깥이 RuntimeException 으로 롤백되면 둘 다 사라집니다 — 주석이 말하는 "불일치"는 이 코드로는 재현되지 않습니다.</p>
<p>다른 빈으로 분리하면 바깥은 suspend 되고 내부가 <b>별도 물리 트랜잭션으로 먼저 커밋</b>됩니다. 이후 바깥 롤백은 이미 커밋된 내부 결과를 되돌리지 못해 RequiresNew-Member 만 남습니다. 감사 로그처럼 "무조건 남아야 하는" 데이터에만 쓰세요.</p>` },

    { id: 'TX-5', title: 'MANDATORY 는 정말 터질까', src: 'transaction · PropagationConflictService',
      scenario: `@Transactional(propagation = Propagation.MANDATORY)
public void mandatoryMethod() { memberRepository.save(member("Mandatory")); }

public void testMandatoryWithoutTransaction() {   // @Transactional 없음
    try {
        mandatoryMethod();   // 주석: "IllegalTransactionStateException 발생!"
    } catch (Exception e) { log.error("Expected exception: ..."); }
}
// 외부에서 testMandatoryWithoutTransaction() 호출`,
      parts: [
        one('실제 결과는?', ['`IllegalTransactionStateException` 이 catch 되어 로그만 찍힌다', '예외 없이 실행되고 "Mandatory" 회원이 커밋된다', '`TransactionRequiredException` 으로 save 가 실패한다'], 1),
        many('다른 빈에서 프록시로 호출할 때 예외(`IllegalTransactionStateException`)가 나는 조합을 모두 고르세요', ['트랜잭션 없이 `MANDATORY` 메서드 호출', '트랜잭션 안에서 `NEVER` 메서드 호출', '트랜잭션 없이 `SUPPORTS` 메서드 호출', '트랜잭션 안에서 `NOT_SUPPORTED` 메서드 호출'], [0, 1]),
      ],
      explain: `<p>또 self-invocation 입니다. 전파 속성 검사도 프록시(<code>TransactionInterceptor</code>)가 하는 일이라 내부 호출에선 <code>MANDATORY</code> 가 그냥 장식이 됩니다. save 는 리포지토리 자체 트랜잭션으로 커밋됩니다. 같은 이유로 <code>testNeverWithTransaction()</code> 도 예외 없이 Never-Member 를 바깥 트랜잭션에서 저장합니다.</p>
<p>프록시를 거치면 <code>MANDATORY</code>(없으면 예외)와 <code>NEVER</code>(있으면 예외)만 터집니다. <code>SUPPORTS</code> 는 없으면 트랜잭션 없이, <code>NOT_SUPPORTED</code> 는 기존 것을 suspend 하고 트랜잭션 없이 실행합니다.</p>` },

    { id: 'TX-6', title: '접근 제어자와 프록시', src: 'transaction · InvalidModifierService',
      parts: [
        many('Spring 6 (Boot 3) CGLIB 프록시 빈을 외부에서 호출할 때 `@Transactional` 이 적용되는 메서드를 모두 고르세요', ['`public void a()`', '`protected void b()`', '`void c()` (package-private)', '`private void d()`', '`public final void e()`', '`public static void f()`'], [0, 1, 2]),
        one('`public final` 메서드를 프록시를 통해 외부에서 호출했고, 그 안에서 주입받은 `memberRepository` 를 쓴다면?', ['트랜잭션 없이 정상 동작', '`NullPointerException` 이 날 수 있다', '컴파일 에러'], 1),
      ],
      explain: `<p>Spring 6.0 부터 클래스 기반(CGLIB) 프록시는 <b>protected / package-private</b> 메서드에도 트랜잭션을 적용합니다(인터페이스 기반 JDK 프록시는 여전히 public 만). 예전 LEARN 의 "public 에만"은 Spring 5 까지의 규칙입니다(LEARN.md 수정됨). 다만 같은 패키지 밖에서 호출할 수 있어야 의미가 있으니 실무에선 public 이 기본입니다.</p>
<p><code>private</code>/<code>final</code>/<code>static</code> 은 오버라이드가 불가능해 프록시가 못 가로챕니다. 특히 final 은 <b>프록시 객체 자신의</b> 메서드가 실행되는데, 프록시 인스턴스는 생성자 없이 만들어져 주입 필드가 <code>null</code> → NPE 가 납니다. (모듈의 <code>testFinalMethod()</code> 는 내부 호출이라 원본 객체에서 실행돼 NPE 는 안 납니다.)</p>` },

    { id: 'TX-7', title: 'readOnly 안에서 setter', src: 'transaction · ReadOnlyWriteService / LEARN 5',
      scenario: `@Transactional(readOnly = true)
public void rename(Long id) {
    Member m = memberRepository.findById(id).orElseThrow();
    m.setUsername("New Name");
}
// 외부에서 rename(1L) 호출, 정상 종료`,
      parts: [
        one('종료 후 DB 의 username 은?', ['"New Name" 으로 UPDATE 된다', '변경되지 않는다 (예외도 없음)', '`TransactionSystemException` 이 나고 롤백된다'], 1),
        many('Hibernate + `readOnly = true` 에서 실제로 일어나는 일을 모두 고르세요', ['Session FlushMode 가 MANUAL 로 바뀐다', '조회 엔티티의 스냅샷을 만들지 않아 dirty checking 이 안 된다', 'JDBC Connection 에 `setReadOnly(true)` 힌트가 전달된다', 'INSERT/UPDATE SQL 을 Spring 이 파싱해 예외를 던진다'], [0, 1, 2]),
      ],
      explain: `<p>Spring 의 <code>HibernateJpaDialect</code> 는 readOnly 트랜잭션에서 <b>FlushMode.MANUAL</b> + <b>Session defaultReadOnly</b> 를 설정하고, 커넥션에 read-only 힌트를 줍니다. 그래서 flush 가 일어나지 않고 스냅샷도 없어 변경은 <b>조용히 버려집니다</b>. 에러가 안 나서 더 위험합니다.</p>
<p>Spring 이 SQL 을 검사하는 일은 없습니다. 쓰기 SQL 이 실제로 막히느냐는 DB/드라이버가 read-only 커넥션을 어떻게 다루느냐(MySQL 은 에러, 일부 DB 는 무시)에 달려 있습니다.</p>` },

    { id: 'TX-8', title: 'readOnly 가 쓰기 서비스를 부르면', src: 'transaction · ReadOnlyCallWriteService / WriteHelperService',
      scenario: `@Service class OrderService {
    @Transactional(readOnly = true)
    public void viewOrder(Long id) {
        inventoryService.decreaseStock(id);   // 다른 빈
    }
}
@Service class InventoryService {
    @Transactional                            // REQUIRED, readOnly=false
    public void decreaseStock(Long id) {
        Stock s = stockRepository.findById(id).orElseThrow();
        s.decrease();                         // dirty checking 기대
    }
}`,
      parts: [
        one('재고 변경은?', ['반영된다 — 내부가 readOnly=false 로 새 트랜잭션을 연다', '반영되지 않는다 — 바깥 readOnly 트랜잭션에 참여한다', '`IllegalTransactionStateException` 으로 즉시 실패한다'], 1),
        one('`decreaseStock` 만 고쳐서 반영되게 하는 가장 직접적인 방법은?', ['`@Transactional(readOnly = false)` 로 명시', '`@Transactional(propagation = Propagation.REQUIRES_NEW)`', '`@Transactional(isolation = Isolation.SERIALIZABLE)`'], 1),
      ],
      explain: `<p>REQUIRED 는 기존 트랜잭션에 <b>참여</b>할 뿐, 자기 속성(readOnly, isolation, timeout)을 적용하지 않습니다. 이미 MANUAL flush + read-only 세션으로 열린 바깥 트랜잭션 안에서 실행되므로 변경이 flush 되지 않습니다. 기본값(<code>validateExistingTransaction=false</code>)에선 경고도 없습니다.</p>
<p><code>readOnly=false</code> 를 명시해도 참여 시엔 무시됩니다. <code>REQUIRES_NEW</code> 로 새 물리 트랜잭션을 열거나, 애초에 조회 메서드가 쓰기를 부르지 않도록 구조를 바꾸는 게 맞습니다.</p>` },

    { id: 'TX-9', title: 'NESTED 와 외부 롤백', src: 'transaction · LEARN 4 (전파 옵션)',
      scenario: `@Transactional                       // outer
public void outer() {
    repo.save(a);
    try { child.nested(); }             // 다른 빈, propagation = NESTED, 예외 던짐
    catch (RuntimeException e) {}
    repo.save(b);
}`,
      parts: [
        one('outer() 가 정상 종료하면 (DataSourceTransactionManager, savepoint 지원 DB 가정)?', ['a, b 커밋 / nested 작업만 savepoint 로 롤백', '전부 롤백 + `UnexpectedRollbackException`', 'a, b, nested 작업 모두 커밋'], 0),
        one('반대로 nested() 는 성공하고 outer() 가 마지막에 RuntimeException 을 던지면 nested 작업은?', ['이미 커밋돼 남는다 (REQUIRES_NEW 처럼)', '함께 롤백된다'], 1),
      ],
      explain: `<p><code>NESTED</code> 는 새 물리 트랜잭션이 아니라 <b>같은 트랜잭션 안의 savepoint</b> 입니다. 내부 실패는 savepoint 까지만 되돌리고 rollback-only 마크를 남기지 않으므로, 바깥은 계속 진행해 커밋할 수 있습니다(TX-3 의 REQUIRED 와 대비).</p>
<p>하지만 내부의 "커밋"은 savepoint 해제일 뿐이라 바깥이 롤백되면 같이 사라집니다. REQUIRES_NEW 와 정반대 성질입니다. JPA 에서는 savepoint 로 DB 는 되돌려도 영속성 컨텍스트(1차 캐시)는 되돌리지 않아 상태가 어긋날 수 있으니 주의하세요.</p>` },

    { id: 'TX-10', title: '낙관적 락 재시도는 왜 TransactionTemplate?', src: 'transactiontemplate · AccountService (RetryTemplate + TransactionTemplate)',
      scenario: `@Transactional
public void transfer(...) {
    retryTemplate.execute(ctx -> {
        Account from = accountRepository.findById(fromId).orElseThrow();
        from.withdraw(amount);
        accountRepository.saveAndFlush(from);   // @Version 충돌 시 OptimisticLockingFailureException
        return null;
    });
}`,
      parts: [
        text('이 코드에서 재시도가 성공하지 못하는 이유 2가지와, 올바른 구조를 쓰세요.', `<p>① 재시도가 <b>같은 트랜잭션/같은 영속성 컨텍스트</b> 안에서 돈다 → <code>findById</code> 가 1차 캐시의 낡은 엔티티(옛 version)를 그대로 돌려줘 또 충돌한다.</p>
<p>② 첫 충돌 시 트랜잭션이 이미 <b>rollback-only</b> 로 마크되어(리포지토리 프록시를 빠져나간 RuntimeException) 재시도가 성공해도 마지막 커밋에서 <code>UnexpectedRollbackException</code>.</p>
<p>해결: 바깥에 <code>@Transactional</code> 을 두지 않고, <code>retryTemplate.execute(ctx -&gt; txTemplate.execute(status -&gt; {...}))</code> 처럼 <b>시도마다 새 트랜잭션</b>을 연다. (또는 <code>@Retryable</code> 을 <code>@Transactional</code> 바깥 프록시에 두기)</p>`),
      ],
      explain: `<p>재시도 단위 = 트랜잭션 단위여야 합니다. <code>TransactionTemplate.execute()</code> 는 호출할 때마다 새 트랜잭션(=새 EntityManager)을 열어 최신 version 을 다시 읽으므로 재시도가 의미를 가집니다.</p>
<p>같은 원리로 <code>@Retryable</code> + <code>@Transactional</code> 을 한 메서드에 쓸 때는 Retry 어드바이스가 트랜잭션 어드바이스보다 <b>바깥</b>에 있어야 합니다. 프로그래밍 방식은 이런 경계를 코드로 명확히 보여준다는 장점이 있습니다.</p>` },
  ]
});
