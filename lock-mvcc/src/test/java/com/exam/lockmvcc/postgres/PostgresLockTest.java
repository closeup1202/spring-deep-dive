package com.exam.lockmvcc.postgres;

import static com.exam.lockmvcc.lab.Blocking.await;
import static com.exam.lockmvcc.lab.Blocking.errorOf;
import static com.exam.lockmvcc.lab.Blocking.isBlocked;
import static com.exam.lockmvcc.lab.IsolationLevel.READ_COMMITTED;
import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.lab.DbError;
import com.exam.lockmvcc.lab.PostgresLockInspector;
import com.exam.lockmvcc.lab.Rows;
import com.exam.lockmvcc.lab.TxSession;
import com.exam.lockmvcc.support.PostgresLab;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

@DisplayName("PostgreSQL - 행 락의 정체 / 데드락 / lock_timeout")
class PostgresLockTest extends PostgresLab {

    @BeforeEach
    void schema() {
        admin.exec("DROP TABLE IF EXISTS account");
        admin.exec("CREATE TABLE account (id INT PRIMARY KEY, balance INT NOT NULL)");
        admin.exec("INSERT INTO account VALUES (1, 100), (2, 100)");
    }

    @Test
    @DisplayName("1) 행 락은 pg_locks 에 없다 - 튜플의 xmax 에 있다. 기다리는 쪽은 '상대 xid' 를 기다린다")
    void rowLockLivesInTupleHeader() {
        TxSession a = session("A");
        TxSession b = session("B");
        PostgresLockInspector locks = PostgresLockInspector.watching(admin, a, b);

        a.begin(READ_COMMITTED);
        a.query("SELECT * FROM account WHERE id = 1 FOR UPDATE");
        String aXid = locks.xidOf(a);
        locks.print("A: id=1 FOR UPDATE");

        assertThat(locks.locksOf(a))
                .as("테이블 RowShareLock + 자기 xid 에 대한 ExclusiveLock 뿐. 'id=1' 이라는 정보는 어디에도 없다")
                .anyMatch(r -> r.get("locktype").equals("relation") && r.get("mode").equals("RowShareLock"))
                .anyMatch(r -> r.get("locktype").equals("transactionid") && r.get("xid").equals(aXid))
                .noneMatch(r -> r.get("locktype").equals("tuple"));

        List<Map<String, Object>> rowLocks = locks.rowLocks("account");
        Rows.print("pgrowlocks('account') - 힙을 스캔해서 xmax 로 잠긴 행을 찾음", rowLocks);
        assertThat(rowLocks).singleElement()
                .satisfies(r -> assertThat(r.get("locker_xid")).isEqualTo(aXid))
                .satisfies(r -> assertThat(String.valueOf(r.get("modes"))).contains("For Update"));

        CompletableFuture<Integer> bUpdate = b.execAsync("UPDATE account SET balance = 0 WHERE id = 1");
        assertThat(isBlocked(bUpdate)).isTrue();
        locks.print("B 가 id=1 대기 중");

        assertThat(locks.locksOf(b))
                .as("B 는 A 의 트랜잭션 ID 에 대한 ShareLock 을 '못 받은' 상태 = A 가 끝나길 기다림")
                .anyMatch(r -> r.get("locktype").equals("transactionid")
                        && r.get("xid").equals(aXid)
                        && Boolean.FALSE.equals(r.get("granted")));
        assertThat(locks.blockedBy(b)).containsExactly("A");

        a.commit();
        assertThat(await(bUpdate)).isEqualTo(1);
    }

    @Test
    @DisplayName("2) 데드락: deadlock_timeout(기본 1초) 동안 기다린 뒤에야 검사 → 한쪽 40P01")
    void deadlockDetectedAfterTimeout() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(READ_COMMITTED);
        b.begin(READ_COMMITTED);
        a.exec("UPDATE account SET balance = balance - 10 WHERE id = 1");
        b.exec("UPDATE account SET balance = balance - 10 WHERE id = 2");

