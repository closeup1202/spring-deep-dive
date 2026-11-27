STAGES.push({
  id: 'kafka', title: 'Kafka 핵심', short: '파티션·오프셋',
  desc: 'key → 파티션과 순서, 컨슈머 그룹 할당, 커밋 시점에 따른 유실/중복, ISR·멱등 프로듀서, 재시도와 DLT를 시나리오로 예측해 봅니다.',
  setup: `토픽 order-events: partitions=3, replicas=1 (KafkaTopicConfig)
프로듀서: enable.idempotence=true, acks=all, max.in.flight=5, key=orderId
컨슈머: group=order-service-group, enable.auto.commit=false,
        AckMode.MANUAL_IMMEDIATE, CooperativeStickyAssignor, concurrency=3
에러 핸들러: DefaultErrorHandler(ExponentialBackOff 1s×2, 최대 31s) + DeadLetterPublishingRecoverer → "<topic>.DLT"`,
  questions: [
    { id: 'KF-1', title: 'key 와 순서 보장', src: 'kafka-core · LEARN §3 파티션 선택 전략',
      scenario: `kafkaTemplate.send("order-events", "order-001", CREATED);
kafkaTemplate.send("order-events", "order-002", CREATED);
kafkaTemplate.send("order-events", "order-001", PAID);
kafkaTemplate.send("order-events", "order-002", PAID);
kafkaTemplate.send("order-events", "order-001", SHIPPED);
// 컨슈머 3개(concurrency=3)가 소비`,
      parts: [
        many('Kafka 가 보장하는 것을 모두 고르세요', [
          'order-001 의 CREATED → PAID → SHIPPED 는 이 순서로 소비된다',
          'order-001 과 order-002 의 이벤트가 보낸 순서 그대로 섞여서 소비된다',
          'order-001 이벤트 3건은 모두 같은 파티션에 저장된다',
          'order-001 과 order-002 는 반드시 서로 다른 파티션에 저장된다',
        ], [0, 2]),
        one('key 를 null 로 보내면 (Kafka 3.x 기본 파티셔너)?', [
          '항상 파티션 0 으로 간다',
          '메시지마다 라운드로빈으로 돌아간다',
          '배치가 찰 때까지 한 파티션에 붙여 보내는 Sticky 방식이라, 같은 주문 이벤트도 다른 파티션에 흩어질 수 있다',
        ], 2),
      ],
      explain: `<p>기본 파티셔너는 <code>murmur2(key) % 파티션 수</code> 로 파티션을 고릅니다. 같은 key → 같은 파티션 → <b>파티션 안에서만</b> 순서가 보장됩니다.</p>
<p>서로 다른 key 는 해시가 같은 파티션에 떨어질 수도 있고(3개뿐이니 흔함), 다른 파티션이면 둘 사이의 순서는 보장되지 않습니다. 순서 보장 범위는 "토픽 전체"가 아니라 "파티션 안"입니다.</p>
<p>key 가 없으면 Sticky Partitioning(2.4+)으로 배치 단위로 파티션을 바꾸므로, 순서가 필요한 이벤트는 반드시 <code>orderId</code> 같은 key 를 넣어야 합니다.</p>` },

    { id: 'KF-2', title: '누가 메시지를 받나', src: 'kafka-core · LEARN §1 파티션 소비 규칙 · KafkaConsumerConfig',
      scenario: `order-events: 파티션 3개
Pod A, Pod B 둘 다 같은 앱 (group=order-service-group, concurrency=3)
알림 서비스 Pod C (group=notification-group, concurrency=1)`,
      parts: [
        one('order-service-group 에서 실제로 파티션을 받아 일하는 컨슈머는 몇 개?', ['6개', '2개 (Pod 당 1개)', '3개 (나머지 3개는 유휴)', '1개'], 2),
        one('Pod C 는 order-events 메시지를 얼마나 받나?', [
          '받지 못한다 (이미 다른 그룹이 소비 중)',
          'A/B 와 나눠서 1/3 만 받는다',
          '모든 메시지를 독립적으로 받는다',
        ], 2),
        one('Pod B 를 종료했다 (CooperativeStickyAssignor). Pod A 의 컨슈머 중 이미 파티션을 갖고 있던 것은?', [
          '모두 파티션을 반납하고 재할당이 끝날 때까지 멈춘다',
          '자기 파티션은 계속 소비하고, B 가 갖던 파티션만 A 의 유휴 컨슈머들에게 넘어간다',
          'B 의 파티션은 session.timeout 이 지나야만 넘어가므로 A 는 영향이 없다',
        ], 1),
      ],
      explain: `<p>한 그룹 안에서 파티션 하나는 <b>컨슈머 하나</b>에게만 할당됩니다. 파티션 3개에 컨슈머 6개면 3개는 놀고, 최대 병렬도 = 파티션 수입니다. <code>concurrency</code> 를 파티션 수보다 키워도 의미가 없습니다.</p>
<p>그룹이 다르면 오프셋도 따로 관리하므로 Pod C 는 전체 메시지를 처음부터(자기 그룹 기준) 다 받습니다. Pub/Sub 은 "그룹 단위"입니다.</p>
<p>Eager(Range 등)는 리밸런싱 때 모두 반납하는 stop-the-world 지만, Cooperative 는 <b>이동이 필요한 파티션만</b> 회수/재할당합니다. 정상 종료라면 LeaveGroup 을 보내므로 session.timeout 을 기다리지 않습니다.</p>` },

    { id: 'KF-3', title: '파티션 3 → 6 증설', src: 'kafka-core · LEARN §1, §3',
      scenario: `운영 중 처리량이 부족해 order-events 파티션을 3 → 6 으로 늘렸다.
order-001 의 CREATED 는 증설 직전에, PAID 는 증설 직후에 발행됐다.
컨슈머 lag 이 꽤 쌓여 있는 상태.`,
      parts: [
        one('order-001 의 PAID 는 어디로 가나?', [
          '항상 CREATED 와 같은 파티션 (key 가 같으므로)',
          '해시 % 6 으로 다시 계산되므로 다른 파티션으로 갈 수 있다',
          '기존 데이터와 함께 새 파티션으로 재배치된다',
        ], 1),
        one('그 결과 일어날 수 있는 일은?', [
          'PAID 가 CREATED 보다 먼저 처리될 수 있다',
          '파티션이 늘었으니 순서 보장은 오히려 강해진다',
          '기존 메시지가 새 파티션으로 복사되며 중복 소비된다',
        ], 0),
      ],
      explain: `<p>파티션 수가 바뀌면 <code>hash(key) % N</code> 의 N 이 바뀌어 같은 key 가 다른 파티션으로 매핑될 수 있습니다. 이미 저장된 메시지는 <b>이동하지 않습니다</b>.</p>
<p>CREATED 가 lag 이 쌓인 옛 파티션에, PAID 가 한가한 새 파티션에 있으면 PAID 가 먼저 처리됩니다. 그래서 파티션 수는 처음부터 넉넉히 잡고(줄이는 건 불가), 늘릴 때는 순서 민감 key 의 전환 구간을 고려해야 합니다.</p>` },

    { id: 'KF-4', title: '커밋 시점: 유실 vs 중복', src: 'kafka-core · OrderEventConsumer.consume',
      scenario: `// (가) 원본 코드
public void consume(ConsumerRecord<String, OrderEvent> record, Acknowledgment ack) {
    processOrder(record.value());   // DB 저장
    ack.acknowledge();              // MANUAL_IMMEDIATE → 즉시 커밋
}

// (나) 누군가 순서를 바꿨다
public void consume(ConsumerRecord<String, OrderEvent> record, Acknowledgment ack) {
    ack.acknowledge();
    processOrder(record.value());
}`,
      parts: [
        one('(나)에서 ack.acknowledge() 직후, processOrder 도중 Pod 가 OOMKilled 됐다. 재시작 후 그 메시지는?', [
          '다시 소비된다 (중복)',
          '다시 소비되지 않는다 (유실) — at-most-once',
          'DefaultErrorHandler 가 DLT 로 보낸다',
        ], 1),
        one('(가)에서 processOrder 는 끝났고 ack 직전에 Pod 가 죽었다. 재시작 후 그 메시지는?', [
          '다시 소비된다 (중복) — at-least-once',
          '다시 소비되지 않는다 (유실)',
          '브로커가 처리 완료를 알고 있어서 건너뛴다',
        ], 0),
        text('(가) 방식에서 중복 처리로 인한 문제(예: 결제 2번)를 막으려면 컨슈머 쪽에서 무엇을 해야 하나요?',
          '<p>컨슈머 처리 로직을 <b>멱등</b>하게 만든다. 예: 이벤트 ID(또는 orderId+status)를 처리 이력 테이블에 unique 로 저장하고 이미 있으면 skip, 또는 upsert/상태 전이 검사로 같은 이벤트를 두 번 적용해도 결과가 같게 한다. 멱등 프로듀서는 이 중복을 막아주지 못한다.</p>'),
      ],
      explain: `<p>커밋된 오프셋 = "여기까지 처리했다"는 표시입니다. 재시작한 컨슈머는 <b>마지막 커밋 오프셋부터</b> 읽습니다.</p>
<ul><li><b>커밋 → 처리</b>: 처리 중 죽으면 이미 커밋돼 있어 건너뜀 → 유실(at-most-once)</li>
<li><b>처리 → 커밋</b>: 커밋 전 죽으면 다시 읽음 → 중복(at-least-once)</li></ul>
<p>그래서 실무 기본은 (가) + 컨슈머 멱등 처리입니다. 참고로 (나)에서 <i>예외</i>가 난 경우라면 DefaultErrorHandler 가 seek 으로 되감아 재시도하지만, 프로세스가 죽는 경우엔 그런 기회가 없습니다.</p>` },

    { id: 'KF-5', title: 'ISR 과 min.insync.replicas', src: 'kafka-core · LEARN §5',
      scenario: `토픽 payments: replication.factor=3, min.insync.replicas=2
unclean.leader.election.enable=false
리더(Broker1)는 살아 있고, 팔로워 Broker2, Broker3 가 동시에 죽었다. → ISR=[Broker1]`,
      parts: [
        many('이 상태에서 맞는 것을 모두 고르세요', [
          'acks=all 프로듀서의 쓰기는 NotEnoughReplicas 계열 오류로 실패한다',
          'acks=1 프로듀서의 쓰기는 성공한다',
          '컨슈머는 이미 저장된 메시지를 계속 읽을 수 있다',
          'acks=all 이어도 리더 하나가 저장했으니 성공한다',
        ], [0, 1, 2]),
        one('이 모듈의 order-events 는 replicas(1), min.insync.replicas=1 이다. 프로듀서가 acks=all 이라면 실제 내구성은?', [
          '리더 1개만 저장하면 ack — 그 브로커 디스크를 잃으면 데이터도 잃는다',
          '복제본 3개와 동일한 수준',
          'acks=all 이 RF 를 자동으로 3 으로 올려준다',
        ], 0),
      ],
      explain: `<p><code>min.insync.replicas</code> 는 <b>acks=all 쓰기</b>에만 적용되는 하한선입니다. ISR 크기가 2 미만이면 acks=all 쓰기는 거부되지만, acks=1/0 쓰기와 읽기는 리더가 살아 있으니 계속 됩니다.</p>
<p>acks=all 의 "all"은 "현재 ISR 전부"라서, RF=1 이면 리더 혼자가 all 입니다. 학습용 단일 브로커 설정이 그렇고, 운영은 RF=3 + min.insync=2 + acks=all 이 정석입니다.</p>` },

    { id: 'KF-6', title: '멱등 프로듀서가 막는 중복', src: 'kafka-core · KafkaProducerConfig · LEARN §3 Idempotence',
      parts: [
        many('enable.idempotence=true 가 중복 저장을 막아주는 경우를 모두 고르세요', [
          '브로커는 저장했는데 ack 응답이 네트워크에서 유실돼 프로듀서가 내부 재시도로 다시 보낸 경우',
          '`send().get(10, SECONDS)` 가 타임아웃 나서 Outbox 릴레이가 같은 이벤트를 다시 send() 한 경우',
          '프로듀서 앱이 재시작된 뒤 미전송으로 보이던 이벤트를 다시 보낸 경우',
          '컨슈머가 ack 전에 죽어서 같은 메시지를 다시 처리한 경우',
        ], [0]),
        one('멱등성 ON, max.in.flight=5. 같은 파티션으로 가는 배치1 이 일시 오류로 실패하고 배치2 는 먼저 도착했다. 최종 저장 순서는?', [
          '배치2 → 배치1 (역전)',
          '배치1 → 배치2 (유지)',
          '배치1 은 버려지고 배치2 만 남는다',
        ], 1),
      ],
      explain: `<p>멱등 프로듀서는 <b>PID + 파티션별 시퀀스 번호</b>로 "같은 프로듀서 세션이 내부 재시도로 다시 보낸 같은 배치"만 걸러냅니다.</p>
<p>앱 코드가 <code>send()</code> 를 다시 호출하면 새 레코드(새 시퀀스)이고, 재시작하면 PID 가 새로 발급되며, 컨슈머 재처리는 프로듀서와 무관합니다 → 이 셋은 컨슈머 멱등 처리로 막아야 합니다.</p>
<p>순서: 브로커는 기대 시퀀스가 아닌 배치2 를 거부하고, 프로듀서가 배치1 부터 다시 보내 순서를 맞춥니다. 멱등성이 꺼진 상태에서 in-flight&gt;1 + retries 면 역전이 가능합니다.</p>` },

    { id: 'KF-7', title: '느린 처리와 리밸런싱', src: 'kafka-core · KafkaConsumerConfig (max.poll.*, heartbeat)',
      scenario: `max.poll.records=500, max.poll.interval.ms=300000 (5분)
session.timeout.ms=45000, heartbeat.interval.ms=15000
processOrder() 안에 외부 결제 API 호출이 들어가 건당 1초가 걸리게 됐다.
→ poll() 1번에 500건 = 약 500초`,
      parts: [
        one('무슨 일이 일어나나?', [
          '45초 뒤 heartbeat 가 끊겨 컨슈머가 죽은 것으로 판단된다',
          '5분이 지나도 poll() 이 없어 그룹에서 빠지고 리밸런싱 → 다른 컨슈머가 마지막 커밋 오프셋부터 다시 읽어 일부 중복 처리',
          '500건을 다 처리할 때까지 아무 문제 없다 (heartbeat 스레드가 살아 있으므로)',
        ], 1),
        many('효과 있는 대응을 모두 고르세요', [
          'max.poll.records 를 줄인다',
          'max.poll.interval.ms 를 처리 시간보다 넉넉히 늘린다',
          'session.timeout.ms 를 10분으로 늘린다',
          '파티션 3개 그대로 concurrency 를 10 으로 늘린다',
        ], [0, 1]),
      ],
      explain: `<p>heartbeat 는 별도 스레드라 처리 중에도 계속 나갑니다 → <code>session.timeout.ms</code> 는 "프로세스가 살아 있나", <code>max.poll.interval.ms</code> 는 "poll 루프가 진행 중인가"를 봅니다. 여기서 걸리는 건 후자입니다.</p>
<p>5분 초과 시 컨슈머는 그룹을 떠나고 파티션이 다른 컨슈머로 넘어갑니다. MANUAL_IMMEDIATE 라 건별 커밋은 돼 있지만, 넘어간 뒤 원래 컨슈머가 처리 중이던 건은 중복될 수 있고 이후 커밋은 실패합니다.</p>
<p>규칙: <code>max.poll.records × 건당 처리시간 &lt; max.poll.interval.ms</code>. 파티션 3개에 concurrency 10 은 7개가 놀 뿐입니다.</p>` },

    { id: 'KF-8', title: '블로킹 재시도와 DLT', src: 'kafka-core · KafkaConsumerConfig.defaultErrorHandler',
      scenario: `OrderEventConsumer (concurrency=3, 파티션당 스레드 1개)
파티션 1 의 offset 42 를 처리하다 예외 발생.

errorHandler.addNotRetryableExceptions(
    IllegalArgumentException.class, IllegalStateException.class);
recoverer: (record, ex) -> new TopicPartition(record.topic() + ".DLT", record.partition())`,
      parts: [
        one('예외가 IllegalArgumentException 이면?', [
          '재시도 없이 바로 order-events.DLT 의 파티션 1 로 발행되고 offset 43 으로 진행한다',
          '1s, 2s, 4s… 백오프로 재시도한 뒤 DLT 로 간다',
          '커밋되지 않았으니 무한 재시도한다',
        ], 0),
        one('예외가 일시적 RuntimeException(DB 타임아웃)이라 백오프 재시도 중이다. 그동안 파티션 0, 2 는?', [
          '그 파티션들도 함께 멈춘다',
          '각자 다른 스레드가 맡고 있어 계속 소비된다. 멈추는 건 파티션 1 의 offset 43 이후다',
          '리밸런싱이 일어나 파티션 1 이 다른 스레드로 넘어간다',
        ], 1),
        text('order-events.DLT 를 파티션 1개로 만들었다면, 파티션 2 에서 실패한 레코드가 DLT 로 갈 때 어떻게 될까요? 왜 KafkaTopicConfig 는 DLT 도 3파티션으로 만들었을까요?',
          '<p>recoverer 가 원본과 <b>같은 파티션 번호</b>(2)를 지정하므로, 파티션이 1개뿐인 DLT 에는 파티션 2 가 없어 발행이 실패한다(메타데이터에서 파티션을 찾지 못해 max.block.ms 후 타임아웃). DLT 발행 실패 → 레코드가 복구되지 않아 다시 재시도/정체된다. 그래서 DLT 파티션 수는 원본 이상이어야 한다.</p>'),
      ],
      explain: `<p><code>DefaultErrorHandler</code> 는 실패 레코드로 seek 해서 <b>같은 스레드에서</b> 백오프 후 재시도하는 블로킹 방식입니다. 재시도 불가 예외는 백오프 없이 바로 recoverer(DLT 발행)로 가고, 복구에 성공하면 그 오프셋을 넘어 진행합니다.</p>
<p>concurrency=3 이면 파티션마다 컨슈머가 따로라서, 막히는 건 실패한 파티션의 뒤쪽 메시지뿐입니다. 재시도 총 대기(최대 31s)가 <code>max.poll.interval.ms</code> 보다 짧아야 리밸런싱이 안 납니다.</p>` },

    { id: 'KF-9', title: '@RetryableTopic 의 함정', src: 'kafka-core · RetryableOrderConsumer',
      scenario: `@RetryableTopic(attempts = "4",
    backoff = @Backoff(value = 2_000L, multiplier = 2.0, maxDelay = 10_000L),
    dltTopicSuffix = ".DLT",
    topicSuffixingStrategy = SUFFIX_WITH_INDEX_VALUE)
@KafkaListener(topics = "order-events-retryable", groupId = "order-retryable-group")
public void consume(ConsumerRecord<String, OrderEvent> record) { ... }  // FAILED 면 항상 예외

발행: key=order-001 CREATED(status=FAILED 로 실패), 바로 이어서 key=order-001 PAID(정상)`,
      parts: [
        one('CREATED 이벤트에 대해 consume() 은 총 몇 번 호출되고, 그 다음은?', [
          '3번 호출 후 @DltHandler',
          '4번 호출(원본 + retry-0, -1, -2) 후 @DltHandler 1번',
          '5번 호출 후 @DltHandler',
          '4번 호출 후 원본 토픽으로 되돌아간다',
        ], 1),
        one('같은 key 의 PAID 는 언제 처리되나?', [
          'CREATED 가 DLT 로 갈 때까지(약 14초) 기다렸다 처리된다',
          '같은 key 라서 CREATED 와 함께 retry 토픽으로 이동한다',
          'CREATED 가 retry 토픽으로 넘어간 즉시 처리된다 → CREATED 보다 PAID 가 먼저 처리된다',
        ], 2),
      ],
      explain: `<p><code>attempts = "4"</code> 는 최초 1회 + 재시도 3회입니다. 실패 레코드는 <code>-retry-0</code>(2s) → <code>-retry-1</code>(4s) → <code>-retry-2</code>(8s) → <code>.DLT</code> 로 <b>다른 토픽에 재발행</b>됩니다.</p>
<p>그래서 원본 파티션은 막히지 않고 바로 다음 레코드(PAID)를 처리합니다 — 논블로킹의 장점이자 <b>같은 key 순서 보장이 깨지는</b> 대가입니다. 순서가 중요한 상태 전이 이벤트라면 블로킹 재시도(DefaultErrorHandler)를 쓰거나, 컨슈머에서 상태 전이를 검증해야 합니다.</p>` },

    { id: 'KF-10', title: '새 컨슈머 그룹과 auto.offset.reset', src: 'kafka-core · KafkaConsumerConfig (auto.offset.reset=earliest)',
      scenario: `order-events 에는 지난 7일치 메시지 100만 건이 쌓여 있다 (retention 7일).
새 서비스를 group=settlement-group 으로 처음 배포했다.`,
      parts: [
        one('이 모듈 설정(earliest)대로라면 settlement-group 은 어디서부터 읽나?', [
          '각 파티션에 남아 있는 가장 오래된 메시지부터 (100만 건 전부)',
          '배포 이후 들어오는 메시지부터',
          'order-service-group 이 커밋한 오프셋부터',
        ], 0),
        one('settlement-group 이 한 번 커밋한 뒤 재배포했다. 이번엔 어디서부터?', [
          '다시 earliest 부터 전부',
          'latest 부터',
          '커밋된 오프셋부터 (auto.offset.reset 은 커밋 오프셋이 없을 때만 적용)',
        ], 2),
      ],
      explain: `<p><code>auto.offset.reset</code> 은 <b>그 그룹의 커밋 오프셋이 없을 때</b>(처음이거나 오프셋이 만료/범위 밖일 때)만 쓰입니다. 기본값 latest 면 과거 메시지를 건너뛰고, earliest 면 보존 기간 안의 전부를 읽습니다.</p>
<p>오프셋은 그룹별로 저장되므로 다른 그룹의 진행 상황과는 무관합니다. 새 그룹에 earliest 를 쓰면 대량 재처리(정산 중복 등)가 시작될 수 있으니 의도를 확인해야 합니다.</p>` },
  ]
});
