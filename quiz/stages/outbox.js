STAGES.push({
  id: 'outbox', title: '이벤트 & Outbox', short: '커밋과 메시지',
  desc: 'Spring 이벤트 리스너의 실행 시점에서 시작해, DB 커밋과 메시지 발행을 어떻게 묶는지(Outbox)까지. 유실·중복·순서를 예측해 보세요.',
  setup: `springevents: MemberService.join() 은 @Transactional, 회원 저장 후 publishEvent(MemberJoinedEvent).
  MemberEventListener 에 @EventListener / AFTER_COMMIT / AFTER_ROLLBACK / BEFORE_COMMIT / @Async+AFTER_COMMIT 리스너가 있음.
transaction-outbox-pattern: OrderService.createOrder() 가 Order + OutboxEvent(PENDING) 를 같은 트랜잭션에 저장,
  OutboxProcessor 가 @Scheduled(fixedDelay=5000) + @Transactional 로 PENDING 을 폴링해 Kafka 로 발행.
Spring Boot 3.4 (Spring Framework 6.2) 기준.`,
  questions: [
    { id: 'OB-1', title: '@EventListener 가 터지면', src: 'springevents · EventTransactionTest.normalListenerExceptionRollback',
      scenario: `@Transactional
public void join(String name, String email) {
    memberRepository.save(name);
    eventPublisher.publish(new MemberJoinedEvent(name, email));
}

@EventListener
public void handleNormal(MemberJoinedEvent e) {
    if (e.name().contains("FailNormal")) throw new RuntimeException();
}

memberService.join("FailNormal", "a@b.com");`,
      parts: [
        one('`handleNormal` 은 언제, 어느 스레드에서 실행되나요?', ['커밋 후, 별도 스레드에서', '`publishEvent()` 호출 즉시, 같은 스레드에서 (동기)', '커밋 직전, 같은 스레드에서', '메서드가 끝난 뒤 이벤트 큐에서 꺼내 실행'], 1),
        one('회원 "FailNormal" 은 DB 에 남나요?', ['남는다 — 리스너는 별개 작업이다', '남는다 — 이벤트 예외는 Spring 이 삼킨다', '남지 않는다 — 예외가 `join()` 밖으로 전파되어 트랜잭션이 롤백된다'], 2),
      ],
      explain: `<p><code>@EventListener</code> 는 <b>그냥 메서드 호출</b>입니다. <code>publishEvent()</code> 안에서 리스너가 동기로 실행되므로 리스너의 예외가 곧 <code>join()</code> 의 예외가 되고, <code>@Transactional</code> 이 RuntimeException 을 보고 롤백합니다.</p><p>"축하 메일 실패 → 회원가입 롤백" 같은 사고가 여기서 납니다. 부가 작업은 트랜잭션 결과를 보고 실행해야 합니다 → <code>@TransactionalEventListener</code>.</p>` },

    { id: 'OB-2', title: '롤백되면 누가 실행되나', src: 'springevents · MemberService.joinAndFail',
      scenario: `@Transactional
public void joinAndFail(String name, String email) {
    memberRepository.save(name);
    eventPublisher.publish(new MemberJoinedEvent(name, email));
    throw new RuntimeException("DB Error occurred!");   // 발행 후 예외
}`,
      parts: [
        many('`MemberEventListener` 의 리스너 중 실제로 실행되는 것을 모두 고르세요.', ['`@EventListener handleNormal`', '`BEFORE_COMMIT handleBeforeCommit`', '`AFTER_COMMIT handleAfterCommit`', '`AFTER_ROLLBACK handleAfterRollback`', '`@Async + AFTER_COMMIT handleAsyncAfterCommit`'], [0, 3]),
      ],
      explain: `<p><code>@EventListener</code> 는 발행 즉시 실행되므로 <b>이후에 롤백되더라도 이미 실행된 뒤</b>입니다. (메일을 여기서 보냈다면 "가입 안 된 회원에게 환영 메일"이 나갑니다.)</p><p><code>@TransactionalEventListener</code> 는 발행 시점에 실행되지 않고 트랜잭션 동기화에 <b>등록만</b> 됩니다. 커밋이 일어나지 않았으니 BEFORE_COMMIT/AFTER_COMMIT(비동기 포함)은 실행되지 않고, AFTER_ROLLBACK 만 실행됩니다.</p>` },

    { id: 'OB-3', title: 'AFTER_COMMIT 에서 예외', src: 'springevents · EventTransactionTest.afterCommitListenerExceptionCommit',
      scenario: `@TransactionalEventListener(phase = AFTER_COMMIT)
public void handleAfterCommit(MemberJoinedEvent e) {
    if (e.name().contains("FailAfterCommit")) throw new RuntimeException();
}

memberService.join("FailAfterCommit", "a@b.com");`,
      parts: [
        one('회원 "FailAfterCommit" 은 DB 에 남나요?', ['남는다 — 이미 커밋이 끝난 뒤 실행된다', '남지 않는다 — 리스너 예외로 롤백', '경우에 따라 다르다 — 커밋과 리스너가 경쟁한다'], 0),
        one('`join()` 을 호출한 쪽은 이 `RuntimeException` 을 받나요? (리스너는 동기 실행)', ['받는다 — 동기이므로 그대로 전파된다', '받지 않는다 — `afterCompletion` 콜백에서 실행되어 예외는 로그로만 남는다', '받지 않는다 — 별도 스레드에서 실행되기 때문이다'], 1),
      ],
      explain: `<p>AFTER_COMMIT 리스너는 커밋 <b>이후</b> <code>TransactionSynchronization.afterCompletion</code> 단계에서 호출됩니다. 커밋은 이미 끝났으니 롤백할 방법이 없습니다.</p><p>또 Spring 은 afterCompletion 콜백의 예외를 잡아서 <b>로그만 남깁니다</b>. 스레드는 같지만(동기) 호출자에게는 예외가 오지 않습니다. 그래서 테스트도 try/catch 로 감싸 두었지만 실제로는 catch 에 들어오지 않습니다. 결과적으로 <b>메일 발송 실패가 조용히 묻힐 수 있다</b>는 점이 함정입니다. 재시도가 필요하면 Outbox 같은 장치를 따로 둬야 합니다.</p>` },

    { id: 'OB-4', title: 'AFTER_COMMIT 에서 DB 쓰기', src: 'springevents · LEARN.md §5',
      scenario: `@TransactionalEventListener(phase = AFTER_COMMIT)
@Transactional                       // (A) 기본 전파 REQUIRED
public void savePoint(MemberJoinedEvent e) {
    pointRepository.save(new Point(e.name(), 1000));
}`,
      parts: [
        one('Spring Boot 3.4 에서 (A) 처럼 `REQUIRED` 로 붙이면 어떻게 되나요?', ['정상 동작, 새 트랜잭션에서 커밋된다', '런타임에 `TransactionRequiredException`', '원래 트랜잭션이 재시작되어 회원과 포인트가 함께 커밋된다', '애플리케이션 기동 시 `IllegalStateException` — `REQUIRES_NEW` 나 `NOT_SUPPORTED` 만 허용된다'], 3),
        one('(A) 를 아예 빼고 `save()` 만 호출하면 포인트는?', ['이미 끝난 원래 트랜잭션에 "참여"한 것으로 처리되어 커밋이 보장되지 않는다 (유실 위험)', '항상 정상 커밋된다', '기동 시 에러가 난다'], 0),
      ],
      explain: `<p>AFTER_COMMIT 시점엔 트랜잭션은 커밋됐지만 커넥션·EntityManager 같은 리소스는 아직 스레드에 묶여 있습니다. 그래서 이때 실행한 데이터 접근 코드는 <b>끝난 트랜잭션에 참여</b>하고, Spring 문서대로 그 변경은 <b>커밋되지 않습니다</b>. 에러 없이 조용히 사라지는 게 가장 위험합니다.</p><p>해결책은 <code>@Transactional(propagation = REQUIRES_NEW)</code> 입니다. Spring 6.1부터는 실수를 막으려고 <code>@TransactionalEventListener</code> 에 REQUIRED 같은 <code>@Transactional</code> 을 붙이면 <b>기동할 때 실패</b>하게 바뀌었습니다.</p>` },

    { id: 'OB-5', title: '트랜잭션 없이 발행 / @Async', src: 'springevents · MemberEventListener.handleAsyncAfterCommit',
      parts: [
        one('`@Transactional` 이 없는 메서드에서 `publishEvent()` 하면 `@TransactionalEventListener(AFTER_COMMIT)` 는?', ['즉시 실행된다 (커밋할 게 없으니 바로)', '예외가 발생한다', '실행되지 않는다 — 기본 `fallbackExecution = false`'], 2),
        many('`@Async` + `AFTER_COMMIT` 리스너(`@EnableAsync` 적용)에 대해 맞는 것을 모두 고르세요.', ['커밋 후 별도 스레드(task executor)에서 실행된다', '리스너 예외가 `join()` 호출자에게 전파된다', '호출 스레드는 리스너가 끝날 때까지 기다리지 않는다', '리스너 안의 DB 작업은 자동으로 원래 트랜잭션에 포함된다', '`@EnableAsync` 가 없으면 동기로 실행된다'], [0, 2, 4]),
      ],
      explain: `<p>트랜잭션 리스너는 "트랜잭션의 단계"에 실행을 예약하는 장치라서, <b>트랜잭션이 없으면 아무 일도 하지 않습니다</b>. 이벤트가 조용히 버려지므로, 트랜잭션 밖에서도 실행해야 한다면 <code>fallbackExecution = true</code> 를 줘야 합니다.</p><p><code>@Async</code> 를 붙이면 다른 스레드에서 실행되어 응답 지연은 사라지지만 예외는 <code>AsyncUncaughtExceptionHandler</code> 로 가고, 트랜잭션도 공유하지 않습니다(필요하면 리스너에서 새로 엽니다). <code>@EnableAsync</code> 가 없으면 <code>@Async</code> 는 무시되고 동기로 실행됩니다. springevents 는 <code>SpringEventsApplication</code> 에 붙어 있습니다.</p>` },

    { id: 'OB-6', title: 'Dual write: 트랜잭션 안에서 send', src: 'transaction-outbox-pattern · LEARN.md 문제 상황',
      scenario: `@Transactional
public Order createOrder(OrderRequest req) {
    Order order = orderRepository.save(new Order(req));
    kafkaTemplate.send("OrderCreated", order.getId().toString(), json(order));
    stockService.decrease(req);        // ← 여기서 재고 부족 예외!
    return order;
}`,
      parts: [
        one('재고 부족 예외가 나면 결과는?', ['주문 롤백, 메시지도 취소된다', '주문은 커밋, 메시지는 유실', '주문과 메시지 모두 남는다', '주문은 롤백, 메시지는 이미 발행됨 → 없는 주문의 이벤트(유령 이벤트)'], 3),
        many('이 코드 구조(같은 메서드에서 DB 쓰기 + 브로커 send)에서 생길 수 있는 문제를 모두 고르세요.', ['DB 는 롤백됐는데 메시지는 나감', 'DB 는 커밋됐는데 send 가 실패해 메시지 유실', 'Kafka 가 느리면 DB 트랜잭션(커넥션·락)이 그만큼 길게 잡힘', 'Kafka 장애 시 주문 API 자체가 실패할 수 있음'], [0, 1, 2, 3]),
      ],
      explain: `<p>DB 와 Kafka 는 <b>서로 다른 두 시스템</b>이라 하나의 로컬 트랜잭션으로 묶이지 않습니다. 이게 <b>dual-write 문제</b>입니다. send 를 앞에 두면 유령 이벤트가 생기고, 뒤에 두거나 AFTER_COMMIT 으로 옮기면 "커밋됐는데 send 실패 → 유실"이 생깁니다. 순서만 바꿔서는 해결되지 않습니다.</p><p>Outbox 는 "메시지를 보낸다"를 <b>"보낼 메시지를 DB 에 쓴다"</b>로 바꿔서, 쓰기를 한 시스템(DB) 하나로 모읍니다.</p>` },

    { id: 'OB-7', title: 'Outbox 저장의 원자성', src: 'transaction-outbox-pattern · OrderService.createOrder',
      scenario: `@Transactional
public Order createOrder(...) {
    Order saved = orderRepository.save(order);
    String payload = createOrderCreatedEventPayload(saved);  // JSON 직렬화
    outboxEventRepository.save(new OutboxEvent(..., "OrderCreated", payload));
    return saved;
}`,
      parts: [
        one('직렬화에서 `JsonProcessingException` → `RuntimeException` 으로 다시 던지면 `orders` / `outbox_events` 는?', ['주문 0건, 아웃박스 0건', '주문 1건, 아웃박스 0건', '주문 1건, 아웃박스 1건(FAILED)'], 0),
        one('Kafka 브로커가 완전히 다운된 상태에서 `createOrder()` 를 호출하면?', ['주문 API 가 실패한다', '주문은 커밋되고 이벤트는 버려진다', '주문과 PENDING 이벤트가 커밋되고, 브로커가 복구되면 프로세서가 발행한다'], 2),
      ],
      explain: `<p>Order 와 OutboxEvent 가 <b>같은 DB, 같은 트랜잭션</b>에 들어가므로 둘 다 커밋되거나 둘 다 롤백됩니다. "주문은 있는데 이벤트가 없다"는 상태가 생기지 않습니다.</p><p><code>createOrder()</code> 는 Kafka 에 전혀 접근하지 않으므로 브로커 장애와 <b>격리</b>됩니다. 대신 발행은 폴링 주기(5초)만큼 <b>늦어집니다</b>. 결과적 일관성(eventual consistency)입니다.</p>` },

    { id: 'OB-8', title: 'send 후 커밋 전에 죽으면', src: 'transaction-outbox-pattern · OutboxProcessor.processOutboxEvents',
      scenario: `@Scheduled(fixedDelay = 5000)
@Transactional
public void processOutboxEvents() {
    for (OutboxEvent e : repo.findByStatusOrderByCreatedAtAsc(PENDING)) {
        kafkaTemplate.send(e.getEventType(), e.getAggregateId(), e.getPayload());
        e.markAsProcessed();
    }
}   // ← 커밋

이벤트 3건을 send 한 직후, 커밋 전에 프로세스가 kill -9 됨 → 재기동`,
      parts: [
        one('재기동 후 컨슈머 입장에서 결과는?', ['3건 유실', '3건이 한 번 더 발행됨 (중복)', '정확히 한 번씩만 받음', 'Kafka 가 자동으로 중복을 제거해 준다'], 1),
        text('그래서 컨슈머는 어떻게 만들어야 하나요? 멱등 처리 방법을 구체적으로 쓰세요 (무엇을 키로, 어디에 기록하는지).', `<p>메시지에 <b>고유 이벤트 ID</b>(예: outbox 의 <code>id</code>)를 담아 보내고, 컨슈머는 <code>processed_event(event_id PK/UNIQUE)</code> 에 그 ID 를 <b>비즈니스 처리와 같은 트랜잭션에서</b> insert 합니다. 중복이면 unique 위반이 나서 건너뜁니다. "exists 로 조회 후 처리" 방식은 동시에 두 건이 오면 둘 다 통과하므로 <b>unique 제약</b>으로 막는 게 안전합니다. <code>orderId</code> 를 키로 쓰면 같은 주문의 다른 이벤트까지 막히니 이벤트 ID 를 써야 합니다. 상태 전이(<code>WHERE status='PENDING'</code>) 같은 자연스러운 멱등 연산도 방법입니다.</p>`),
      ],
      explain: `<p>Kafka 에는 이미 나갔지만 PROCESSED 업데이트는 롤백됐으므로, 다음 폴링에서 3건이 다시 PENDING 으로 조회되어 <b>또 발행</b>됩니다. 브로커 전송과 DB 업데이트 사이에는 항상 이 틈이 있어서 Outbox 가 보장하는 것은 <b>at-least-once</b>(최소 한 번)이지 exactly-once 가 아닙니다.</p><p>그래서 "유실 없음"의 대가로 <b>중복은 컨슈머가 멱등하게 흡수</b>한다는 게 이 패턴의 전제입니다. 또 메서드 전체가 트랜잭션 하나라서 100건 중 마지막에 커밋이 실패해도 100건이 모두 재발행됩니다.</p>` },

    { id: 'OB-9', title: 'send() 는 비동기다', src: 'transaction-outbox-pattern · OutboxProcessor',
      scenario: `try {
    kafkaTemplate.send(topic, key, payload);   // CompletableFuture 반환, 결과 안 봄
    event.markAsProcessed();
} catch (Exception ex) {
    event.markAsFailed();
}
// 브로커가 메시지를 거부(예: 토픽 권한 없음, 재시도 소진)`,
      parts: [
        one('이때 가장 가능성 높은 결과는?', ['catch 로 들어가 FAILED 로 표시된다', '트랜잭션 전체가 롤백된다', 'send 는 바로 반환되고 실패는 future 로 전달 → catch 를 안 타고 PROCESSED 로 커밋 → 메시지 유실', '다음 폴링에서 자동 재시도된다'], 2),
        many('Outbox 의 "유실 없음" 보장을 지키는 수정으로 적절한 것을 모두 고르세요.', ['`send(...).get(timeout)` 으로 브로커 ack 를 확인한 뒤 PROCESSED 처리', '`acks=all` + 프로듀서 재시도 설정', '`markAsProcessed()` 를 `send()` 보다 먼저 호출', 'ack 를 못 받으면 PENDING 그대로 두어 다음 폴링에서 재발행'], [0, 1, 3]),
      ],
      explain: `<p><code>KafkaTemplate.send()</code> 는 레코드를 프로듀서 버퍼에 넣고 <code>CompletableFuture</code> 를 반환합니다. 실제 전송 결과는 나중에 future 로 오므로, 결과를 보지 않으면 <b>try/catch 는 브로커 실패를 거의 잡지 못합니다</b>. 이 모듈 코드는 그 상태로 PROCESSED 를 찍어 버려서 Outbox 를 쓰면서도 유실이 생깁니다.</p><p>원칙은 <b>"브로커 ack 확인 → 그 다음에 PROCESSED"</b>입니다. 순서를 반대로 하면 at-most-once(유실 가능)가 되고, ack 후 표시하면 at-least-once(중복 가능)가 됩니다. 후자를 고르고 중복은 컨슈머가 처리합니다.</p>` },

    { id: 'OB-10', title: '인스턴스 2대, 그리고 순서', src: 'transaction-outbox-pattern · OutboxProcessor / OutboxEventRepository',
      scenario: `앱을 2대로 늘림. 두 대 모두 5초마다 processOutboxEvents() 실행.
조회: findByStatusOrderByCreatedAtAsc(PENDING)   // 락 없음
발행: kafkaTemplate.send(topic = eventType, key = aggregateId, payload)

주문 #7 의 이벤트: (1) OrderCreated  (2) OrderPaid  (3) OrderCancelled
(2) 발행이 실패해 FAILED 로 표시되고 (3) 은 성공`,
      parts: [
        one('두 인스턴스가 같은 순간에 폴링하면?', ['같은 PENDING 행을 둘 다 읽어 같은 이벤트가 두 번 발행될 수 있다', 'DB 가 알아서 한 쪽에만 행을 준다', '두 번째 인스턴스는 낙관적 락 예외로 반드시 멈춘다'], 0),
        many('이 구성에서 순서·누락과 관련해 맞는 것을 모두 고르세요.', ['같은 토픽 안에서는 key 가 같으니 같은 파티션 → 주문 #7 의 순서가 유지된다', '`topic = eventType` 이라 세 이벤트가 서로 다른 토픽으로 가서 토픽 간 순서는 보장되지 않는다', '(2) 는 FAILED 라 `PENDING` 조회에 다시 잡히지 않아 영원히 발행되지 않는다', '(3) 이 (2) 보다 먼저 도착해 컨슈머가 "결제 전 취소"를 보게 될 수 있다', '`createdAt` 순 조회만으로 어떤 경우에도 전역 순서가 보장된다'], [0, 1, 2, 3]),
      ],
      explain: `<p>락 없는 폴링을 여러 대가 하면 <b>같은 행을 동시에 집어서 중복 발행</b>합니다. 해결책: <code>SELECT ... FOR UPDATE SKIP LOCKED</code> 로 행을 나눠 갖기, ShedLock 등으로 한 대만 실행, 또는 Debezium 같은 CDC 사용. 어느 쪽이든 중복은 결국 멱등 컨슈머가 막습니다.</p><p>순서는 <b>같은 토픽 + 같은 key(aggregateId) = 같은 파티션</b>일 때만 보장됩니다. 이벤트 타입별로 토픽을 나누면 같은 주문의 이벤트끼리 순서가 사라집니다. 또 이 코드는 FAILED 를 다시 조회하지 않아 (2) 가 <b>영원히 빠지고</b>, 실패를 건너뛰고 (3) 을 보내면 순서가 깨집니다. 순서가 중요하면 실패한 aggregate 의 다음 이벤트는 멈추고 재시도해야 합니다.</p>` },
  ]
});