        long start = System.nanoTime(); // A 가 기다리기 시작한 시점부터 deadlock_timeout 타이머가 돈다
        CompletableFuture<Integer> aWaits = a.execAsync("UPDATE account SET balance = balance + 10 WHERE id = 2");
        assertThat(isBlocked(aWaits)).isTrue();
        CompletableFuture<Integer> bCloses = b.execAsync("UPDATE account SET balance = balance + 10 WHERE id = 1");

        DbError ea = errorOf(aWaits);
        DbError eb = errorOf(bCloses);
        long waitedMs = (System.nanoTime() - start) / 1_000_000;

        assertThat(ea == null ^ eb == null).as("정확히 한 쪽만 실패").isTrue();
        DbError error = ea != null ? ea : eb;
        assertThat(error.isPgDeadlock()).as(error.summary()).isTrue();
        System.out.println("※ 데드락 희생자: " + error.session() + " (A 가 기다리기 시작하고 " + waitedMs + "ms 후 감지)");
        assertThat(waitedMs)
                .as("InnoDB 는 대기 시작 즉시 검사하지만 PG 는 '일단 기다려보고' 검사한다 (검사 비용 절약)")
                .isGreaterThanOrEqualTo(1000);

        TxSession winner = ea == null ? a : b;
        TxSession loser = ea == null ? b : a;
        winner.commit();
        loser.rollback();
        assertThat(admin.number("SELECT SUM(balance) FROM account")).isEqualTo(200);
    }

    @Test
    @DisplayName("3) PG 는 에러 하나면 트랜잭션 전체가 망가진다(25P02) - MySQL 1205 와 정반대")
    void anyErrorAbortsWholeTransaction() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(READ_COMMITTED);
        a.exec("UPDATE account SET balance = 0 WHERE id = 1");

        b.begin(READ_COMMITTED);
        b.exec("SET LOCAL lock_timeout = '500ms'"); // 이 트랜잭션에서만
        b.exec("UPDATE account SET balance = 999 WHERE id = 2");

        DbError timeout = errorOf(b.execAsync("UPDATE account SET balance = 999 WHERE id = 1"));
        assertThat(timeout).isNotNull();
        assertThat(timeout.isPgLockNotAvailable()).as(timeout.summary()).isTrue();

        DbError aborted = errorOf(b.queryAsync("SELECT 1"));
        assertThat(aborted).isNotNull();
        assertThat(aborted.isPgTransactionAborted())
                .as("current transaction is aborted, commands ignored until end of transaction block")
                .isTrue();

        b.rollback();
        a.rollback();
        assertThat(admin.number("SELECT balance FROM account WHERE id = 2")).as("앞선 UPDATE 도 무효").isEqualTo(100);
        // 트랜잭션 중 일부 실패를 허용하고 싶다면 SAVEPOINT 를 써야 한다.
        // (JDBC 드라이버의 autosave=conservative 옵션이 문장마다 savepoint 를 자동으로 건다)
    }

    @Test
    @DisplayName("4) FOR UPDATE SKIP LOCKED - 여러 워커가 같은 큐 테이블에서 겹치지 않게 일감 가져가기")
    void skipLockedWorkQueue() {
        TxSession w1 = session("W1");
        TxSession w2 = session("W2");
        String take = "SELECT id FROM account ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED";

        w1.begin(READ_COMMITTED);
        w2.begin(READ_COMMITTED);
        assertThat(w1.scalar(take)).isEqualTo(1);
        assertThat(w2.scalar(take)).as("1 은 W1 이 잡고 있으니 건너뜀").isEqualTo(2);

        DbError nowait = errorOf(w2.queryAsync("SELECT * FROM account WHERE id = 1 FOR UPDATE NOWAIT"));
        assertThat(nowait).isNotNull();
        assertThat(nowait.isPgLockNotAvailable()).isTrue();

        w1.rollback();
        w2.rollback();
    }
}
