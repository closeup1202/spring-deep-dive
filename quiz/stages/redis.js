STAGES.push({
  id: 'redis', title: 'Redis 분산 락 & 랭킹', short: '분산 락·ZSET',
  desc: 'SET NX PX 부터 Redisson watchdog, 락과 트랜잭션 순서, Lua 원자성, ZSET 랭킹까지 — "이 락, 진짜 안전한가?"를 예측해 봅니다.',
  setup: `redis-deep-dive 모듈 기준
- DistributedLockAop: rLock.tryLock(waitTime=5s, leaseTime=3s) → proceed() → finally unlock()
- HotDealService.purchaseItem(): @DistributedLock(key = "hot-deal-item-1"), 내부 sleep 1s
- RankingService: ZADD / ZREVRANGE / ZREVRANK (key = game:leaderboard)
- RedisStockCacheRepository.decrease(): Lua [GET → 검증 → DECRBY]`,
  questions: [
    { id: 'RD-1', title: '락 획득 명령 고르기', src: 'redis-deep-dive · LEARN.md §2',
      scenario: `// 직접 구현한 락 (버전 A)
SETNX LOCK:item 1        // 성공하면
EXPIRE LOCK:item 3       // TTL 3초

// 버전 B
SET LOCK:item 1 NX PX 3000`,
      parts: [
        one('버전 A 에서 SETNX 성공 직후, EXPIRE 를 보내기 전에 앱 서버가 죽었다. 어떻게 되나?',
          ['3초 뒤 자동으로 풀린다', '락 키가 TTL 없이 영원히 남아 아무도 못 잡는다 (누군가 지울 때까지)', 'Redis 가 연결 끊김을 감지해 키를 지운다', 'SETNX 는 기본 TTL 이 있어 문제없다'], 1),
        one('`setIfAbsent(key, value, 3, TimeUnit.SECONDS)` 는 실제로 어떤 명령으로 나가나?',
          ['`SETNX` + `EXPIRE` 두 번', '`SET key value NX EX 3` (또는 PX) 한 번', '`MULTI` / `EXEC` 트랜잭션', 'Lua 스크립트'], 1),
      ],
      explain: `<p>SETNX 와 EXPIRE 는 <b>별개의 두 명령</b>이라 그 사이에 프로세스가 죽으면 TTL 없는 락이 남아 영구 데드락이 됩니다. Redis 는 클라이언트 연결이 끊겨도 키를 지우지 않습니다.</p>
<p><code>SET key value NX PX ms</code> 는 "없으면 저장 + 만료 설정"을 <b>한 명령으로 원자적으로</b> 처리합니다. Spring Data Redis 의 <code>setIfAbsent(k, v, timeout, unit)</code> 도 이 형태(SET ... NX EX/PX)로 나갑니다.</p>` },

    { id: 'RD-2', title: '남의 락을 지우는 unlock', src: 'redis-deep-dive · LEARN.md §6 Mutex Lock',
      scenario: `// LEARN.md 의 캐시 스탬피드 Mutex 예시
setIfAbsent(lockKey, "1", 3, SECONDS);   // 값은 그냥 "1"
try { DB 조회 + 캐시 저장 }              // ← GC/DB 지연으로 5초 걸림
finally { redisTemplate.delete(lockKey); }

t=0s  A 락 획득 (TTL 3s)
t=3s  TTL 만료 → B 락 획득
t=5s  A 작업 끝 → finally delete(lockKey)
t=5s+ C setIfAbsent 시도`,
      parts: [
        one('t=5s 이후 C 는?',
          ['B 가 락을 가지고 있으니 실패한다', 'A 가 B 의 락을 지웠으므로 C 도 획득 → B 와 C 가 동시에 임계구역', 'A 의 delete 는 TTL 이 지나 무시된다', 'Redis 가 A 의 delete 를 거부한다'], 1),
        many('이 문제를 막기 위한 올바른 조치를 모두 고르세요.',
          ['락 값에 소유자 식별자(UUID 등)를 넣는다', '`GET` 으로 값 비교 후 같으면 `DEL` 을 앱 코드에서 두 번에 나눠 보낸다', '"값이 내 것이면 DEL" 을 Lua 스크립트로 한 번에 실행한다', 'TTL 을 아주 길게(예: 1시간) 잡아 만료 자체를 없앤다'], [0, 2]),
        text('`GET` 비교 후 `DEL` 을 앱에서 따로 보내면 왜 여전히 위험한가?',
          '<p>GET 으로 "내 값"을 확인한 직후 TTL 이 만료되고 다른 클라이언트가 락을 잡을 수 있다. 그 뒤 도착한 DEL 은 <b>남의 락</b>을 지운다. 확인과 삭제가 원자적이지 않기 때문 → Lua(<code>if redis.call("GET",KEYS[1])==ARGV[1] then return redis.call("DEL",KEYS[1]) end</code>)로 묶어야 한다.</p>'),
      ],
      explain: `<p>값이 전부 <code>"1"</code>이면 "이 락이 내 것인지" 알 방법이 없어, TTL 이 먼저 끝난 A 가 <b>B 의 락을 삭제</b>합니다. 그러면 C 까지 들어와 상호 배제가 깨집니다.</p>
<p>해결의 정석은 <b>소유자 토큰 + compare-and-delete 를 Lua 로 원자 실행</b>입니다. TTL 을 길게 잡는 건 서버 다운 시 오래 막히는 다른 문제를 만들 뿐 근본 해결이 아닙니다. Redisson 은 내부적으로 이 소유자 확인을 이미 해 줍니다(다음 문제).</p>` },

    { id: 'RD-3', title: 'leaseTime 3초, 로직은 5초', src: 'redis-deep-dive · DistributedLockAop',
      scenario: `@DistributedLock(key = "hot-deal-item-1")   // waitTime=5, leaseTime=3
public void purchaseItem(String userId) {
    Thread.sleep(5000);   // 1초 → 5초로 바꿨다
}

// finally 블록 (DistributedLockAop)
try { rLock.unlock(); log.info("락 해제 성공"); }
catch (IllegalMonitorStateException e) { log.info("락이 이미 해제되었거나..."); }

스레드 A, B 가 거의 동시에 호출`,
      parts: [
        one('B 는 언제 임계구역에 들어가나?',
          ['A 가 끝난 5초 뒤', 'leaseTime 이 끝나는 약 3초 뒤 — A 가 아직 실행 중인데 들어온다', 'waitTime 5초 초과로 영영 못 들어간다', '바로 들어간다 (Redisson 은 재진입 락이라)'], 1),
        one('t≈5s, A 의 finally 에서 `rLock.unlock()` 은?',
          ['B 의 락을 지워 버린다', '`IllegalMonitorStateException` 이 나고, AOP 가 잡아서 로그만 남긴다', '정상 해제되고 "락 해제 성공" 로그', 'A 스레드가 B 의 해제를 기다리며 블록된다'], 1),
      ],
      explain: `<p><code>leaseTime</code> 을 <b>명시하면 watchdog 이 꺼지고</b>, 그 시간이 지나면 작업 중이어도 락이 자동 해제됩니다. 그래서 3초 시점에 B 가 들어와 A 와 <b>동시 실행</b>됩니다 — 분산 락이 조용히 무력화되는 대표 상황.</p>
<p>다행히 Redisson 락은 Hash 에 <code>클라이언트ID:스레드ID</code>를 저장해 소유자를 확인하므로 A 의 unlock 은 B 의 락을 지우지 못하고 <code>IllegalMonitorStateException</code>("not locked by current thread")을 던집니다. 이 모듈의 AOP 는 그걸 catch 해 info 로그로 넘기는데, 실무에선 <b>"락이 작업 도중 만료됐다"는 경고 신호</b>이므로 warn/알람으로 다루는 게 좋습니다.</p>` },

    { id: 'RD-4', title: 'Redisson watchdog', src: 'redis-deep-dive · LEARN.md §2 비교표',
      scenario: `rLock.tryLock(5, TimeUnit.SECONDS);          // leaseTime 생략
// 또는 rLock.tryLock(5, -1, TimeUnit.SECONDS);
// 또는 rLock.lock();`,
      parts: [
        many('Redisson watchdog 에 대해 옳은 것을 모두 고르세요. (기본 설정 기준)',
          ['leaseTime 을 양수로 지정하면 watchdog 은 동작하지 않는다',
           '기본 lockWatchdogTimeout 은 30초이고, 그 1/3(약 10초)마다 만료를 다시 30초로 연장한다',
           '락을 잡은 서버 프로세스가 죽어도 watchdog 이 Redis 쪽에서 계속 연장하므로 락이 영원히 남는다',
           'watchdog 은 클라이언트(Redisson) 쪽 타이머로 동작한다'], [0, 1, 3]),
        one('락 보유 서버가 kill -9 로 죽었다. 다른 서버는 최대 대략 얼마 뒤 락을 잡을 수 있나?',
          ['즉시', '약 30초 이내 (마지막 연장 후 만료)', '3초', '영원히 못 잡음 — 수동 삭제 필요'], 1),
      ],
      explain: `<p>watchdog 은 <b>leaseTime 을 지정하지 않았을 때(-1)</b>만 켜집니다. Redisson 클라이언트 내부 타이머가 <code>lockWatchdogTimeout</code>(기본 30s)의 1/3 주기로 TTL 을 30s 로 다시 늘립니다.</p>
<p>연장 주체가 <b>클라이언트</b>이므로 프로세스가 죽으면 연장도 멈추고 최대 30초 뒤 만료됩니다 — "작업이 길어도 안 풀리고, 죽으면 결국 풀린다"가 watchdog 의 핵심 가치입니다. 반대로 leaseTime 을 고정하면 RD-3 같은 조기 만료 위험을 직접 책임져야 합니다.</p>` },

    { id: 'RD-5', title: '락 획득 실패, 호출자는 뭘 볼까', src: 'redis-deep-dive · DistributedLockAop / HotDealService',
      scenario: `// DistributedLockAop
boolean available = rLock.tryLock(5, 3, SECONDS);
if (!available) {
    log.warn("락 획득 실패: {}", key);
    return false;
}

// HotDealService
@DistributedLock(key = "hot-deal-item-1")
public void purchaseItem(String userId) { ... }   // 반환 타입 void

// 컨트롤러
hotDealService.purchaseItem("u1");
return "구매 완료";`,
      parts: [
        one('경합이 심해 5초 안에 락을 못 잡았다. 컨트롤러는?',
          ['`ClassCastException` 이 터진다', '`false` 를 받아 실패 처리한다', '아무 예외 없이 정상 리턴 → 구매 안 됐는데 "구매 완료" 응답', '락이 풀릴 때까지 무한 대기한다'], 2),
        one('그 5초 동안 Redisson 은 대기 중인 스레드를 어떻게 깨우나?',
          ['100ms 마다 `SET NX` 를 반복하는 스핀 락', '락 채널을 구독(Pub/Sub)해 두고, unlock 시 발행되는 메시지를 받으면 재시도', 'Redis 가 대기 큐를 관리해 순서대로 락을 넘겨준다', 'JVM 의 `Object.wait()` / `notify()`'], 1),
      ],
      explain: `<p>void 메서드에 대한 프록시는 advice 의 반환값을 버립니다. 그래서 <code>return false</code> 는 호출자에게 전달되지 않고 <b>조용한 실패</b>가 됩니다. 실무에선 락 실패 시 <b>예외를 던지는 것</b>이 안전합니다(주석에도 "또는 예외 던지기").</p>
<p>대기 방식은 LEARN.md 비교표대로 <b>Pub/Sub</b>: 대기자는 락 전용 채널을 구독하고, unlock 이 PUBLISH 하면 깨어나 다시 시도합니다. 단, 기본 <code>RLock</code> 은 <b>공정(FIFO) 락이 아니어서</b> 순서는 보장되지 않습니다(필요하면 <code>getFairLock</code>).</p>` },

    { id: 'RD-6', title: '락 해제 vs 트랜잭션 커밋 순서', src: 'redis-deep-dive · DistributedLockAop + @Transactional',
      scenario: `@DistributedLock(key = "stock-1")
@Transactional
public void decrease() {
    Stock s = repo.findById(1L);   // 재고 10
    s.decrease(1);                 // dirty checking → 커밋 시 UPDATE
}

// 프록시 순서가 [Tx 시작 → 락 획득 → 로직 → 락 해제 → 커밋] 이 됐다
// (DistributedLockAop 에 @Order 없음)
A, B 가 동시에 호출`,
      parts: [
        one('최종 재고는? (DB 격리수준 READ COMMITTED 가정)',
          ['8 — 락이 있으니 항상 정상', '9 가 될 수 있다 — A 가 락을 푼 뒤 커밋 전에 B 가 옛 값 10 을 읽음', '예외로 둘 다 롤백되어 10', 'B 는 락을 못 잡아 실패하므로 9'], 1),
        many('이 문제를 해결하는 방법을 모두 고르세요.',
          ['락 Aspect 가 트랜잭션보다 먼저(바깥에서) 실행되도록 `@Order` 로 우선순위를 높인다',
           '락을 잡는 Facade 를 두고, 그 안에서 `@Transactional` 메서드를 호출해 락 안에서 커밋까지 끝낸다',
           '락 AOP 안에서 `REQUIRES_NEW` 트랜잭션으로 로직을 실행해 unlock 전에 커밋되게 한다',
           'leaseTime 을 늘린다'], [0, 1, 2]),
      ],
      explain: `<p>락이 <b>트랜잭션 안쪽</b>에 있으면 <code>unlock → commit</code> 사이에 틈이 생깁니다. B 는 락을 잡고 아직 커밋 안 된 A 의 변경을 보지 못해 10 을 읽고, 둘 다 9 를 써서 <b>갱신 손실</b>이 납니다.</p>
<p>원칙: <b>락 획득 → 트랜잭션 시작 → 커밋 → 락 해제</b>. 이를 위해 락 Aspect 순서를 트랜잭션보다 바깥으로 두거나(Facade/@Order), 락 내부에서 별도 트랜잭션(<code>REQUIRES_NEW</code>)으로 커밋을 끝냅니다. leaseTime 은 이 순서 문제와 무관합니다.</p>` },

    { id: 'RD-7', title: 'Lua 재고 차감과 TTL 함정', src: 'redis-deep-dive · RedisStockCacheRepository / luaScriptStockDecreaseTest',
      scenario: `init(999L, 10, 60);   // 재고 10, TTL 60초
// 20 스레드가 동시에 decrease(999L, 1)

local stock = tonumber(redis.call('GET', KEYS[1]))
if stock == nil then return -2 end
if stock < tonumber(ARGV[1]) then return -1 end
return redis.call('DECRBY', KEYS[1], ARGV[1])

// decrease(): return result >= 0;`,
      parts: [
        one('테스트 결과는?',
          ['성공 10, 최종 재고 0', '성공 10~12, 재고가 음수가 될 수 있음', '성공 20, 재고 -10', '성공 수가 매번 다름 (락이 없으니)'], 0),
        one('세일이 길어져 재고 4개 남은 상태로 60초 TTL 이 지났다. 이후 decrease() 는?',
          ['정상 차감 — DECRBY 가 키를 다시 만든다', '키가 없어 -2 → false. 재고가 남았는데 전부 "품절" 처리', '재고 0 으로 간주해 -1', 'Lua 에러가 나서 예외'], 1),
      ],
      explain: `<p>Lua 스크립트는 Redis 에서 <b>하나의 명령처럼 통째로</b> 실행되어 GET~DECRBY 사이에 다른 요청이 끼어들 수 없습니다. 그래서 정확히 10 성공, 재고 0 입니다(별도 락 불필요).</p>
<p>두 번째는 실무 함정: 재고 키에 TTL 을 걸어 두면 만료 순간 <code>GET</code> 이 nil 이 되고 스크립트는 <code>-2</code>(키 없음)를 반환, 코드는 그냥 <code>false</code> 로 뭉뚱그립니다. <b>-1(재고 부족)과 -2(미초기화)를 구분해</b> 처리하고, 판매 중인 재고 키의 TTL 은 판매 기간보다 넉넉히 잡거나 DB 기준으로 재적재해야 합니다.</p>` },

    { id: 'RD-8', title: '단일 스레드와 원자성', src: 'redis-deep-dive · LEARN.md §5',
      parts: [
        many('옳은 것을 모두 고르세요. (Redis 7, 단일 노드)',
          ['두 클라이언트가 동시에 `INCR views` 를 100번씩 보내면 결과는 정확히 200 증가한다',
           '앱에서 `GET` → 값+1 계산 → `SET` 하면 Redis 가 단일 스레드라 역시 원자적이다',
           'Lua 스크립트가 실행되는 동안 다른 클라이언트의 명령은 대기한다',
           'Redis 6 의 I/O threads 옵션을 켜면 명령 실행도 병렬이 되어 Lua 원자성이 깨진다'], [0, 2]),
        one('수백만 멤버를 가진 ZSET 에 `ZRANGE big 0 -1` 을 운영 중 실행했다. 가장 우려되는 것은?',
          ['해당 키만 잠기고 다른 키는 영향 없다', '그 명령이 끝날 때까지 모든 클라이언트 요청이 지연된다', '결과가 정렬되지 않는다', 'Redis 가 자동으로 페이지 단위로 나눠 준다'], 1),
      ],
      explain: `<p>Redis 는 <b>명령 실행을 한 스레드에서 하나씩</b> 처리하므로 <code>INCR</code> 같은 단일 명령은 그 자체로 원자적입니다. 하지만 <b>여러 명령의 조합</b>(GET→SET)은 사이에 다른 명령이 끼어들 수 있어 원자적이지 않습니다 → Lua 나 단일 명령(INCR/ZINCRBY)으로 해결.</p>
<p>Redis 6 의 I/O threads 는 소켓 읽기/쓰기만 병렬화하고 <b>명령 실행은 여전히 메인 스레드</b>입니다. 그 대가로, 큰 컬렉션 전체 조회나 긴 Lua 는 <b>서버 전체를 블로킹</b>합니다(LEARN.md 의 Big Key 안티패턴).</p>` },

    { id: 'RD-9', title: 'ZSET 랭킹 예측', src: 'redis-deep-dive · RankingService / rankingTest',
      scenario: `rankingService.addScore("userA", 100);   // ZADD
rankingService.addScore("userB", 300);
rankingService.addScore("userC", 200);
rankingService.addScore("userA", 50);    // userA 가 50점을 "더" 얻었다고 생각하고 호출
rankingService.addScore("userD", 200);

getTopRank(3);              // ZREVRANGE game:leaderboard 0 2
getUserRank("userA");       // ZREVRANK`,
      parts: [
        one('`getTopRank(3)` 결과는?',
          ['[userA, userB, userC]', '[userB, userC, userD]', '[userB, userD, userC]', '[userB, userA, userC]'], 2),
        one('`getUserRank("userA")` 결과는?',
          ['`3`', '`4`', '`1`', '`null`'], 0),
        one('점수를 누적하려면 RankingService 를 어떻게 바꿔야 하나?',
          ['`opsForZSet().add()` 를 두 번 호출', '`opsForZSet().incrementScore()` (= `ZINCRBY`)', '`opsForValue().increment()`', '`ZADD ... NX`'], 1),
      ],
      explain: `<p><code>ZADD</code> 는 이미 있는 멤버의 점수를 <b>덮어씁니다</b>. userA 는 150 이 아니라 50 이 됩니다 → 점수: B 300, C 200, D 200, A 50.</p>
<p>동점일 때 ZSET 은 멤버 사전순으로 정렬하고, <code>ZREVRANGE</code> 는 그것까지 <b>역순</b>이라 userD 가 userC 보다 앞입니다. <code>ZREVRANK</code> 는 <b>0-based</b> 이므로 4위인 userA 는 <code>3</code>. 누적은 원자적 증가 명령 <code>ZINCRBY</code>(<code>incrementScore</code>)를 쓰세요 — 앱에서 읽고 더해 ZADD 하면 RD-8 의 GET→SET 문제가 됩니다. 동점 순서를 "먼저 달성한 사람 우선"으로 하려면 점수에 시간 정보를 섞는 식의 설계가 필요합니다.</p>` },

    { id: 'RD-10', title: '@Cacheable 자기 호출 & 스탬피드', src: 'cache-practice · ProductService / CacheConfig',
      scenario: `@Cacheable(cacheNames = "products", key = "#id")   // TTL 10분 (CacheConfig)
public Product getProduct(Long id) { log.info("Fetching product from DB..."); ... }

// 같은 ProductService 안에 추가한 메서드
public long totalPrice(Long id) {
    return getProduct(id).getPrice()
         + getProduct(id).getPrice()
         + getProduct(id).getPrice();
}`,
      parts: [
        one('캐시가 빈 상태에서 외부에서 `productService.totalPrice(1L)` 를 호출하면 "Fetching product from DB" 로그는 몇 번?',
          ['1번', '3번', '0번', '2번'], 1),
        one('인기 상품 캐시(TTL 10분 고정)가 만료되는 순간 요청 수천 개가 DB 로 몰렸다. LEARN.md 기준 가장 간단하고 실무에서 많이 쓰는 1차 대응은?',
          ['TTL 을 0 으로 바꿔 만료를 없앤다', 'TTL 에 랜덤 지터를 더해 만료 시점을 분산한다', '캐시를 끄고 DB 커넥션 풀을 늘린다', '`@CacheEvict` 를 매 요청마다 호출한다'], 1),
      ],
      explain: `<p><code>@Cacheable</code> 은 <b>프록시</b>가 처리합니다. 같은 클래스 안에서 <code>this.getProduct()</code> 로 부르면 프록시를 거치지 않아 캐시가 전혀 적용되지 않고 DB 를 3번 조회합니다(@Transactional 자기 호출과 같은 원리). 별도 빈으로 분리하거나 자기 자신 프록시를 주입해 호출해야 합니다.</p>
<p>스탬피드의 1차 대응은 <b>TTL 랜덤화</b>입니다. Hot Key 처럼 조회 비용이 큰 경우엔 Mutex(분산 락)나 Stale-While-Revalidate 를 추가합니다. 참고로 <code>@Cacheable(sync = true)</code> 도 있지만, RedisCache 의 동기화는 <b>JVM 인스턴스 안에서만</b> 동작하므로 서버가 여러 대면 서버 수만큼은 DB 에 갑니다.</p>` },
  ]
});
