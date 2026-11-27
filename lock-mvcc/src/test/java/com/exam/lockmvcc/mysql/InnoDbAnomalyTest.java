package com.exam.lockmvcc.mysql;

import static com.exam.lockmvcc.lab.Blocking.await;
import static com.exam.lockmvcc.lab.Blocking.isBlocked;
import static com.exam.lockmvcc.lab.IsolationLevel.REPEATABLE_READ;
import static com.exam.lockmvcc.lab.IsolationLevel.SERIALIZABLE;
import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.lab.TxSession;
import com.exam.lockmvcc.support.MySqlLab;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * MVCC 만으로는 못 막는 이상 현상: Lost Update, Write Skew.
 *
 * <p>공통 원인: "스냅샷에서 읽은 값" 을 근거로 "최신 행" 에 쓴다.
 * MySQL RR 은 이 상황을 <b>감지하지 않는다</b> (PostgreSQL RR 은 감지 → PostgresAnomalyTest 와 비교).
 */
@DisplayName("MySQL InnoDB - Lost Update / Write Skew")
class InnoDbAnomalyTest extends MySqlLab {

    private static final String BALANCE = "SELECT balance FROM account WHERE id = 1";
    private static final String ON_CALL = "SELECT COUNT(*) FROM doctor WHERE on_call = 1";

    @BeforeEach
    void schema() {
        admin.exec("DROP TABLE IF EXISTS account");
        admin.exec("CREATE TABLE account (id INT PRIMARY KEY, balance INT NOT NULL) ENGINE=InnoDB");
        admin.exec("INSERT INTO account VALUES (1, 100)");

        // 규칙: 당직 의사는 최소 1명 있어야 한다 (DB 제약으로 표현 불가능한 '여러 행에 걸친' 규칙)
        admin.exec("DROP TABLE IF EXISTS doctor");
        admin.exec("CREATE TABLE doctor (name VARCHAR(20) PRIMARY KEY, on_call TINYINT NOT NULL) ENGINE=InnoDB");
        admin.exec("INSERT INTO doctor VALUES ('alice', 1), ('bob', 1)");
    }

    // ================================================================ Lost Update

    @Test
    @DisplayName("1) Lost Update: RR 인데도 A 의 출금(-30)이 사라진다 - 에러 하나 없이")
    void lostUpdate_isNotDetected() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        long aSaw = a.number(BALANCE); // 100
        long bSaw = b.number(BALANCE); // 100

        a.exec("UPDATE account SET balance = ? WHERE id = 1", aSaw - 30);
        a.commit();

        b.exec("UPDATE account SET balance = ? WHERE id = 1", bSaw - 50); // 100-50, A 의 결과(70)를 모름
        b.commit();

