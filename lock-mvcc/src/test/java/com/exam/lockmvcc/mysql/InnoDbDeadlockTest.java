package com.exam.lockmvcc.mysql;

import static com.exam.lockmvcc.lab.Blocking.errorOf;
import static com.exam.lockmvcc.lab.Blocking.isBlocked;
import static com.exam.lockmvcc.lab.IsolationLevel.REPEATABLE_READ;
import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.lab.DbError;
import com.exam.lockmvcc.lab.MySqlLockInspector;
import com.exam.lockmvcc.lab.TxSession;
import com.exam.lockmvcc.support.MySqlLab;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * 데드락과 락 대기 다루기.
 *
 * <p>InnoDB 는 락을 기다리기 시작할 때마다 wait-for 그래프를 검사해서(innodb_deadlock_detect=ON)
 * 사이클이 생기면 <b>즉시</b> 한쪽을 희생자로 골라 트랜잭션 전체를 롤백한다 (에러 1213).
 * 누가 희생될지는 "undo 양이 적은 쪽" 이라 테스트에서는 결과만 검증한다: 정확히 한 쪽만 실패.
 */
@DisplayName("MySQL InnoDB - 데드락 / 락 대기 타임아웃 / NOWAIT·SKIP LOCKED")
class InnoDbDeadlockTest extends MySqlLab {

    @BeforeEach
    void schema() {
        admin.exec("DROP TABLE IF EXISTS member");
        admin.exec("""
                CREATE TABLE member (
                  id   INT PRIMARY KEY,
                  name VARCHAR(20) NOT NULL
                ) ENGINE=InnoDB""");
        admin.exec("INSERT INTO member VALUES (10, 'kim'), (20, 'lee'), (30, 'park')");
    }

    @Test
    @DisplayName("1) 고전 데드락: A(10→20), B(20→10) 순서로 잠그면 한쪽이 1213 으로 롤백된다")
    void classicDeadlock() {
        TxSession a = session("A");
        TxSession b = session("B");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b);

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        a.exec("UPDATE member SET name = 'A' WHERE id = 10");
        b.exec("UPDATE member SET name = 'B' WHERE id = 20");

        CompletableFuture<Integer> aWaits = a.execAsync("UPDATE member SET name = 'A' WHERE id = 20");
        assertThat(isBlocked(aWaits)).isTrue();
        CompletableFuture<Integer> bCloses = b.execAsync("UPDATE member SET name = 'B' WHERE id = 10"); // 사이클 완성

        Winner w = exactlyOneDeadlockVictim(a, aWaits, b, bCloses);
        System.out.println(locks.latestDeadlock());

