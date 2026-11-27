# 락(Lock) & MVCC

> "읽기와 쓰기가 동시에 일어날 때 DB 는 무엇을 보여주고, 무엇을 막는가"

기존 `lock` 모듈이 **애플리케이션 관점**(비관적/낙관적/분산 락으로 재고 차감하기)이었다면,
이 모듈은 **DB 엔진 내부**를 본다. 같은 SQL 이라도 MySQL(InnoDB)과 PostgreSQL 이 전혀 다르게 동작하기 때문에
H2 대신 진짜 MySQL 8.0 / PostgreSQL 16 을 Testcontainers 로 띄워서 같은 시나리오를 양쪽에 돌려본다.

```
./gradlew :lock-mvcc:test                                   # 전체 (Docker 필요, 약 1분)
./gradlew :lock-mvcc:test --tests '*InnoDbLockTest'          # 하나만
```

테스트는 **세션(=터미널 창) 여러 개**를 열고 "A 가 이걸 하는 동안 B 가 저걸 하면?" 을 재현한다.
assertion 보다 테스트가 찍는 로그(누가 언제 막혔다/풀렸다, `data_locks` 표)를 읽는 게 진짜 공부다.
리포트: `lock-mvcc/build/reports/tests/test/index.html` → 각 테스트의 Standard output.

---

