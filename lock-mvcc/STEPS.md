# 직접 쳐보는 실습 (터미널 2~3개)

자동화 테스트(`./gradlew :lock-mvcc:test`)가 이 내용을 전부 검증하지만, **한 번은 손으로** 해보는 걸 권한다.
B 창이 실제로 멈추는 걸 보는 경험은 로그로 보는 것과 다르다.

## 0. 준비

```bash
docker compose -f lock-mvcc/docker-compose.yml up -d

# MySQL 창 (A, B, 그리고 모니터링용 M 을 각각 다른 터미널에서)
docker exec -it lock-mvcc-mysql mysql -uroot -proot lab

# PostgreSQL 창
docker exec -it lock-mvcc-postgres psql -U lab lab
```

MySQL 프롬프트에서 누가 누군지 헷갈리면: `prompt A> ` / `prompt B> ` 를 먼저 입력.
PostgreSQL 은 `\set PROMPT1 'A> '`.

---

## STEP 1. MySQL - 읽기는 안 막힌다, 잠금 읽기는 막힌다 (LEARN §1, §4)

```sql
-- M (한 번만)
DROP TABLE IF EXISTS account;
CREATE TABLE account (id INT PRIMARY KEY, balance INT NOT NULL);
INSERT INTO account VALUES (1, 100), (2, 100);
```

| 순서 | A | B |
|---|---|---|
| 1 | `BEGIN;` | |
| 2 | `UPDATE account SET balance = 200 WHERE id = 1;` | |
| 3 | | `BEGIN;` |
| 4 | | `SELECT balance FROM account WHERE id = 1;` → **100, 즉시** |
| 5 | | `SELECT balance FROM account WHERE id = 1 FOR SHARE;` → **멈춤** |
| 6 | `COMMIT;` | → **200** 이 나오며 풀림 |
| 7 | | `SELECT balance FROM account WHERE id = 1;` → **100** (!) |
| 8 | | `COMMIT;` |

7번이 핵심. 방금 FOR SHARE 로 200 을 봤는데 일반 SELECT 는 여전히 100. 4번에서 만들어진 스냅샷(Read View) 때문이다.

---

## STEP 2. MySQL - 락을 눈으로 보기 (LEARN §5)

```sql
-- M
DROP TABLE IF EXISTS member;
CREATE TABLE member (id INT PRIMARY KEY, age INT NOT NULL, name VARCHAR(20) NOT NULL, KEY idx_age (age));
INSERT INTO member VALUES (10,10,'kim'), (20,20,'lee'), (30,30,'park');
```

모니터링 쿼리 (M 창에서 매 단계마다 실행):
```sql
SELECT THREAD_ID, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
  FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = 'lab';
```

A 에서 아래를 하나씩 해보고 (`BEGIN; <쿼리>;` → M 에서 조회 → `ROLLBACK;`) 결과를 LEARN.md §5 의 표와 비교:

```sql
SELECT * FROM member WHERE id = 20 FOR UPDATE;               -- X,REC_NOT_GAP 20
SELECT * FROM member WHERE id = 15 FOR UPDATE;               -- X,GAP 20
SELECT * FROM member WHERE id > 10 AND id < 25 FOR UPDATE;   -- X 20, X,GAP 30
SELECT * FROM member WHERE age = 20 FOR UPDATE;              -- idx_age X / X,GAP + PRIMARY
SELECT * FROM member WHERE name = 'lee' FOR UPDATE;          -- 전부 + supremum
```

마지막 것을 RC 로:
```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
BEGIN; SELECT * FROM member WHERE name = 'lee' FOR UPDATE;   -- M 에서 확인: 20 하나뿐
ROLLBACK;
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
```

**과제**: `WHERE age = 20 FOR UPDATE` 상태에서 B 가 `INSERT INTO member VALUES (15, 10, 'x');` 를 하면 막힐까? (age=10 인데?)
→ 막힌다. idx_age 의 엔트리는 `(10, 15)` 이고, 이는 `(10,10)` 과 `(20,20)` 사이 갭이다. 갭은 **(인덱스 값, PK) 순서** 로 정해진다.
`INSERT INTO member VALUES (5, 10, 'x');` 는? → `(10,5)` 는 `(10,10)` 앞이라 안 막힌다.