        w.winner().commit();
        w.loser().rollback(); // 이미 InnoDB 가 롤백했다. JDBC 상태만 정리
        String expected = w.winner() == a ? "A" : "B";
        assertThat(admin.query("SELECT name FROM member WHERE id IN (10, 20)"))
                .as("승자의 변경만 남는다. 희생자의 첫 UPDATE 도 함께 롤백됨")
                .allMatch(r -> r.get("name").equals(expected));
    }

    @Test
    @DisplayName("2) '없으면 INSERT' 패턴의 함정: 갭 락 둘 + INSERT 둘 = 데드락")
    void selectForUpdateThenInsert_gapDeadlock() {
        TxSession a = session("A");
        TxSession b = session("B");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b);

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        // "15번 있나? 없으면 만들자" 를 둘이 동시에
        assertThat(a.query("SELECT * FROM member WHERE id = 15 FOR UPDATE")).isEmpty();
        assertThat(b.query("SELECT * FROM member WHERE id = 15 FOR UPDATE")).isEmpty(); // 갭 락끼리는 안 막힘
        locks.print("A, B 둘 다 (10,20) 갭 락 보유");

        CompletableFuture<Integer> aInsert = a.execAsync("INSERT INTO member VALUES (15, 'A')");
        assertThat(isBlocked(aInsert)).as("A 의 INSERT_INTENTION 이 B 의 갭 락에 막힘").isTrue();
        locks.print("A 의 INSERT 대기");
        CompletableFuture<Integer> bInsert = b.execAsync("INSERT INTO member VALUES (15, 'B')");

        Winner w = exactlyOneDeadlockVictim(a, aInsert, b, bInsert);
        System.out.println(locks.latestDeadlock());
        w.winner().commit();
        w.loser().rollback();
        // 해결책: INSERT ... ON DUPLICATE KEY UPDATE / INSERT IGNORE 로 한 문장에 처리하거나,
        //         그냥 INSERT 하고 중복키 예외(1062)를 잡거나, READ COMMITTED 로 갭 락을 없앤다.
    }

    @Test
    @DisplayName("3) S 락 업그레이드 데드락: 둘 다 FOR SHARE 로 읽고 둘 다 UPDATE")
    void sharedLockUpgradeDeadlock() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        a.query("SELECT * FROM member WHERE id = 10 FOR SHARE");
        b.query("SELECT * FROM member WHERE id = 10 FOR SHARE"); // S + S 공존

        CompletableFuture<Integer> aUp = a.execAsync("UPDATE member SET name = 'A' WHERE id = 10"); // X 필요 → B 의 S 대기
        assertThat(isBlocked(aUp)).isTrue();
        CompletableFuture<Integer> bUp = b.execAsync("UPDATE member SET name = 'B' WHERE id = 10"); // X 필요 → A 의 S 대기

        Winner w = exactlyOneDeadlockVictim(a, aUp, b, bUp);
        w.winner().commit();
        w.loser().rollback();
        // FK 가 있는 자식 테이블 INSERT 도 부모 행에 S 락을 건다 → 부모 UPDATE 와 섞이면 같은 모양의 데드락.
        // "나중에 고칠 거면 처음부터 FOR UPDATE 로 읽어라".
    }

    @Test
    @DisplayName("4) 락 대기 타임아웃(1205)은 '문장'만 롤백한다 - 트랜잭션은 살아있다!")
    void lockWaitTimeout_rollsBackStatementOnly() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        a.exec("UPDATE member SET name = 'A' WHERE id = 10");

        b.exec("SET SESSION innodb_lock_wait_timeout = 1");
        b.begin(REPEATABLE_READ);
        b.exec("UPDATE member SET name = 'B' WHERE id = 20"); // 성공

        DbError timeout = errorOf(b.execAsync("UPDATE member SET name = 'B' WHERE id = 10"));
        assertThat(timeout).isNotNull();
        assertThat(timeout.isMySqlLockWaitTimeout()).isTrue();

        assertThat(b.scalar("SELECT name FROM member WHERE id = 20"))
                .as("innodb_rollback_on_timeout=OFF(기본) → 앞선 UPDATE 는 그대로. 여기서 commit 하면 '반쪽 트랜잭션' 이 커밋된다")
                .isEqualTo("B");

        b.rollback(); // 앱에서는 반드시 트랜잭션 전체를 롤백해야 한다 (Spring @Transactional 은 예외 시 자동)
        a.rollback();
    }

    @Test
    @DisplayName("5) NOWAIT 는 즉시 실패(3572), SKIP LOCKED 는 잠긴 행을 건너뛴다 (작업 큐 패턴)")
    void nowaitAndSkipLocked() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        a.query("SELECT * FROM member WHERE id = 10 FOR UPDATE");

        b.begin(REPEATABLE_READ);
        DbError nowait = errorOf(b.queryAsync("SELECT * FROM member WHERE id = 10 FOR UPDATE NOWAIT"));
        assertThat(nowait).isNotNull();
        assertThat(nowait.isMySqlNowait()).isTrue();

        Object next = b.scalar("SELECT id FROM member ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED");
        assertThat(next).as("10 은 A 가 처리 중 → 다음 작업 20 을 가져감").isEqualTo(20);

        b.rollback();
        a.rollback();
    }

    // ---------------------------------------------------------------------------------------

    record Winner(TxSession winner, TxSession loser, DbError error) {
    }

    static Winner exactlyOneDeadlockVictim(TxSession a, CompletableFuture<?> fa, TxSession b, CompletableFuture<?> fb) {
        DbError ea = errorOf(fa);
        DbError eb = errorOf(fb);
        assertThat(ea == null ^ eb == null).as("정확히 한 쪽만 실패해야 한다 (A=%s, B=%s)", ea, eb).isTrue();
        DbError error = ea != null ? ea : eb;
        assertThat(error.isMySqlDeadlock()).as(error.summary()).isTrue();
        System.out.println("※ 데드락 희생자: " + error.session() + " → " + error.summary());
        return ea == null ? new Winner(a, b, error) : new Winner(b, a, error);
    }
}