## 목차
1. [왜 락과 MVCC 가 둘 다 필요한가](#1-왜-락과-mvcc-가-둘-다-필요한가)
2. [MVCC - InnoDB 방식 (undo log)](#2-mvcc---innodb-방식-undo-log)
3. [MVCC - PostgreSQL 방식 (튜플 버전)](#3-mvcc---postgresql-방식-튜플-버전)
4. [Consistent Read vs Current Read](#4-consistent-read-vs-current-read)
5. [InnoDB 락: 레코드 / 갭 / 넥스트키](#5-innodb-락-레코드--갭--넥스트키)
6. [PostgreSQL 락: 행 락은 튜플 안에 있다](#6-postgresql-락-행-락은-튜플-안에-있다)
7. [격리 수준과 이상 현상 - DB 별 실제 동작](#7-격리-수준과-이상-현상---db-별-실제-동작)
8. [데드락](#8-데드락)
9. [Spring 에서 다루기](#9-spring-에서-다루기)
10. [실무 체크리스트](#10-실무-체크리스트)
11. [실습 코드 지도](#11-실습-코드-지도)

---

## 1. 왜 락과 MVCC 가 둘 다 필요한가

| | 락만 있다면 | MVCC 가 있으면 |
|---|---|---|
| 쓰는 중인 행을 읽기 | 쓰기가 끝날 때까지 **대기** | 이전 버전을 읽고 **바로 반환** |
| 읽는 중인 행에 쓰기 | 읽기가 끝날 때까지 대기 (S 락) | 대기 없음 |
| 쓰기 vs 쓰기 | 대기 | **여전히 대기** ← 락이 필요한 이유 |

**MVCC(Multi-Version Concurrency Control)** = 행의 여러 버전을 유지해서 "읽기 ↔ 쓰기" 충돌을 없앤다.
**락** = 그래도 남는 "쓰기 ↔ 쓰기" 충돌과, 명시적으로 잠그는 읽기(`FOR UPDATE`/`FOR SHARE`)를 처리한다.

> 핵심 문장: **"Readers don't block writers, writers don't block readers."**
> 단, 여기서 readers 는 **일반 SELECT** 만이다. `SELECT ... FOR UPDATE` 는 reader 가 아니라 writer 처럼 행동한다.

실습: `InnoDbMvccTest#readersDoNotBlockWriters`, `PostgresMvccTest#uncommittedUpdate_othersSeeOldTuple`

---

## 2. MVCC - InnoDB 방식 (undo log)

InnoDB 의 모든 행(클러스터드 인덱스 레코드)에는 숨은 컬럼이 있다.

```
┌──────┬─────────┬──────────┬────────────┬─────────────┐
│ id=1 │ bal=200 │ ...      │ DB_TRX_ID  │ DB_ROLL_PTR │──┐
└──────┴─────────┴──────────┴────────────┴─────────────┘  │  undo log
                                (마지막 수정 트랜잭션)          ▼
                                             ┌─────────────────────────┐
                                             │ bal=100, trx_id=..., ptr│──▶ 더 옛 버전 ...
                                             └─────────────────────────┘
```

- **UPDATE**: 행을 *제자리에서* 고치고, 이전 값은 undo log 에 남긴다. 행에는 "날 고친 트랜잭션 ID" + "undo 포인터".
- **일반 SELECT**: 자신의 **Read View** 로 "이 trx_id 가 내게 보이나?" 를 판단. 안 보이면 undo 체인을 따라가서 보이는 버전을 재구성.
- **Read View** = 생성 순간의 "활성(미커밋) 트랜잭션 목록". 그 목록에 있거나 이후에 시작된 트랜잭션의 변경은 안 보인다.

| 격리 수준 | Read View 생성 시점 |
|---|---|
| READ COMMITTED | **SELECT 할 때마다** 새로 |
| REPEATABLE READ (기본) | 트랜잭션의 **첫 일반 SELECT** 때 한 번 |

> ⚠ BEGIN 시점이 아니다! `START TRANSACTION WITH CONSISTENT SNAPSHOT` 을 써야 시작 즉시 생성된다.
> (`InnoDbMvccTest#snapshotIsTakenAtFirstRead`) JDBC/Spring 의 트랜잭션 시작은 `autocommit=false` 일 뿐이다.

**청소**: 아무 Read View 도 필요로 하지 않는 undo 는 purge 스레드가 지운다.
긴 트랜잭션이 Read View 를 붙잡고 있으면 undo 가 계속 쌓인다 (`SHOW ENGINE INNODB STATUS` 의 `History list length`).

**READ UNCOMMITTED** 는 Read View 를 아예 안 쓰고 행의 현재 값을 읽는다 → 진짜 Dirty Read (`readUncommitted_dirtyRead`).

---

## 3. MVCC - PostgreSQL 방식 (튜플 버전)

PostgreSQL 은 undo 가 없다. **옛 버전이 테이블(heap) 안에 그대로 남는다.**

```
UPDATE account SET balance = 200 WHERE id = 1;

 heap page 0                       (실제 pageinspect 출력, PostgresMvccTest #1)
 ┌────┬──────┬──────┬───────┐
 │ lp │ xmin │ xmax │ ctid  │
 ├────┼──────┼──────┼───────┤
 │ 1  │ 787  │ 788  │ (0,3) │  ← 옛 id=1  "788 이 날 지웠고, 새 버전은 (0,3)"
 │ 2  │ 787  │ 0    │ (0,2) │  ← id=2
 │ 3  │ 788  │ 0    │ (0,3) │  ← 새 id=1  "788 이 날 만들었다"
 └────┴──────┴──────┴───────┘
```

- **xmin** = 이 튜플을 만든 트랜잭션, **xmax** = 지운(혹은 잠근) 트랜잭션.
- UPDATE = 새 튜플 INSERT + 옛 튜플 xmax 기록. DELETE = xmax 기록만.
- 가시성 = 스냅샷 + xmin/xmax + **CLOG**(각 xid 가 커밋됐나/롤백됐나).
  그래서 롤백해도 xmax 는 남아있다 - "xmax 의 트랜잭션이 abort 됐으니 이 튜플은 살아있음" 으로 판단 (`PostgresMvccTest #2`).
- **VACUUM** 이 모든 스냅샷에서 안 보이는 죽은 튜플을 치운다.

```
 LONG 트랜잭션 종료 후 VACUUM                  (PostgresMvccTest #3)
 │ 1  │ lp_flags=2 (redirect) │ null │   ← 옛 버전 정리됨 (HOT 체인의 리다이렉트만 남음)
 │ 2  │ 800  │ 0 │
 │ 3  │ 801  │ 0 │
```

> ⚠ **오래 열린 트랜잭션은 VACUUM 을 막는다.** `idle in transaction` 세션 하나가 테이블을 부풀게(bloat) 만든다.
> `pg_stat_activity` 에서 `state='idle in transaction'` + 오래된 `xact_start` 를 찾고,
> `idle_in_transaction_session_timeout` 으로 막을 수 있다.

### InnoDB vs PostgreSQL 한눈에

| | InnoDB | PostgreSQL |
|---|---|---|
| 옛 버전 저장 | undo log (별도 공간) | heap 안 (같은 테이블) |
| UPDATE | 제자리 수정 | 새 튜플 생성 → 인덱스도 갱신 (HOT 이면 생략) |
| 롤백 비용 | undo 를 되돌려야 해서 **비쌈** | xid 를 abort 로 표시만 → **즉시** |
| 청소 | purge (자동, 백그라운드) | VACUUM (autovacuum) |
| 긴 트랜잭션 부작용 | History list length 증가, 읽기 느려짐 | 테이블/인덱스 bloat |

---

## 4. Consistent Read vs Current Read

이 모듈에서 **가장 중요한 개념**. 한 트랜잭션 안에서도 문장 종류에 따라 "보는 세상" 이 다르다.

| 종류 | 문장 | 읽는 버전 | 락 |
|---|---|---|---|
| Consistent (Snapshot) Read | 일반 `SELECT` | 내 스냅샷 시점 | 없음 |
| Current (Locking) Read | `SELECT ... FOR UPDATE / FOR SHARE`, `UPDATE`, `DELETE`, `INSERT` | **최신 커밋 버전** | 잡음 |

```
                      B (REPEATABLE READ)                          A
t1   SELECT balance → 100     (스냅샷 생성)
t2                                                          UPDATE balance=200; COMMIT
t3   SELECT balance → 100     (스냅샷)
t4   SELECT balance FOR UPDATE → 200   ← 같은 트랜잭션인데 값이 다르다!
t5   UPDATE SET balance = balance + 10  → 210 (최신값 200 기준)
t6   SELECT balance → 210     (내가 고친 행은 내 버전이 보임)
```
(`InnoDbMvccTest#consistentReadVsCurrentRead`)

이게 **Lost Update** 의 근본 원인이다: 일반 SELECT 로 100 을 읽고 → 앱에서 100-50 계산 → `UPDATE SET balance = 50`.
UPDATE 는 최신값(200) 위에 덮어쓰면서 A 의 변경을 날린다.

**MySQL RR 의 팬텀 쓰기**: 일반 SELECT 로는 안 보이던 (남이 INSERT 한) 행이, UPDATE 가 Current Read 로 건드린 순간 내 스냅샷에 나타난다. (`phantomAppearsAfterWrite`)

---

## 5. InnoDB 락: 레코드 / 갭 / 넥스트키

InnoDB 는 "행" 이 아니라 **인덱스 레코드** 를 잠근다. 그리고 레코드 사이의 **갭(빈 공간)** 도 잠근다.

```
 PRIMARY:  (-∞) ─── 10 ─── 20 ─── 30 ─── (+∞ supremum)
                  ╰gap╯  ╰gap╯  ╰gap╯  ╰──gap──╯

 레코드 락    X,REC_NOT_GAP  20          → 20 만
 갭 락       X,GAP          20          → (10, 20) 의 빈 공간. INSERT 만 막음
 넥스트키 락  X              20          → (10, 20]  = 갭 + 레코드
 삽입 의도 락 X,GAP,INSERT_INTENTION     → "이 갭에 넣고 싶다" (대기용)
```

`performance_schema.data_locks` 의 LOCK_DATA 는 "어느 레코드의 락인가", 갭 락은 **그 레코드 앞의 갭** 이다.

### 어떤 쿼리가 어떤 락을 잡나 (RR, `InnoDbLockTest`)

| # | 쿼리 | 잡히는 락 | 막히는 것 |
|---|---|---|---|
| 1 | `WHERE id = 20` (PK, 존재) | PRIMARY `X,REC_NOT_GAP 20` | id=20 만 |
| 2 | `WHERE id = 15` (PK, 없음) | PRIMARY `X,GAP 20` | (10,20) 에 INSERT |
| 3 | `WHERE id > 10 AND id < 25` | `X 20` + `X,GAP 30` | 15, 22 INSERT |
| 4 | `WHERE age = 20` (비유니크) | idx_age `X (20,20)` + `X,GAP (30,30)` + PRIMARY `X,REC_NOT_GAP 20` | age 15, 25 INSERT |
| 5 | `WHERE name = 'lee'` (**인덱스 없음**) | PRIMARY `X` 10, 20, 30, supremum | **테이블 전체** |
| 6 | #5 를 READ COMMITTED 로 | PRIMARY `X,REC_NOT_GAP 20` 만 | id=20 만 |

실제 출력 (#5):
```
┌─ data_locks - A: WHERE name = 'lee' FOR UPDATE (name 은 인덱스 없음)
│ who │ index   │ type   │ mode │ data
│ A   │         │ TABLE  │ IX   │
│ A   │ PRIMARY │ RECORD │ X    │ 10
│ A   │ PRIMARY │ RECORD │ X    │ 20
│ A   │ PRIMARY │ RECORD │ X    │ 30
│ A   │ PRIMARY │ RECORD │ X    │ supremum pseudo-record
```

**원칙**
1. 기본은 넥스트키 락. **스캔하면서 지나간 레코드는 전부** 잠근다 (WHERE 에 맞든 안 맞든).
2. 유니크 인덱스 + 등치 + 존재 → 레코드 락으로 축소 (팬텀이 생길 수 없으니까).
3. 인덱스를 못 타면 풀스캔 = 전체 잠금. **락 문제의 절반은 인덱스 문제다.**
4. 갭 락끼리는 **충돌하지 않는다** (둘 다 "INSERT 막기" 가 목적이므로). 이게 데드락의 씨앗 (§8).
5. READ COMMITTED 는 갭 락을 안 쓴다 (FK/유니크 중복 검사는 예외). 조건에 안 맞는 행의 락도 바로 푼다.

### 왜 갭 락을 쓰나?
RR 에서 `SELECT ... FOR UPDATE WHERE age = 20` 을 두 번 했는데 그 사이 누가 age=20 행을 넣으면 결과가 달라진다(팬텀).
InnoDB 는 **락으로 팬텀을 막는다**. 대가는 동시성(INSERT 가 막힘)과 데드락.

### 테이블 레벨: 의도 락(IS/IX)
행에 X 락을 걸기 전에 테이블에 IX 를 건다. `LOCK TABLES ... WRITE` 같은 테이블 락이 "행 락이 하나라도 있나?" 를
행 전체를 뒤지지 않고 확인하기 위한 표시일 뿐, IX 끼리는 충돌하지 않는다.

---

## 6. PostgreSQL 락: 행 락은 튜플 안에 있다

PostgreSQL 은 **행 락 정보를 메모리 락 테이블에 두지 않는다.** 튜플 헤더의 xmax 에 "내 xid 가 잠갔다" 를 적는다.

```
┌─ pg_locks - A: id=1 FOR UPDATE                     (PostgresLockTest #1)
│ pid │ locktype      │ mode          │ relation     │ xid
│ A   │ relation      │ RowShareLock  │ account      │
│ A   │ relation      │ RowShareLock  │ account_pkey │
│ A   │ transactionid │ ExclusiveLock │              │ 768   ← "내 트랜잭션"
                                         ↑ 'id=1 을 잠갔다' 는 정보가 어디에도 없다
```

- 행 락을 보려면 `pgrowlocks` 확장(힙을 스캔해서 xmax 확인).
- B 가 그 행을 기다리면 → **A 의 xid 에 대한 ShareLock** 을 요청(granted=false). 즉 "A 트랜잭션이 끝나길" 기다린다.
- `pg_blocking_pids(pid)` 로 "누가 나를 막나" 를 바로 볼 수 있다.
- 장점: 100 만 행을 잠가도 메모리를 안 쓴다 (InnoDB 도 비트맵이라 꽤 효율적이긴 하다). 락 에스컬레이션 개념이 없다.
- **갭 락 없음.** 범위 FOR UPDATE 해도 그 사이 INSERT 는 그냥 된다 (`PostgresMvccTest #4`).
  RR 에서 팬텀은 스냅샷이 감춰줄 뿐, 막지는 않는다. 진짜로 막으려면 SERIALIZABLE.

행 락 모드 (강한 순): `FOR UPDATE` > `FOR NO KEY UPDATE`(일반 UPDATE) > `FOR SHARE` > `FOR KEY SHARE`(FK 검사).
일반 UPDATE 는 키를 안 바꾸면 `FOR NO KEY UPDATE` 라 FK 자식 INSERT(`FOR KEY SHARE`)와 충돌하지 않는다 → MySQL 보다 FK 데드락이 적다.

**에러 처리 차이** (`PostgresLockTest #3`):
PG 는 트랜잭션 안에서 **에러가 하나라도 나면 트랜잭션 전체가 aborted** (`25P02 current transaction is aborted`).
MySQL 은 락 대기 타임아웃(1205) 시 **그 문장만** 롤백하고 트랜잭션은 살려둔다 (`InnoDbDeadlockTest #4`) - catch 하고 commit 하면 반쪽 커밋.

---

## 7. 격리 수준과 이상 현상 - DB 별 실제 동작

SQL 표준 표는 이렇게 생겼지만...

| | Dirty Read | Non-Repeatable | Phantom |
|---|---|---|---|
| READ UNCOMMITTED | O | O | O |
| READ COMMITTED | X | O | O |
| REPEATABLE READ | X | X | O |
| SERIALIZABLE | X | X | X |

실무에서 진짜 문제는 표에 없는 **Lost Update** 와 **Write Skew** 다. 그리고 DB 마다 다르다.

| 시나리오 | MySQL RC | MySQL RR (기본) | MySQL SER | PG RC (기본) | PG RR | PG SER |
|---|---|---|---|---|---|---|
| Dirty Read | X | X | X | X | X | X |
| Non-Repeatable Read | O | X | X | O | X | X |
| Phantom (일반 SELECT) | O | X (스냅샷) | X | O | X (스냅샷) | X |
| **Lost Update** (read→계산→write) | **O** | **O** ⚠ | X (데드락) | **O** | X (40001) | X (40001) |
| **Write Skew** | O | O | X (데드락) | O | **O** ⚠ | X (40001) |

(O = 발생, X = 막힘. 굵은 칸이 실습으로 검증한 것: `InnoDbAnomalyTest`, `PostgresAnomalyTest`)

### Lost Update
```
A: SELECT balance → 100          B: SELECT balance → 100
A: UPDATE SET balance = 70; COMMIT
                                 B: UPDATE SET balance = 50; COMMIT   ← A 의 -30 증발 (기대 20)
```
- **MySQL RR 은 감지하지 않는다.** UPDATE 가 Current Read 라 그냥 최신 행 위에 덮어쓴다.
- **PG RR 은 감지한다**: "내 스냅샷 이후 다른 트랜잭션이 고친 행을 고치려 함" → `40001 could not serialize access due to concurrent update`.
  (first-updater-wins). 애플리케이션이 재시도하면 새 스냅샷에서 70 을 보고 20 을 만든다.
- 해결: ① `SET balance = balance - 30` (원자적 UPDATE) ② `SELECT ... FOR UPDATE` ③ `@Version` 낙관적 락 ④ PG 라면 RR + 재시도

### Write Skew
"당직 의사는 최소 1명" 규칙. 두 의사가 동시에 "2명이니 나 빠져도 되겠다" → 각자 **다른 행**을 수정 → 0명.
- 서로 다른 행이라 **락 충돌이 없다.** PG RR(Snapshot Isolation)도 못 막는다.
- MySQL SERIALIZABLE: 일반 SELECT 가 `FOR SHARE` 로 바뀜 → 서로의 S 락 때문에 X 락 대기 → 데드락 → 한쪽 1213.
- PG SERIALIZABLE (**SSI**, Serializable Snapshot Isolation): 락으로 막지 않는다. 읽은 범위를 SIRead 락으로 *기록만* 해두고
  "읽기-쓰기 의존성 사이클" 이 생기면 커밋 시점에 한쪽을 `40001 could not serialize access due to read/write dependencies` 로 거부.
  → 대기가 없어서 처리량이 좋지만, **반드시 재시도 로직** 이 있어야 한다.
- RR 에서의 실무 해법: 판단 근거가 되는 행들을 `SELECT ... FOR UPDATE` 로 잠근다. 잠글 행이 아직 없는 경우
  (회의실 중복 예약)는 유니크/EXCLUDE 제약이나 "잠금용 행" 을 만든다(materializing conflicts).

---

## 8. 데드락

**조건**: 두 트랜잭션이 서로가 가진 락을 기다림 (순환 대기).

| | InnoDB | PostgreSQL |
|---|---|---|
| 감지 시점 | 락 대기 시작 **즉시** (wait-for 그래프) | `deadlock_timeout`(1s) 기다린 **후** |
| 희생자 | undo 가 적은(=롤백 싼) 쪽 | 검사를 수행한 쪽 |
| 에러 | 1213 (SQLState 40001) | 40P01 |
| 희생자 상태 | **트랜잭션 전체 롤백** | 트랜잭션 aborted |
| 마지막 데드락 보기 | `SHOW ENGINE INNODB STATUS` → LATEST DETECTED DEADLOCK | 서버 로그 |

### 자주 만나는 데드락 유형 (`InnoDbDeadlockTest`)

**① 순서 역전** - A: 10→20, B: 20→10. 계좌 이체가 전형.
→ 해결: **락 순서를 전역적으로 고정** (id 오름차순).

**② "없으면 INSERT" 갭 락 데드락** - MySQL RR 특유. 실무에서 정말 자주 본다.
```
A: SELECT ... WHERE id=15 FOR UPDATE   → 없음, X,GAP 20 획득
B: SELECT ... WHERE id=15 FOR UPDATE   → 없음, X,GAP 20 획득 (갭 락끼리 공존!)
A: INSERT id=15  → X,GAP,INSERT_INTENTION 이 B 의 갭 락에 막힘 (WAITING)
B: INSERT id=15  → A 의 갭 락에 막힘 → 사이클 → 1213
```
→ 해결: `INSERT ... ON DUPLICATE KEY UPDATE` / `INSERT IGNORE` 한 문장으로, 혹은 그냥 INSERT 하고 1062(중복키) 처리, 혹은 RC.

**③ S → X 업그레이드** - 둘 다 `FOR SHARE` 로 읽고 둘 다 UPDATE.
FK 자식 INSERT 가 부모 행에 S 락을 거는 것도 같은 모양 (MySQL).
→ 해결: 고칠 거면 처음부터 `FOR UPDATE`.

### 데드락은 "버그" 가 아니다
락을 쓰는 이상 0 으로 만들 수 없다. 원칙은:
1. **빈도를 줄인다** - 락 순서 고정, 트랜잭션 짧게, 인덱스로 락 범위 축소, 필요하면 RC.
2. **나면 재시도한다** - 희생자 트랜잭션은 깨끗하게 롤백됐으므로 처음부터 다시 하면 된다.

---

## 9. Spring 에서 다루기

### 예외 번역
| DB 에러 | Spring 예외 (모두 `ConcurrencyFailureException` 하위) |
|---|---|
| MySQL 1213 데드락 | `CannotAcquireLockException` (실측: `TransferDeadlockTest #1`) |
| MySQL 1205 락 대기 타임아웃 | `PessimisticLockingFailureException` 계열 |
| PG 40001 직렬화 실패 / 40P01 데드락 | `PessimisticLockingFailureException` 계열 |
| `@Version` 충돌 | `ObjectOptimisticLockingFailureException` |

> 구체 타입은 JPA(Hibernate 번역) vs JdbcTemplate(Spring 번역) 경로에 따라 달라질 수 있다.
> 그래서 구체 타입이 아니라 상위 타입으로 잡는다. 직접 확인하려면 `TransferDeadlockTest` 가 출력하는 "희생자 예외" 를 보면 된다.

→ **`ConcurrencyFailureException` 하나로 잡으면** DB 무관하게 "재시도할 만한 충돌" 을 처리할 수 있다.

### 재시도는 반드시 트랜잭션 바깥에서
```java
// RetryingTransfer.java
for (int attempt = 1; ; attempt++) {
    try {
        transferService.transferNaive(...);  // ← @Transactional 메서드. 실패하면 통째로 롤백됨
        return;
    } catch (ConcurrencyFailureException e) {
        if (attempt >= MAX_ATTEMPTS) throw e;
        backoff(attempt);                    // 지터 필수 - 똑같은 간격이면 또 부딪힌다
    }
}
```
`@Transactional` 메서드 **안에서** catch 하면 이미 롤백됐거나 rollback-only 인 트랜잭션에서 계속 일하게 된다.
(spring-retry 의 `@Retryable` 을 쓸 때도 `@Transactional` 보다 바깥 프록시에 있어야 한다.)

실측 (`TransferDeadlockTest #3`): 반대 방향 이체 100건을 8스레드로 동시에 → 데드락 재시도 **111회** 발생, 그래도 전부 성공 + 잔액 보존.
같은 부하를 락 순서 고정(`transferOrdered`)으로 돌리면 데드락 **0회** (`#2`). → 재시도는 안전망, 순서 고정이 근본 해결.

### `@Transactional(isolation = ...)`
- 커넥션의 격리 수준을 바꿨다가 반납 시 복구한다 (DataSourceTransactionManager / JpaTransactionManager 가 처리).
- MySQL 의 기본 RR 을 RC 로 낮추는 팀이 많다: 갭 락 데드락 감소, 대신 Non-Repeatable Read 허용.
  바이너리 로그 포맷은 ROW 여야 한다 (STATEMENT 포맷 + RC 는 복제 불일치 위험).
- `readOnly = true` 는 락/격리와 별개다. MySQL 은 read-only 트랜잭션에 trx_id 를 할당하지 않아 약간 가볍다.

### JPA 의 락 모드
| `@Lock` | MySQL | PostgreSQL |
|---|---|---|
| `PESSIMISTIC_WRITE` | `FOR UPDATE` | `FOR UPDATE` (Hibernate 버전에 따라 `FOR NO KEY UPDATE` - 로그로 확인) |
| `PESSIMISTIC_READ` | `FOR SHARE` | `FOR SHARE` |
| `jakarta.persistence.lock.timeout = 0` | `NOWAIT` | `NOWAIT` |
| `jakarta.persistence.lock.timeout = -2` | `SKIP LOCKED` | `SKIP LOCKED` |

---

## 10. 실무 체크리스트

- [ ] `FOR UPDATE` / `UPDATE` / `DELETE` 의 WHERE 가 **인덱스를 타는가?** (`EXPLAIN`) 안 타면 테이블 락과 같다.
- [ ] 여러 행을 잠글 때 **잠그는 순서가 항상 같은가?** (id 오름차순 등)
- [ ] 트랜잭션 안에 **외부 API 호출 / 사용자 대기** 가 없는가? 락 보유 시간 = 트랜잭션 길이.
- [ ] "읽고 → 계산 → 쓰기" 패턴이 있다면 Lost Update 대책(원자적 UPDATE / FOR UPDATE / @Version)이 있는가?
- [ ] "여러 행을 보고 판단 → 한 행 쓰기" 패턴(Write Skew)이 있다면 대책이 있는가?
- [ ] `ConcurrencyFailureException` 재시도가 **트랜잭션 바깥** 에 있고, 횟수 제한 + 지터가 있는가?
- [ ] MySQL: 1205 를 catch 하고 커밋하는 코드가 없는가? (반쪽 커밋)
- [ ] PG: `idle in transaction` 세션 모니터링 / `idle_in_transaction_session_timeout` 설정이 있는가?
- [ ] 락 대기 타임아웃 설정: MySQL `innodb_lock_wait_timeout`(기본 50초!), PG `lock_timeout`(기본 무제한), `statement_timeout`.
- [ ] 장애 시 볼 곳: MySQL `performance_schema.data_locks`, `data_lock_waits`, `sys.innodb_lock_waits`, `SHOW ENGINE INNODB STATUS` /
      PG `pg_locks`, `pg_blocking_pids()`, `pg_stat_activity`.

---

## 11. 실습 코드 지도

```
lock-mvcc
├── LEARN.md                 ← 지금 이 문서
├── STEPS.md                 ← 터미널 2개로 직접 따라 치는 실습
├── REVIEW.md                ← 1~3단계 요약 + MySQL vs PostgreSQL 비교표
├── quiz/quiz.html           ← 브라우저 퀴즈 (객관식 자동 채점, 서술형 모범답안, 결과 복사)
├── docker-compose.yml       ← STEPS.md 용 MySQL(13306) + PostgreSQL(15432)
└── src
    ├── main/java/com/exam/lockmvcc
    │   ├── lab
    │   │   ├── TxSession.java              세션 = 전용 스레드 + 커넥션. xxxAsync 로 "막혔는지" 관찰
    │   │   ├── Blocking.java               isBlocked() / await() / errorOf()
    │   │   ├── DbError.java                1213, 1205, 3572, 40001, 40P01, 55P03, 25P02 판별
    │   │   ├── MySqlLockInspector.java     data_locks / data_lock_waits / LATEST DETECTED DEADLOCK
    │   │   └── PostgresLockInspector.java  pg_locks / pgrowlocks / pg_blocking_pids
    │   └── account                         Spring 통합 실습: 계좌 이체
    │       ├── TransferService.java        transferNaive(데드락) / transferOrdered(순서 고정)
    │       └── RetryingTransfer.java       트랜잭션 바깥 재시도
    └── test/java/com/exam/lockmvcc
        ├── mysql
        │   ├── InnoDbMvccTest.java         §2, §4  (7개)
        │   ├── InnoDbLockTest.java         §5      (6개)
        │   ├── InnoDbDeadlockTest.java     §8      (5개)
        │   └── InnoDbAnomalyTest.java      §7      (6개)
        ├── postgres
        │   ├── PostgresMvccTest.java       §3      (4개)
        │   ├── PostgresLockTest.java       §6, §8  (4개)
        │   └── PostgresAnomalyTest.java    §7      (4개)
        └── spring
            └── TransferDeadlockTest.java   §9      (3개)
```

### TxSession 사용법 (새 시나리오를 직접 만들어 볼 때)
```java
TxSession a = session("A"), b = session("B");
MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b);  // 트랜잭션 시작 전에!

a.begin(REPEATABLE_READ);
a.query("SELECT * FROM member WHERE id = 20 FOR UPDATE");
locks.print("A 가 잡은 락");                     // data_locks 표 출력

b.begin(REPEATABLE_READ);
var f = b.execAsync("UPDATE member SET name='x' WHERE id = 20");
assertThat(isBlocked(f)).isTrue();              // 700ms 안에 안 끝나면 '막힘'
locks.printWaits("누가 누굴 기다리나");

a.commit();
await(f);                                       // 이제 풀림
```

### 더 해볼 것
- `InnoDbLockTest` 에 `INSERT INTO member VALUES (15, 10, ..)` (age=10, id=15) 를 넣어보기 - idx_age 의 `(10,15)` 는 `(10,10)` 과 `(20,20)` 사이라 막힌다. 갭은 (age, id) **복합 키** 기준이다.
- `InnoDbAnomalyTest` 의 Lost Update 를 `@Version` 엔티티로 다시 짜보기.
- PG 의 `FOR NO KEY UPDATE` vs `FOR UPDATE` 에서 FK 자식 INSERT 가 막히는지 비교.
- `SET GLOBAL innodb_deadlock_detect = OFF` 로 두고 데드락을 내면? → `innodb_lock_wait_timeout` 까지 그냥 기다린다
  (초고동시성 환경에서 감지 비용 때문에 끄는 경우가 있다).
