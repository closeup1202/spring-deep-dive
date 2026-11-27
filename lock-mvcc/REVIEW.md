# 복습 노트 - 1~3단계 + MySQL vs PostgreSQL

> LEARN.md 가 "교과서" 라면 이 문서는 "요약 노트" 다.
> 퀴즈로 풀어보기: `lock-mvcc/quiz/quiz.html` 을 브라우저로 연다.

---

## 1단계. MVCC 기본 - "읽기는 왜 안 막히나"

### 문제
A 가 잔액을 100 → 200 으로 바꾸는 중(미커밋)에 B 가 조회하면?
- 락만 있는 DB: B 는 A 가 끝날 때까지 **대기**
- MVCC DB: B 는 **이전 버전(100)** 을 바로 받음

### InnoDB 가 이전 버전을 가져오는 곳: undo log
```
 실제 행:   [ id=1 | balance=200 | 고친사람=A(미커밋) | undo포인터 ]
                                                          │
 undo log:                                [ balance=100 ] ◀┘
```
UPDATE 는 행을 **제자리에서** 고치고, 원래 값은 undo log 에 복사해 둔다.

### 보이나 안 보이나: Read View
Read View = 스냅샷을 찍는 순간의 "아직 커밋 안 된 트랜잭션 목록".

| 격리 수준 | Read View 를 찍는 시점 |
|---|---|
| READ COMMITTED | SELECT 할 때마다 |
| REPEATABLE READ (MySQL 기본) | 트랜잭션의 **첫 SELECT** (BEGIN 이 아님!) |
| `START TRANSACTION WITH CONSISTENT SNAPSHOT` | 그 문장 실행 즉시 |

- Read View 는 **트랜잭션에 하나**다. 행마다 따로 찍지 않는다. 아무 행이나 첫 SELECT 하면 DB 전체 사진이 고정된다.
- JDBC/Spring 의 "BEGIN" 은 `autocommit=false` 일 뿐. DB 입장에선 아직 트랜잭션 시작 전.

### 가시성 규칙
1. **내가 고친 행** → 항상 보인다 (커밋 전이어도)
2. Read View 를 찍을 때 **이미 커밋된** 변경 → 보인다
3. 그때 **아직 미커밋**이거나 **그 이후 시작된** 트랜잭션의 변경 → 안 보인다 → undo log 에서 이전 버전을 읽는다

그래서 같은 순간 같은 행을 봐도 **A 는 200, B 는 100** 을 본다. 이게 "Multi-Version".

### READ UNCOMMITTED
Read View 를 안 쓰고 행의 현재 값을 그대로 읽는다 → **Dirty Read**. 롤백되면 "한 번도 존재한 적 없는 값" 을 읽은 셈.

---

## 2단계. Consistent Read vs Current Read

### 핵심 규칙
| | Consistent Read | Current Read |
|---|---|---|
| 문장 | 일반 `SELECT` | `FOR UPDATE`, `FOR SHARE`, `UPDATE`, `DELETE` |
| 읽는 값 | 내 스냅샷 | **최신 커밋 값** |
| 락 | 안 잡음 → 안 막힘 | 잡음 → 막힐 수 있음 |

UPDATE 도 Current Read 다. 실제 행을 고쳐야 하니 옛 버전이 아니라 진짜 최신 행을 찾아간다.
잠금 읽기도 최신 값을 읽는다. 옛 값을 잠그면 의미가 없으니까.

### 한 트랜잭션 안의 "두 세상" (RR)
```
B: SELECT balance                  → 100   (Read View 생성)
A: UPDATE balance = 200; COMMIT
B: SELECT balance                  → 100   (스냅샷)
B: SELECT balance FOR UPDATE       → 200   (최신)
B: SELECT balance                  → 100   (다시 스냅샷! FOR UPDATE 가 스냅샷을 갱신하지 않음)
B: UPDATE SET balance = balance+10 → 210   (최신 200 기준)
B: SELECT balance                  → 210   (내가 고친 행 → 내 버전. 100 에서 210 으로 '점프')
```
점프는 **그 행 하나만** 일어난다. 다른 행은 여전히 스냅샷 값.