---

## STEP 3. MySQL - 데드락 만들기 (LEARN §8)

**갭 락 데드락** ("없으면 INSERT")

| 순서 | A | B |
|---|---|---|
| 1 | `BEGIN;` | `BEGIN;` |
| 2 | `SELECT * FROM member WHERE id = 15 FOR UPDATE;` → Empty | |
| 3 | | `SELECT * FROM member WHERE id = 15 FOR UPDATE;` → Empty (**안 막힘**) |
| 4 | `INSERT INTO member VALUES (15, 15, 'A');` → **멈춤** | |
| 5 | | `INSERT INTO member VALUES (15, 15, 'B');` → `ERROR 1213 Deadlock found` |
| 6 | → 풀림, 성공 | |
| 7 | `COMMIT;` | `ROLLBACK;` |

```sql
-- M
SHOW ENGINE INNODB STATUS\G      -- LATEST DETECTED DEADLOCK 섹션
```
`docker logs lock-mvcc-mysql` 에도 남는다 (innodb_print_all_deadlocks=ON).

**락 대기 타임아웃은 문장만 롤백**

| 순서 | A | B |
|---|---|---|
| 1 | `BEGIN; UPDATE member SET name='A' WHERE id = 10;` | |
| 2 | | `SET SESSION innodb_lock_wait_timeout = 3; BEGIN;` |
| 3 | | `UPDATE member SET name='B' WHERE id = 20;` → OK |
| 4 | | `UPDATE member SET name='B' WHERE id = 10;` → 3초 후 `ERROR 1205` |
| 5 | | `SELECT name FROM member WHERE id = 20;` → **'B'** (트랜잭션 살아있음!) |
| 6 | `ROLLBACK;` | `ROLLBACK;` |

---

## STEP 4. MySQL - Lost Update (LEARN §7)

```sql
-- M
UPDATE account SET balance = 100 WHERE id = 1;
```

| 순서 | A | B |
|---|---|---|
| 1 | `BEGIN; SELECT balance FROM account WHERE id=1;` → 100 | `BEGIN; SELECT balance FROM account WHERE id=1;` → 100 |
| 2 | `UPDATE account SET balance = 70 WHERE id=1; COMMIT;` | |
| 3 | | `UPDATE account SET balance = 50 WHERE id=1; COMMIT;` → **에러 없음** |
| 4 | `SELECT balance FROM account WHERE id=1;` → 50 (기대 20) | |

같은 것을 STEP 7 에서 PostgreSQL RR 로 해보고 비교하자.

---

## STEP 5. PostgreSQL - 튜플 버전 보기 (LEARN §3)

```sql
CREATE EXTENSION IF NOT EXISTS pageinspect;
DROP TABLE IF EXISTS account;
CREATE TABLE account (id INT PRIMARY KEY, balance INT NOT NULL) WITH (autovacuum_enabled = off);
INSERT INTO account VALUES (1, 100), (2, 100);

SELECT ctid, xmin, xmax, * FROM account;
UPDATE account SET balance = 200 WHERE id = 1;
SELECT ctid, xmin, xmax, * FROM account;          -- id=1 의 ctid 가 (0,1) → (0,3)

SELECT lp, lp_flags, t_xmin, t_xmax, t_ctid FROM heap_page_items(get_raw_page('account', 0));
-- 튜플 3개. lp=1 은 옛 버전 (t_xmax = UPDATE 한 xid, t_ctid = (0,3))

VACUUM account;
SELECT lp, lp_flags, t_xmin, t_xmax, t_ctid FROM heap_page_items(get_raw_page('account', 0));
-- lp=1 이 lp_flags=2 (redirect) 로 바뀌고 데이터 없음
```

**긴 트랜잭션이 VACUUM 을 막는 것 보기**

| 순서 | A | B |
|---|---|---|
| 1 | `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT * FROM account;` | |
| 2 | | `UPDATE account SET balance = 300 WHERE id = 1; VACUUM VERBOSE account;` → `tuples: ... 1 are dead but not yet removable` |
| 3 | `COMMIT;` | |
| 4 | | `VACUUM VERBOSE account;` → 이번엔 제거됨 |

