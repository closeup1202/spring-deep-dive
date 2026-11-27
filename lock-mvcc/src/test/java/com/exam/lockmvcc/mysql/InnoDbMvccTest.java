package com.exam.lockmvcc.mysql;

import static com.exam.lockmvcc.lab.Blocking.await;
import static com.exam.lockmvcc.lab.Blocking.isBlocked;
import static com.exam.lockmvcc.lab.IsolationLevel.READ_COMMITTED;
import static com.exam.lockmvcc.lab.IsolationLevel.READ_UNCOMMITTED;
import static com.exam.lockmvcc.lab.IsolationLevel.REPEATABLE_READ;
import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.lab.TxSession;
import com.exam.lockmvcc.support.MySqlLab;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * InnoDB MVCC - "읽기는 락을 안 잡는다" 가 어떻게 가능한가.
 *
 * <p>InnoDB 는 행을 고치면 <b>이전 값을 undo 로그에 남기고</b>, 행에는 "마지막으로 고친 트랜잭션 ID(DB_TRX_ID)" 와
 * "undo 레코드 포인터(DB_ROLL_PTR)" 를 적는다. 일반 SELECT 는 자신의 Read View 로 봤을 때 보이면 그 값을,
 * 안 보이면 undo 체인을 따라가서 보이는 버전을 만들어 읽는다 (Consistent Read).
 *
 * <p>Read View 생성 시점이 격리 수준의 차이다.
 * <ul>
 *   <li>REPEATABLE READ : 트랜잭션의 <b>첫 일반 SELECT</b> 때 한 번 → 끝날 때까지 재사용</li>
 *   <li>READ COMMITTED  : <b>매 SELECT 마다</b> 새로</li>
 * </ul>
 */
@DisplayName("MySQL InnoDB - MVCC (Consistent Read vs Current Read)")
class InnoDbMvccTest extends MySqlLab {

    private static final String BALANCE = "SELECT balance FROM account WHERE id = 1";
    private static final String SET_BALANCE = "UPDATE account SET balance = ? WHERE id = 1";

    @BeforeEach
    void schema() {
        admin.exec("DROP TABLE IF EXISTS account");
        admin.exec("""
                CREATE TABLE account (
                  id      INT PRIMARY KEY,
                  owner   VARCHAR(20) NOT NULL,
                  balance INT NOT NULL
                ) ENGINE=InnoDB""");
        admin.exec("INSERT INTO account VALUES (1, 'kim', 100), (2, 'lee', 100)");
    }

    @Test
    @DisplayName("1) 쓰는 중인 행도 일반 SELECT 는 안 막힌다 (undo 의 옛 버전을 읽음). 잠금 읽기는 막힌다")
    void readersDoNotBlockWriters() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        a.exec(SET_BALANCE, 200); // id=1 에 X 락, 미커밋

        b.begin(REPEATABLE_READ);
        CompletableFuture<Long> plain = b.numberAsync(BALANCE);
        assertThat(isBlocked(plain)).as("일반 SELECT 는 락을 잡지 않으므로 기다리지 않는다").isFalse();
        assertThat(await(plain)).as("A 가 아직 커밋 안 했으므로 옛 버전").isEqualTo(100);

        CompletableFuture<Long> locking = b.numberAsync(BALANCE + " FOR SHARE");
        assertThat(isBlocked(locking)).as("FOR SHARE 는 S 락이 필요 → A 의 X 락과 충돌").isTrue();