### 두 읽기가 섞여서 생기는 문제
| 현상 | 원인 | 예 |
|---|---|---|
| **Lost Update** | 스냅샷으로 읽은 값 → 앱에서 계산 → 덮어쓰기 | 100 읽고 `SET balance = 110` → A 의 200 증발 |
| **쓰기 팬텀** | UPDATE 가 스냅샷에 없던 행까지 수정 | COUNT 2 → UPDATE 3행 → COUNT 3 |

계산을 **어디서** 하느냐가 차이를 만든다.

| | 계산하는 곳 | 기준 | 결과 |
|---|---|---|---|
| `SET balance = balance + 10` | DB (Current Read) | 최신 200 | 210 ✅ |
| `SET balance = ?` (앱에서 100+10) | 앱 (Consistent Read 값) | 스냅샷 100 | 110 ❌ |

JPA 더티 체킹(`acc.setBalance(acc.getBalance() + n)`)이 바로 아래쪽 방식이다. MySQL RR 은 이걸 **에러 없이** 통과시킨다.
테스트 환경에선 거의 안 겹쳐서 늘 정답이 나오고, 운영에서 트래픽이 몰릴 때만 돈이 사라진다.

### Lost Update 해결책
| 방법 | 원리 | 언제 |
|---|---|---|
| `SET x = x + ?` | 계산을 DB 에 맡김 | 가능하면 이게 제일 간단·빠름 |
| `SELECT ... FOR UPDATE` (`@Lock(PESSIMISTIC_WRITE)`) | 최신 값 읽기 + 줄 세우기 | 충돌이 잦을 때 (인기 상품 재고, 충전) |
| `@Version` (낙관적 락) | 쓸 때 "그 사이 누가 바꿨나" 검사 → 실패 시 예외 | 충돌이 드물 때, 사용자가 화면에 오래 머물 때 |

`@Version` 은 막아주기만 할 뿐, 늦은 쪽은 **실패**한다 → **재시도 로직**까지 있어야 완성.

### 한 줄 요약
**"RR 은 읽기를 보호하지, 쓰기를 보호하지 않는다."**

---

## 3단계. InnoDB 락 - 어디에 걸리나

### InnoDB 는 인덱스를 잠근다
- 행이 아니라 **인덱스 레코드**를 잠근다.
- 스캔하면서 **지나간 레코드는 전부** 잠근다.
- 그래서 어떤 인덱스를 타느냐가 잠기는 범위를 정한다.

### 락 종류
```
 (-∞) ──── 10 ──── 20 ──── 30 ──── (+∞ supremum)
       갭       갭      갭       갭
```
| `data_locks` 표시 | 이름 | 잠그는 곳 | 막는 것 |
|---|---|---|---|
| `X,REC_NOT_GAP 20` | 레코드 락 | 20 자체 | 수정, 삭제, 잠금 |
| `X,GAP 20` | 갭 락 | **20 앞의** 빈 공간 | INSERT 만 |
| `X 20` | 넥스트키 락 | 20 앞 갭 + 20 | 둘 다 |
| `X supremum pseudo-record` | | 마지막 레코드 뒤 ~ +∞ | |

- 갭에는 이름이 없어서 **바로 뒤의 실제 레코드 이름**을 빌려 쓴다. `X,GAP 20` 은 20 을 잠근 게 아니다.
- 갭의 범위는 "조회한 값" 이 아니라 **양옆에 실제로 존재하는 레코드**로 정해진다. `id=50` (마지막이 40) → (40, +∞).
- **갭 락끼리는 충돌하지 않는다.** 목적이 "INSERT 금지" 뿐이라 표지판 두 개가 부딪힐 이유가 없다.
- 갭 락은 INSERT 만 막는다. 단, **인덱스 컬럼 값을 바꾸는 UPDATE** 는 인덱스 입장에선 "삭제 + 새 위치 삽입" 이라서 갭에 떨어지면 막힌다.