        assertThat(admin.number(BALANCE)).as("기대값 20, 실제 50 → A 의 -30 이 증발").isEqualTo(50);
    }

    @Test
    @DisplayName("1-fix-a) 원자적 UPDATE (SET balance = balance - ?) - UPDATE 는 Current Read 라 최신 값 기준")
    void lostUpdate_fixedByAtomicUpdate() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        a.exec("UPDATE account SET balance = balance - 30 WHERE id = 1");
        CompletableFuture<Integer> bUpdate = b.execAsync("UPDATE account SET balance = balance - 50 WHERE id = 1");
        assertThat(isBlocked(bUpdate)).as("A 의 X 락 대기").isTrue();

        a.commit();
        await(bUpdate); // A 커밋 후 최신 버전(70)을 다시 읽어서 -50
        b.commit();

        assertThat(admin.number(BALANCE)).isEqualTo(20);
    }

    @Test
    @DisplayName("1-fix-b) SELECT ... FOR UPDATE 로 읽기부터 잠근다 (비관적 락)")
    void lostUpdate_fixedBySelectForUpdate() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        long aSaw = a.number(BALANCE + " FOR UPDATE");

        CompletableFuture<Long> bRead = b.numberAsync(BALANCE + " FOR UPDATE");
        assertThat(isBlocked(bRead)).as("읽기 단계에서 이미 줄을 선다").isTrue();

        a.exec("UPDATE account SET balance = ? WHERE id = 1", aSaw - 30);
        a.commit();

        long bSaw = await(bRead);
        assertThat(bSaw).as("Current Read → A 가 커밋한 70").isEqualTo(70);
        b.exec("UPDATE account SET balance = ? WHERE id = 1", bSaw - 50);
        b.commit();

        assertThat(admin.number(BALANCE)).isEqualTo(20);
        // 3번째 해결책은 낙관적 락(@Version): UPDATE ... SET version=v+1 WHERE id=? AND version=v → 0건이면 충돌.
        // 그건 기존 lock 모듈(OptimisticLockStockService)에서 다룬다.
    }

    // ================================================================ Write Skew

    @Test
    @DisplayName("2) Write Skew: 서로 '다른 행' 을 고쳐서 락 충돌도 없이 규칙(당직 ≥ 1)이 깨진다")
    void writeSkew_inRepeatableRead() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        assertThat(a.number(ON_CALL)).isEqualTo(2); // "2명이니 나 빠져도 되겠다"
        assertThat(b.number(ON_CALL)).isEqualTo(2); // "2명이니 나 빠져도 되겠다"

        a.exec("UPDATE doctor SET on_call = 0 WHERE name = 'alice'");
        b.exec("UPDATE doctor SET on_call = 0 WHERE name = 'bob'"); // 다른 행 → 안 막힘
        a.commit();
        b.commit();

        assertThat(admin.number(ON_CALL)).as("당직 0명!").isZero();
    }

    @Test
    @DisplayName("2-a) SERIALIZABLE: 일반 SELECT 가 FOR SHARE 가 되어 → S 락 교착 → 한쪽 1213")
    void writeSkew_serializable_turnsIntoDeadlock() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(SERIALIZABLE);
        b.begin(SERIALIZABLE);
        a.number(ON_CALL); // 실제로는 SELECT ... FOR SHARE → 스캔한 모든 행에 S 락
        b.number(ON_CALL);

        CompletableFuture<Integer> aOff = a.execAsync("UPDATE doctor SET on_call = 0 WHERE name = 'alice'");
        assertThat(isBlocked(aOff)).as("alice 에 B 의 S 락").isTrue();
        CompletableFuture<Integer> bOff = b.execAsync("UPDATE doctor SET on_call = 0 WHERE name = 'bob'");

        InnoDbDeadlockTest.Winner w = InnoDbDeadlockTest.exactlyOneDeadlockVictim(a, aOff, b, bOff);
        w.winner().commit();
        w.loser().rollback();

        assertThat(admin.number(ON_CALL)).as("규칙 유지. 희생자는 재시도하면 '1명뿐이라 못 빠짐' 을 보게 된다").isEqualTo(1);
    }

    @Test
    @DisplayName("2-b) RR + FOR UPDATE: 판단 근거가 되는 행들을 직접 잠근다 (실무 해법)")
    void writeSkew_fixedBySelectForUpdate() {
        TxSession a = session("A");
        TxSession b = session("B");
        String lockingCount = ON_CALL + " FOR UPDATE";

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        assertThat(a.number(lockingCount)).isEqualTo(2);

        CompletableFuture<Long> bCount = b.numberAsync(lockingCount);
        assertThat(isBlocked(bCount)).isTrue();

        a.exec("UPDATE doctor SET on_call = 0 WHERE name = 'alice'");
        a.commit();

        assertThat(await(bCount)).as("B 는 A 커밋 후의 최신 상태(1명)를 본다 → 빠지지 않는다").isEqualTo(1);
        b.rollback();

        assertThat(admin.number(ON_CALL)).isEqualTo(1);
        // 잠글 행이 '아직 없는' 경우(예: 회의실 예약 중복)는 FOR UPDATE 로 못 막는다(PG) - MySQL RR 은 갭 락이
        // 막아주지만, 일반적인 해법은 '잠글 대상 행을 만들기'(materializing conflict) 또는 유니크 제약이다.
    }
}