        a.commit();
        assertThat(await(locking))
                .as("잠금 읽기(Current Read)는 스냅샷이 아니라 '최신 커밋 버전' 을 읽는다")
                .isEqualTo(200);
        b.commit();
    }

    @Test
    @DisplayName("2) REPEATABLE READ: 다른 트랜잭션이 커밋해도 내 트랜잭션 안에선 같은 값")
    void repeatableRead_keepsSnapshot() {
        TxSession a = session("A");
        TxSession b = session("B");

        b.begin(REPEATABLE_READ);
        assertThat(b.number(BALANCE)).isEqualTo(100); // ← 여기서 Read View 생성

        a.exec(SET_BALANCE, 200); // autocommit → 즉시 커밋

        assertThat(b.number(BALANCE)).as("Read View 재사용 → 여전히 100").isEqualTo(100);
        b.commit();
        assertThat(b.number(BALANCE)).as("트랜잭션이 끝나면 최신 값").isEqualTo(200);
    }

    @Test
    @DisplayName("3) READ COMMITTED: 같은 트랜잭션에서 두 번 읽은 값이 다르다 (Non-Repeatable Read)")
    void readCommitted_nonRepeatableRead() {
        TxSession a = session("A");
        TxSession b = session("B");

        b.begin(READ_COMMITTED);
        assertThat(b.number(BALANCE)).isEqualTo(100);

        a.exec(SET_BALANCE, 200);

        assertThat(b.number(BALANCE)).as("SELECT 마다 Read View 를 새로 만든다").isEqualTo(200);
        b.commit();
    }

    @Test
    @DisplayName("4) 스냅샷은 BEGIN 이 아니라 '첫 SELECT' 시점. 즉시 찍으려면 WITH CONSISTENT SNAPSHOT")
    void snapshotIsTakenAtFirstRead() {
        TxSession a = session("A");
        TxSession b = session("B");

        // (1) JDBC 의 BEGIN = autocommit=false 일 뿐. 아직 Read View 없음
        b.begin(REPEATABLE_READ);
        a.exec(SET_BALANCE, 200);
        assertThat(b.number(BALANCE)).as("첫 SELECT 시점에 스냅샷 → BEGIN 이후의 커밋이 보인다").isEqualTo(200);
        b.commit();

        // (2) 시작과 동시에 Read View 를 만들고 싶다면
        b.begin(REPEATABLE_READ);
        b.exec("START TRANSACTION WITH CONSISTENT SNAPSHOT");
        a.exec(SET_BALANCE, 300);
        assertThat(b.number(BALANCE)).as("START 시점의 스냅샷").isEqualTo(200);
        b.commit();
    }

    @Test
    @DisplayName("5) 한 트랜잭션 안에서 일반 SELECT 와 FOR UPDATE/UPDATE 가 서로 다른 값을 본다")
    void consistentReadVsCurrentRead() {
        TxSession a = session("A");
        TxSession b = session("B");

        b.begin(REPEATABLE_READ);
        assertThat(b.number(BALANCE)).isEqualTo(100);

        a.exec(SET_BALANCE, 200);

        assertThat(b.number(BALANCE)).as("Consistent Read: 스냅샷").isEqualTo(100);
        assertThat(b.number(BALANCE + " FOR UPDATE")).as("Current Read: 최신 커밋 버전").isEqualTo(200);

        // UPDATE 도 Current Read 다. 스냅샷의 100 이 아니라 최신 200 에 +10
        b.exec("UPDATE account SET balance = balance + 10 WHERE id = 1");
        assertThat(b.number(BALANCE))
                .as("내가 고친 행은 내 버전이 보인다 → 210 (스냅샷 100 이 갑자기 210 으로 '점프')")
                .isEqualTo(210);
        b.commit();

        // 교훈: RR 에서 "SELECT 로 읽은 값 → 애플리케이션에서 계산 → UPDATE SET 값" 을 하면
        //       읽은 값(100)과 실제 행 값(200)이 다를 수 있다 → Lost Update (InnoDbAnomalyTest)
    }

    @Test
    @DisplayName("6) RR 의 '쓰기로 나타나는 팬텀': 안 보이던 행이 UPDATE 한 번에 보이게 된다")
    void phantomAppearsAfterWrite() {
        TxSession a = session("A");
        TxSession b = session("B");
        String count = "SELECT COUNT(*) FROM account WHERE balance >= 100";

        b.begin(REPEATABLE_READ);
        assertThat(b.number(count)).isEqualTo(2);

        a.exec("INSERT INTO account VALUES (3, 'park', 100)"); // 커밋됨

        assertThat(b.number(count)).as("스냅샷이라 새 행은 안 보인다 (일반 SELECT 기준 팬텀 없음)").isEqualTo(2);

        int touched = b.exec("UPDATE account SET owner = UPPER(owner) WHERE balance >= 100");
        assertThat(touched).as("UPDATE 는 Current Read → 스냅샷에 없던 3번 행까지 고친다").isEqualTo(3);

        assertThat(b.number(count)).as("내가 고친 행이 됐으니 이제 보인다 → 팬텀 등장").isEqualTo(3);
        b.commit();
    }

    @Test
    @DisplayName("7) READ UNCOMMITTED: 커밋도 안 된 값을 읽는다 (Dirty Read) - InnoDB 는 진짜로 허용")
    void readUncommitted_dirtyRead() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        a.exec(SET_BALANCE, 999);

        b.begin(READ_UNCOMMITTED);
        assertThat(b.number(BALANCE)).as("undo 를 안 보고 행의 현재 값을 그대로 읽음").isEqualTo(999);

        a.rollback();
        assertThat(b.number(BALANCE)).as("존재한 적 없는 값을 읽었던 것").isEqualTo(100);
        b.commit();
    }
}