### 갭 락은 왜 있나
RR 에서 같은 FOR UPDATE 를 두 번 했는데 그 사이 누가 INSERT 하면 결과가 달라진다(팬텀). InnoDB 는 **빈자리에 INSERT 자체를 막아서** 팬텀을 막는다.
- 있는 걸 지키려면 → 레코드를 잠근다
- 없는 걸 지키려면 → 빈자리를 잠근다

### 어떤 쿼리가 어디를 잠그나 (RR)
| 쿼리 | 잠기는 곳 | 예 (10, 20, 30) |
|---|---|---|
| 유니크 + 등호 + **존재** | 그 레코드만 | `id=20` → `X,REC_NOT_GAP 20` |
| 유니크 + 등호 + **없음** | 그 값이 들어갈 갭 | `id=15` → `X,GAP 20` |
| 범위 | 범위 안 레코드 + 범위를 덮는 갭 | `10<id<25` → `X 20` + `X,GAP 30` |
| 비유니크 + 등호 | 레코드 + **앞뒤 갭** | `age=20` → idx_age `X (20,20)` + `X,GAP (30,30)` + PK `20` |
| **인덱스 없음** | **전부** (풀스캔) | `name='lee'` → 10, 20, 30, supremum |

- 유니크는 같은 값이 하나뿐이라 갭이 필요 없다. 비유니크는 같은 값이 **양옆에** 더 들어올 수 있어서 앞뒤 갭을 다 막는다.
- 비유니크 인덱스 엔트리는 **(인덱스 값, PK)** 로 정렬된다. age=10 이어도 id 에 따라 막힐 수도, 안 막힐 수도 있다.
- 마지막 값이나 없는 값을 조건으로 걸면 **생각보다 넓게** 잠긴다.

### READ COMMITTED 라면
- 갭 락을 안 쓴다 (팬텀 허용).
- 조건에 안 맞는 행의 락은 WHERE 평가 직후 **바로 푼다**.
- 그래서 인덱스 없는 FOR UPDATE 도 맞는 행만 남는다. 갭 락 데드락에 시달리는 팀이 RC 로 바꾸는 이유.

### 실무 교훈
- 잠그는 쿼리의 WHERE 는 **반드시 인덱스를 타야** 한다. `EXPLAIN` 에서 `type: ALL` 이면 풀스캔 = 사실상 테이블 락.
- `innodb_lock_wait_timeout` 기본 50초 → 그동안 커넥션 풀이 대기로 꽉 찬다.
- 작업 큐 패턴 (`WHERE status='PENDING' LIMIT 1 FOR UPDATE`)
  - 문제: 여러 서버가 **같은 첫 행**에 줄을 서서 사실상 1대처럼 일하고, 인덱스가 없으면 새 INSERT 까지 막힌다. (중복 처리는 FOR UPDATE 가 막아준다)
  - 해결: `(status, id)` 인덱스 **+** `SKIP LOCKED` **+** 짧은 트랜잭션(찜만 하고 커밋, 처리는 밖에서)

---

## MySQL vs PostgreSQL

### MVCC - 개념은 같다

| 항목 | MySQL InnoDB | PostgreSQL |
|---|---|---|
| 일반 SELECT 는 안 막힘 | ✅ | ✅ |
| 스냅샷 시점 (RR: 첫 문장 / RC: 문장마다) | ✅ | ✅ |
| 내가 고친 행은 보임 | ✅ | ✅ |
| 이전 버전 저장 위치 | **undo log** (별도 공간) | **테이블(heap) 안**에 옛 튜플 그대로 |
| UPDATE 의 물리 동작 | 제자리 수정 + undo 에 옛 값 | 새 튜플 INSERT + 옛 튜플 xmax 에 내 xid |
| 버전 판별 | 행의 DB_TRX_ID vs Read View | 튜플의 xmin/xmax vs 스냅샷 + CLOG |
| 롤백 비용 | undo 를 되돌려야 해서 비쌈 | xid 를 abort 로 표시만 → 즉시 |
| 청소 | purge 스레드 | VACUUM (autovacuum) |
| 긴 트랜잭션 부작용 | History list length 증가 | 테이블/인덱스 **bloat** (VACUUM 이 못 치움) |
| READ UNCOMMITTED | 진짜 Dirty Read | **RC 로 취급** (Dirty Read 없음) |

