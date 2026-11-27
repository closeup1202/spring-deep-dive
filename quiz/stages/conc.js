STAGES.push({
  id: 'conc', title: '동시성 기본기', short: 'volatile·CAS',
  desc: 'count++ 경쟁, volatile 가시성과 happens-before, CAS·LongAdder, synchronized·ReentrantLock, 그리고 Spring 프록시와 락이 엇갈리는 함정까지 결과를 예측해 봅니다.',
  setup: 'Java 17 기준, 멀티코어 서버. 별도 언급이 없으면 필드는 여러 스레드가 공유합니다.',
  questions: [
    { id: 'CC-1', title: 'count++ 는 몇이 될까', src: 'concurrency-primitives · VolatileExampleTest.volatileNotAtomicTest',
      scenario: `class Counter {
    private int count = 0;          // (A) 일반 필드
    // private volatile int count;  // (B) volatile 로 바꾼 버전
    void increment() { count++; }
}

// 스레드 2개가 각각 increment() 를 10_000 번 호출
// 둘 다 join() 한 뒤 count 를 출력`,
      parts: [
        one('(A) 일반 필드일 때 출력은?', ['항상 20000', '20000 이하가 나올 수 있다', '20000 초과가 나올 수 있다', '컴파일 에러'], 1),
        one('(B) `volatile int` 로 바꾸면?', ['여전히 20000 이하가 나올 수 있다', '항상 20000 이 된다', '항상 10000 이 된다'], 0),
      ],
      explain: `<p><code>count++</code> 는 <b>읽기 → +1 → 쓰기</b> 세 단계라서 두 스레드가 같은 값을 읽고 둘 다 같은 값을 쓰면 한 번이 사라집니다(Lost Update). 그래서 20000 보다 <b>작아질</b> 수는 있어도 커질 수는 없습니다.</p>
<p><code>volatile</code> 은 각 읽기·쓰기가 다른 스레드에 <b>보이게</b> 해 줄 뿐이고, 세 단계를 하나로 묶어 주지는 않습니다. 가시성은 있어도 원자성은 없습니다. 해결하려면 <code>AtomicInteger.incrementAndGet()</code>, <code>synchronized</code>, <code>LongAdder</code> 중 하나를 씁니다.</p>` },

    { id: 'CC-2', title: '루프는 멈출까', src: 'concurrency-primitives · VolatileExample.WithoutVolatile',
      scenario: `class Worker {
    private boolean running = true;   // volatile 아님

    void start() {
        new Thread(() -> {
            long n = 0;
            while (running) { n++; }   // 본문에 동기화 없음
            System.out.println("stopped " + n);
        }).start();
    }
    void stop() { running = false; }   // 메인 스레드가 호출
}`,
      parts: [
        one('메인 스레드가 1초 뒤 `stop()` 을 호출하면?', ['반드시 곧 멈춘다', '`stop()` 호출 즉시 예외가 난다', '멈춘다는 보장이 없다 (영원히 돌 수도 있다)'], 2),
        many('루프가 멈추도록 <b>보장</b>하는 수정을 모두 고르세요', ['`running` 을 `volatile` 로 선언', '`AtomicBoolean` 으로 바꾸고 `get()`/`set()` 사용', '읽기와 쓰기 양쪽을 같은 락의 `synchronized` 메서드로 감싸기', '쓰는 쪽 `stop()` 만 `synchronized` 로 만들기', '루프 본문에 `Thread.sleep(1)` 넣기'], [0, 1, 2]),
      ],
      explain: `<p>JMM 상 일반 필드는 다른 스레드의 쓰기가 <b>언제 보일지 보장되지 않습니다</b>. 실제로 JIT 은 루프 안에서 <code>running</code> 이 바뀌지 않는다고 보고 <code>if (running) while(true)</code> 처럼 읽기를 루프 밖으로 끌어낼 수 있습니다. (그래서 <code>withoutVolatileTest</code> 에 <code>@Timeout</code> 이 붙어 있습니다. 운 좋게 멈추는 경우가 많지만 그건 보장이 아닙니다.)</p>
<p>happens-before 를 만드는 건 volatile 쓰기→읽기, 같은 모니터의 unlock→lock 입니다. 쓰는 쪽만 <code>synchronized</code> 면 읽는 쪽과 엣지가 생기지 않고, <code>Thread.sleep</code> 은 JLS 가 명시적으로 동기화 의미가 없다고 말합니다.</p>` },

    { id: 'CC-3', title: 'volatile 한 개로 data 까지?', src: 'concurrency-primitives · VolatileExample.HappensBeforeExample',
      scenario: `int data = 0;                 // 일반 필드
volatile boolean ready = false;

// Writer 스레드
data = 42;      // (1)
ready = true;   // (2) volatile 쓰기

// Reader 스레드
if (ready) {                      // (3) volatile 읽기
    System.out.println(data);     // (4)
}`,
      parts: [
        one('Reader 가 출력할 수 있는 결과는?', ['아무것도 안 찍거나, 찍으면 항상 42', '0 또는 42 중 아무거나', '항상 42 (반드시 출력됨)'], 0),
        one('Writer 의 순서를 `ready = true;` 다음 `data = 42;` 로 바꾸면?', ['여전히 찍으면 항상 42', '찍힌 값이 0 일 수 있다', '컴파일러가 순서를 자동으로 바로잡는다'], 1),
      ],
      explain: `<p>volatile 쓰기 (2) 는 같은 변수의 volatile 읽기 (3) 와 happens-before 관계를 만들고, <b>(2) 이전의 모든 쓰기</b>(= <code>data = 42</code>) 도 함께 보이게 됩니다. 그래서 <code>ready</code> 가 true 로 보였다면 <code>data</code> 는 반드시 42 입니다. Reader 가 먼저 실행되면 아무것도 안 찍힐 뿐입니다.</p>
<p>순서를 뒤집으면 <code>data = 42</code> 는 volatile 쓰기 <b>이후</b>라 엣지에 실리지 않습니다. Reader 가 <code>ready == true</code> 를 보고도 <code>data</code> 는 0 을 볼 수 있습니다. "발행(publish)은 마지막에 volatile 로" 가 규칙입니다.</p>` },

    { id: 'CC-4', title: 'volatile 빠진 DCL', src: 'concurrency-primitives · VolatileExample.VolatileSingleton',
      scenario: `class Singleton {
    private static Singleton instance;   // volatile 없음
    private Config config;                 // final 아님, 생성자에서 초기화
    private Singleton() { config = loadConfig(); }

    static Singleton getInstance() {
        if (instance == null) {                    // 1차 체크 (락 없이)
            synchronized (Singleton.class) {
                if (instance == null) {
                    instance = new Singleton();    // ★
                }
            }
        }
        return instance;
    }
}`,
      parts: [
        one('volatile 이 없을 때 실제로 생길 수 있는 문제는?', ['인스턴스가 2개 만들어진다', '1차 체크를 통과한 다른 스레드가 <b>생성자가 덜 끝난 객체</b>를 받을 수 있다', '`synchronized` 블록에서 데드락이 난다', '아무 문제 없다, `synchronized` 가 다 막아 준다'], 1),
        text('★ 줄에서 무슨 일이 벌어지길래 그런지, 그리고 volatile 이 어떻게 막는지 한두 문장으로 설명하세요.', '<code>new Singleton()</code> 은 ① 메모리 할당 ② 생성자 실행 ③ 참조를 <code>instance</code> 에 대입으로 나뉘는데, 재배치로 ③ 이 ② 보다 먼저 보일 수 있습니다. 1차 체크는 락 밖에서 읽으므로 다른 스레드가 null 아닌 참조를 보고 초기화 안 된 필드를 쓰게 됩니다. <code>volatile</code> 쓰기는 그 이전 쓰기(생성자)가 먼저 보이도록 보장해 재배치를 막습니다.'),
      ],
      explain: `<p>인스턴스 중복은 2차 체크가 락 안에 있으므로 생기지 않습니다. 문제는 <b>락 밖의 1차 체크</b>입니다. 그 읽기는 <code>synchronized</code> 와 happens-before 관계가 없어서, 참조 대입이 생성자 완료보다 먼저 관찰될 수 있습니다.</p>
<p><code>instance</code> 를 <code>volatile</code> 로 선언하면 "생성자 쓰기 → volatile 쓰기 → volatile 읽기" 로 엣지가 이어져 완전히 초기화된 객체만 보입니다. 더 단순한 대안은 holder 클래스 지연 초기화(<code>static class Holder { static final Singleton I = new Singleton(); }</code>) 나 enum 싱글톤입니다.</p>` },

    { id: 'CC-5', title: 'Atomic 인데 10 을 넘는다?', src: 'concurrency-primitives · LEARN.md 실수 4',
      scenario: `AtomicInteger seats = new AtomicInteger(0);   // 최대 10석

void reserve() {
    if (seats.get() < 10) {           // check
        seats.incrementAndGet();       // act
    }
}

// 100개 스레드가 동시에 reserve() 1번씩 호출`,
      parts: [
        one('최종 `seats` 값은?', ['항상 정확히 10', '10 을 초과할 수 있다', '10 미만이 될 수 있다'], 1),
        many('"최대 10" 을 <b>보장</b>하는 수정을 모두 고르세요', ['`seats` 를 `volatile AtomicInteger` 로 선언', '`do { cur = seats.get(); if (cur >= 10) return; } while (!seats.compareAndSet(cur, cur + 1));`', '`seats.updateAndGet(v -> v < 10 ? v + 1 : v);`', '`reserve()` 를 `synchronized` 로 (다른 곳에서 seats 를 안 바꾼다는 전제)'], [1, 2, 3]),
      ],
      explain: `<p><code>get()</code> 과 <code>incrementAndGet()</code> 은 <b>각각은</b> 원자적이지만 둘 사이에는 틈이 있습니다. 9 를 본 스레드 여럿이 모두 증가시키면 10 을 넘습니다. 전형적인 check-then-act 경쟁입니다.</p>
<p>조건과 갱신을 <b>한 번의 CAS</b> 로 묶어야 합니다. 직접 CAS 루프를 돌거나 <code>updateAndGet</code> (내부가 CAS 루프, 람다는 재시도될 수 있으니 부수효과 없이)을 쓰거나, 아예 락으로 감쌉니다. 참조에 <code>volatile</code> 을 붙이는 건 의미가 없습니다.</p>` },

    { id: 'CC-6', title: '변수 두 개의 일관성', src: 'concurrency-primitives · ComparisonExampleTest.atomicMultiVariableInconsistencyTest',
      scenario: `AtomicInteger x = new AtomicInteger();
AtomicInteger y = new AtomicInteger();
// 불변식: 항상 x == y 이길 원함

void update() {            // Writer 여러 개
    x.incrementAndGet();
    y.incrementAndGet();
}
boolean check() {          // Reader
    return x.get() == y.get();
}`,
      parts: [
        one('Reader 의 `check()` 가 false 를 볼 수 있을까?', ['있다. 두 갱신 사이를 읽을 수 있다', '없다. 둘 다 Atomic 이므로 항상 true'], 0),
        many('불변식 x == y 를 Reader 까지 보장하는 방법을 모두 고르세요', ['`record Point(int x, int y)` + `AtomicReference<Point>` 에 `updateAndGet(p -> new Point(p.x()+1, p.y()+1))`', '`update()` 와 `check()` 를 같은 락의 `synchronized` 로 감싸기 (일반 int 필드 사용)', '`x`, `y` 를 `LongAdder` 로 바꾸기', '`update()` 만 `synchronized` 로 감싸기'], [0, 1]),
      ],
      explain: `<p>Atomic 클래스는 <b>변수 하나</b>의 원자성만 보장합니다. Writer 가 <code>x</code> 만 올린 순간 Reader 가 읽으면 <code>x = y + 1</code> 입니다.</p>
<p>여러 값을 함께 바꾸려면 ① 불변 객체로 묶어 참조 하나를 CAS 로 교체하거나 ② 읽기·쓰기 모두 같은 락 안에서 처리합니다. 쓰기만 락을 걸면 Reader 는 락 없이 중간 상태를 그대로 봅니다.</p>` },

    { id: 'CC-7', title: 'LongAdder 를 아무 데나?', src: 'concurrency-primitives · AtomicExampleTest.longAdderPerformanceTest',
      parts: [
        many('`LongAdder` 에 대해 옳은 설명을 모두 고르세요', [
          '경합이 높으면 내부 셀(Cell)에 분산해 더하므로 보통 `AtomicLong` 보다 빠르다',
          '다른 스레드가 더하는 도중 `sum()` 을 호출해도 그 순간의 정확한 스냅샷을 준다',
          '`compareAndSet` 이 없어서 "값이 10 미만일 때만 증가" 같은 로직에는 맞지 않는다',
          '`AtomicLong` 보다 메모리를 더 쓸 수 있다',
          '`increment()` 가 증가된 값을 바로 반환해 ID 발급기로 쓰기 좋다',
        ], [0, 2, 3]),
        one('요청 수 메트릭(초당 수만 번 증가, 가끔 조회)에 가장 어울리는 것은?', ['`volatile long` + `++`', '`AtomicLong` + `compareAndSet` 직접 루프', '`LongAdder`', '`synchronized` 메서드'], 2),
      ],
      explain: `<p><code>LongAdder</code> 는 경합이 생기면 base 값 하나에 CAS 를 몰지 않고 스레드별로 다른 셀에 더한 뒤, <code>sum()</code> 에서 base + 모든 셀을 합칩니다. 쓰기 경합이 줄어드는 대신 메모리를 더 쓰고, <code>sum()</code> 은 동시 갱신 중에는 <b>원자적 스냅샷이 아닙니다</b>(Javadoc 명시).</p>
<p><code>increment()</code> 는 <code>void</code> 이고 CAS 도 없으니 ID 발급·조건부 증가에는 <code>AtomicLong</code> 이 맞습니다. "많이 쓰고 가끔 합계만 보는" 카운터·메트릭이 LongAdder 의 자리입니다.</p>` },

    { id: 'CC-8', title: 'synchronized 붙였는데 왜?', src: 'concurrency-primitives · ComparisonExample.SynchronizedCounter',
      scenario: `class Hit {
    static int total = 0;                  // static 공유 필드
    synchronized void inc() { total++; }   // 인스턴스 메서드에 synchronized
}

// 스레드 A: Hit a = new Hit(); a.inc() 10_000 번
// 스레드 B: Hit b = new Hit(); b.inc() 10_000 번
// join 후 Hit.total 출력`,
      parts: [
        one('출력은?', ['항상 20000', '20000 이하가 나올 수 있다', '두 번째 스레드가 첫 번째가 끝날 때까지 블로킹되어 항상 20000'], 1),
        one('가장 적절한 수정은?', ['`total` 을 `volatile` 로', '`inc()` 안에서 `synchronized (this)` 블록으로 바꾸기', '`inc()` 를 `static synchronized` 로 (또는 `synchronized (Hit.class)`)'], 2),
      ],
      explain: `<p>인스턴스 메서드의 <code>synchronized</code> 는 <b><code>this</code> 모니터</b>를 잡습니다. <code>a</code> 와 <code>b</code> 는 다른 객체라 서로 막지 않고, 공유되는 건 <code>static total</code> 뿐이라 경쟁이 그대로 남습니다.</p>
<p>보호할 데이터와 같은 범위의 락을 써야 합니다. static 필드면 클래스 모니터(<code>static synchronized</code> / <code>Hit.class</code>), 또는 <code>static final AtomicInteger</code> 를 씁니다. <code>synchronized(this)</code> 는 메서드 수식어와 같은 락이라 효과가 똑같습니다.</p>` },

    { id: 'CC-9', title: 'unlock 을 빼먹으면', src: 'concurrency · LEARN.md synchronized vs ReentrantLock',
      scenario: `private final ReentrantLock lock = new ReentrantLock();

void transfer() {
    lock.lock();
    validate();      // 가끔 RuntimeException 발생
    doTransfer();
    lock.unlock();   // try-finally 없음
}

// 요청마다 new Thread(this::transfer).start() 로 실행
// 어느 순간 한 번 validate() 에서 예외가 터짐`,
      parts: [
        one('그 이후 들어오는 `transfer()` 호출은?', ['예외난 스레드가 죽으면서 락이 자동으로 풀려 정상 진행', '`IllegalMonitorStateException` 이 바로 던져진다', '모두 `lock.lock()` 에서 영원히 대기한다'], 2),
        many('`synchronized` 와 비교한 `ReentrantLock` 의 특징을 모두 고르세요', ['`tryLock(timeout)` 으로 기다리다 포기할 수 있다', '`lockInterruptibly()` 로 대기 중 인터럽트에 반응할 수 있다', '`new ReentrantLock(true)` 로 공정 모드를 쓸 수 있다', '블록을 벗어나면 자동으로 해제된다', '여러 개의 `Condition` 을 만들 수 있다'], [0, 1, 2, 4]),
      ],
      explain: `<p><code>ReentrantLock</code> 은 소유 스레드가 직접 <code>unlock()</code> 해야만 풀립니다. 예외로 <code>unlock()</code> 을 건너뛰면 그 스레드가 종료돼도 락은 잡힌 채로 남고, 이후 모든 스레드가 <code>lock()</code> 에서 멈춥니다. 그래서 <b><code>lock()</code> 직후 <code>try { ... } finally { lock.unlock(); }</code></b> 가 공식입니다.</p>
<p>반대로 <code>synchronized</code> 는 예외로 블록을 빠져나가도 모니터가 자동 해제됩니다. 대신 타임아웃·인터럽트·공정성·다중 Condition 같은 고급 제어는 <code>ReentrantLock</code> 만 제공합니다.</p>` },

    { id: 'CC-10', title: 'synchronized + @Transactional', src: 'lock · StockService / StockConcurrencyTest',
      scenario: `@Service
public class StockService {
    @Transactional
    public synchronized void decrease(Long id, Long qty) {
        Stock stock = stockRepository.findById(id).orElseThrow();
        stock.decrease(qty);          // dirty checking 으로 UPDATE
    }
}

// 재고 100, 스레드 100개가 decrease(1L, 1L) 동시 호출
// 서버는 1대, 빈은 싱글톤`,
      parts: [
        one('끝난 뒤 재고는?', ['항상 0', '음수가 될 수 있다', '데드락으로 테스트가 멈춘다', '0 보다 클 수 있다 (차감 일부 유실)'], 3),
        one('가장 큰 원인은?', ['`synchronized` 가 프록시 객체에는 적용되지 않아 아예 무시된다', '트랜잭션 <b>커밋</b>은 프록시가 메서드 리턴 후에 하므로, 락이 풀린 뒤 커밋 전에 다른 스레드가 옛 값을 읽는다', 'JPA 1차 캐시가 스레드 간에 공유된다'], 1),
      ],
      explain: `<p>호출 흐름은 <b>프록시: 트랜잭션 시작 → 실제 메서드(synchronized 진입·탈출) → 프록시: 커밋</b>입니다. 스레드 A 가 메서드를 빠져나와 락을 놓은 직후, 아직 커밋 전인 그 틈에 B 가 들어와 커밋 안 된 옛 재고를 읽고 같은 값으로 UPDATE 하면 차감 하나가 사라집니다.</p>
<p>그래서 <code>lock</code> 모듈은 앱 레벨 락 대신 DB 락을 씁니다. 비관적 락(<code>PessimisticLockStockService</code>, SELECT ... FOR UPDATE), 낙관적 락(<code>@Version</code> + 재시도 Facade), 다중 서버면 Redisson 분산 락입니다. 굳이 <code>synchronized</code> 를 쓰려면 트랜잭션 바깥(락 안에서 트랜잭션 메서드를 호출)에 걸어야 하지만, 서버가 2대만 돼도 소용없습니다.</p>` },
  ]
});