---

## STEP 6. PostgreSQL - 행 락은 어디에? (LEARN §6)

```sql
CREATE EXTENSION IF NOT EXISTS pgrowlocks;
```

| 순서 | A | B | M |
|---|---|---|---|
| 1 | `BEGIN; SELECT pg_backend_pid(); SELECT * FROM account WHERE id=1 FOR UPDATE;` | | |
| 2 | | | `SELECT pid, locktype, mode, granted, relation::regclass, transactionid FROM pg_locks WHERE pid <> pg_backend_pid();` → 행 정보 없음 |
| 3 | | | `SELECT * FROM pgrowlocks('account');` → 여기 있다 |
| 4 | | `UPDATE account SET balance=0 WHERE id=1;` → 멈춤 | |
| 5 | | | 2번 쿼리 다시 → B 가 A 의 `transactionid` 를 `ShareLock`, `granted=f` 로 기다림 |
| 6 | | | `SELECT pid, pg_blocking_pids(pid), wait_event_type, state, query FROM pg_stat_activity WHERE datname='lab';` |
| 7 | `COMMIT;` | → 풀림 | |

---

## STEP 7. PostgreSQL - Lost Update 는 막고, Write Skew 는 못 막는 RR (LEARN §7)

```sql
UPDATE account SET balance = 100 WHERE id = 1;
CREATE TABLE IF NOT EXISTS doctor (name TEXT PRIMARY KEY, on_call BOOLEAN NOT NULL);
TRUNCATE doctor; INSERT INTO doctor VALUES ('alice', true), ('bob', true);
```

**Lost Update → 40001**

| 순서 | A | B |
|---|---|---|
| 1 | `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT balance FROM account WHERE id=1;` | `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT balance FROM account WHERE id=1;` |
| 2 | `UPDATE account SET balance = 70 WHERE id=1;` | |
| 3 | | `UPDATE account SET balance = 50 WHERE id=1;` → 멈춤 |
| 4 | `COMMIT;` | → `ERROR: could not serialize access due to concurrent update` |
| 5 | | `ROLLBACK;` → 처음부터 다시 하면 70 을 보게 된다 |

(같은 걸 `READ COMMITTED` 로 하면 4번에서 B 가 그냥 성공하고 50 이 된다 - MySQL RR 과 같은 결과)

**Write Skew - RR 은 통과, SERIALIZABLE 은 거부**

| 순서 | A | B |
|---|---|---|
| 1 | `BEGIN ISOLATION LEVEL SERIALIZABLE;` | `BEGIN ISOLATION LEVEL SERIALIZABLE;` |
| 2 | `SELECT count(*) FROM doctor WHERE on_call;` → 2 | `SELECT count(*) FROM doctor WHERE on_call;` → 2 |
| 3 | `UPDATE doctor SET on_call=false WHERE name='alice';` | `UPDATE doctor SET on_call=false WHERE name='bob';` (**안 막힘**) |
| 4 | `COMMIT;` → OK | `COMMIT;` → `ERROR: could not serialize access due to read/write dependencies among transactions` |

`REPEATABLE READ` 로 바꿔서 다시 하면 둘 다 커밋되고 당직이 0명이 된다.

---

## 정리

```bash
docker compose -f lock-mvcc/docker-compose.yml down -v
```

| 확인한 것 | MySQL | PostgreSQL |
|---|---|---|
| 일반 SELECT 가 쓰기에 막히나 | 아니오 | 아니오 |
| 옛 버전은 어디에 | undo log | 같은 테이블 (heap) |
| 갭 락 | 있음 (RR) | 없음 |
| 행 락은 어디에 | 메모리 락 구조체 (`data_locks`) | 튜플 헤더 xmax (`pgrowlocks`) |
| 데드락 감지 | 즉시 | deadlock_timeout 후 |
| 락 타임아웃 후 트랜잭션 | 살아있음 (문장만 롤백) | 전체 aborted |
| RR 에서 Lost Update | **발생** | 40001 |
| RR 에서 Write Skew | 발생 | 발생 |
| SERIALIZABLE 방식 | 락 (S 락 → 데드락) | SSI (추적 → 40001) |