### 격리 수준 - 이름은 같지만 RR 의 충돌 처리가 다르다

PostgreSQL RR 은 **"내 스냅샷 이후 누가 바꾼 행을 잠그거나 고치려 하면 거부(40001)"** 한다.
한 트랜잭션 안에 두 세상(스냅샷 100 / 최신 200)이 섞이는 걸 아예 허용하지 않는다.

| 시나리오 (RR) | MySQL | PostgreSQL |
|---|---|---|
| 스냅샷 100, 남이 200 커밋 후 `FOR UPDATE` | 200 (최신 읽음) | **에러 40001** |
| Lost Update (읽고 → 계산 → 덮어쓰기) | **조용히 발생** | **40001 로 거부** → 재시도 필요 |
| 쓰기 팬텀 (COUNT 2 → UPDATE → 3) | 발생 | 없음 (UPDATE 도 스냅샷 기준으로 행을 찾음) |
| Write Skew (서로 다른 행 수정) | 발생 | 발생 (SERIALIZABLE 이어야 막힘) |

RC 에서는 둘이 거의 같다 - PG RC 도 UPDATE 가 최신 버전을 다시 찾아 진행하므로 Lost Update 가 난다.

> MySQL 은 "조용히 돈이 사라진다", PostgreSQL 은 "시끄럽게 실패한다".
> PG 를 RR 이상으로 쓰면 `ConcurrencyFailureException` 재시도가 필수다.

### 락 - PostgreSQL 이 훨씬 단순하다

| 항목 | MySQL (RR) | PostgreSQL |
|---|---|---|
| 레코드(행) 락 | ✅ | ✅ |
| **갭 락 / 넥스트키 락** | ✅ | ❌ 없음 |
| 없는 행을 FOR UPDATE | 갭이 잠김 → 그 사이 INSERT 막힘 | **아무것도 안 잠김** (잠글 튜플이 없음) |
| 인덱스 없이 FOR UPDATE | 테이블 전체 잠김 | **조건에 맞는 행만** 잠김 (느린 건 같음) |
| 행 락 저장 위치 | 메모리 락 구조체 (`performance_schema.data_locks`) | **튜플 헤더 xmax** (`pgrowlocks` 로 확인) |
| 행 락을 기다리는 방식 | 그 레코드의 락을 기다림 | **상대 트랜잭션(xid)이 끝나길** 기다림 |
| 팬텀을 막는 방법 (RR) | 갭 락으로 INSERT 차단 | 스냅샷이 안 보여줄 뿐, 막지는 않음 |

### 에러 처리
| 상황 | MySQL | PostgreSQL |
|---|---|---|
| 데드락 | 1213, 대기 시작 **즉시** 감지 | 40P01, `deadlock_timeout`(1초) 후 감지 |
| 락 대기 타임아웃 | 1205, **그 문장만** 롤백 (트랜잭션 살아있음) | 55P03, **트랜잭션 전체** aborted (25P02) |
| 동시 수정 충돌 (RR/SER) | - | 40001 |

### 결론
| | |
|---|---|
| MVCC 개념 | 같다 |
| 격리 수준 이름 | 같지만 RR 충돌 처리가 다르다 (MySQL: 최신 값 읽고 통과 / PG: 거부) |
| 락 범위 | PG 는 조건에 맞는 행만, 갭 락 없음 |
| 신경 쓸 것 | MySQL: 갭 락 데드락, 인덱스 없는 잠금 / PG: 40001 재시도, VACUUM 과 긴 트랜잭션 |
