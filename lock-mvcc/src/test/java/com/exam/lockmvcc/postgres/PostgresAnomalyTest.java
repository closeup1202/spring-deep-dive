package com.exam.lockmvcc.postgres;

import static com.exam.lockmvcc.lab.Blocking.await;
import static com.exam.lockmvcc.lab.Blocking.errorOf;
import static com.exam.lockmvcc.lab.Blocking.isBlocked;
import static com.exam.lockmvcc.lab.IsolationLevel.READ_COMMITTED;
import static com.exam.lockmvcc.lab.IsolationLevel.REPEATABLE_READ;
import static com.exam.lockmvcc.lab.IsolationLevel.SERIALIZABLE;
import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.lab.DbError;
import com.exam.lockmvcc.lab.TxSession;
import com.exam.lockmvcc.support.PostgresLab;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * InnoDbAnomalyTest 와 같은 시나리오를 PostgreSQL 에서.
 *
 * <ul>
 *   <li>READ COMMITTED : MySQL RR 과 똑같이 Lost Update 가 난다 (UPDATE 가 최신 버전을 재평가하고 진행)</li>
 *   <li>REPEATABLE READ: "내 스냅샷 이후에 남이 고친 행" 을 고치려 하면 40001 (first-updater-wins)</li>
 *   <li>SERIALIZABLE   : 서로 다른 행을 고쳐도 읽기-쓰기 의존성 사이클을 추적해서 40001 (SSI)</li>
 * </ul>
 * 대가: 애플리케이션이 40001 을 받으면 <b>트랜잭션 전체를 재시도</b>해야 한다.
 */
@DisplayName("PostgreSQL - Lost Update / Write Skew (Snapshot Isolation, SSI)")
class PostgresAnomalyTest extends PostgresLab {

    private static final String BALANCE = "SELECT balance FROM account WHERE id = 1";
    private static final String SET_BALANCE = "UPDATE account SET balance = ? WHERE id = 1";
    private static final String ON_CALL = "SELECT COUNT(*) FROM doctor WHERE on_call";

    @BeforeEach
    void schema() {
        admin.exec("DROP TABLE IF EXISTS account");
        admin.exec("CREATE TABLE account (id INT PRIMARY KEY, balance INT NOT NULL)");
        admin.exec("INSERT INTO account VALUES (1, 100)");
        admin.exec("DROP TABLE IF EXISTS doctor");
        admin.exec("CREATE TABLE doctor (name TEXT PRIMARY KEY, on_call BOOLEAN NOT NULL)");
        admin.exec("INSERT INTO doctor VALUES ('alice', true), ('bob', true)");
    }

    @Test
    @DisplayName("1) READ COMMITTED: Lost Update 발생 (MySQL RR 과 동일)")
    void readCommitted_lostUpdate() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(READ_COMMITTED);
        b.begin(READ_COMMITTED);
        long aSaw = a.number(BALANCE);
        long bSaw = b.number(BALANCE);

        a.exec(SET_BALANCE, aSaw - 30);
        CompletableFuture<Integer> bWrite = b.execAsync(SET_BALANCE, bSaw - 50);
        assertThat(isBlocked(bWrite)).isTrue();
        a.commit();
        await(bWrite); // A 커밋 후 최신 튜플을 다시 찾아(EvalPlanQual) 그 위에 50 을 덮어씀
        b.commit();

        assertThat(admin.number(BALANCE)).as("기대 20, 실제 50").isEqualTo(50);
    }

    @Test
    @DisplayName("2) REPEATABLE READ: 같은 시나리오가 40001 로 막힌다 → 재시도하면 정답")
    void repeatableRead_detectsConcurrentUpdate() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        long aSaw = a.number(BALANCE);
        long bSaw = b.number(BALANCE);

        a.exec(SET_BALANCE, aSaw - 30);
        CompletableFuture<Integer> bWrite = b.execAsync(SET_BALANCE, bSaw - 50);
        assertThat(isBlocked(bWrite)).as("일단 A 의 행 락을 기다린다").isTrue();
        a.commit();

        DbError error = errorOf(bWrite);
        assertThat(error).isNotNull();
        assertThat(error.isPgSerializationFailure())
                .as("could not serialize access due to concurrent update")
                .isTrue();
        b.rollback();

        // 재시도: 새 트랜잭션 = 새 스냅샷 → A 의 결과(70)를 보고 계산
        b.begin(REPEATABLE_READ);
        long retrySaw = b.number(BALANCE);
        b.exec(SET_BALANCE, retrySaw - 50);
        b.commit();

        assertThat(admin.number(BALANCE)).isEqualTo(20);
    }

    @Test
    @DisplayName("3) REPEATABLE READ 도 Write Skew 는 못 막는다 (서로 다른 행이라 '동시 수정' 이 아님)")
    void repeatableRead_allowsWriteSkew() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(REPEATABLE_READ);
        b.begin(REPEATABLE_READ);
        assertThat(a.number(ON_CALL)).isEqualTo(2);
        assertThat(b.number(ON_CALL)).isEqualTo(2);
        a.exec("UPDATE doctor SET on_call = false WHERE name = 'alice'");
        b.exec("UPDATE doctor SET on_call = false WHERE name = 'bob'");
        a.commit();
        b.commit();

        assertThat(admin.number(ON_CALL)).as("당직 0명").isZero();
    }

    @Test
    @DisplayName("4) SERIALIZABLE(SSI): 락 대기 없이 진행하다가 커밋 시점에 한쪽을 40001 로 거부")
    void serializable_preventsWriteSkew() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(SERIALIZABLE);
        b.begin(SERIALIZABLE);
        assertThat(a.number(ON_CALL)).isEqualTo(2); // SIRead 락(술어 락): "내가 이 범위를 읽었다" 는 기록
        assertThat(b.number(ON_CALL)).isEqualTo(2);

        a.exec("UPDATE doctor SET on_call = false WHERE name = 'alice'");
        CompletableFuture<Integer> bWrite = b.execAsync("UPDATE doctor SET on_call = false WHERE name = 'bob'");
        assertThat(isBlocked(bWrite)).as("MySQL SERIALIZABLE 과 달리 막히지 않는다 (S 락이 아니라 추적용 표시)").isFalse();
        DbError onWrite = errorOf(bWrite);

        a.commit(); // 먼저 커밋한 쪽이 이긴다
        DbError onCommit = onWrite == null ? errorOf(b.commitAsync()) : null;
        DbError failure = onWrite != null ? onWrite : onCommit;

        assertThat(failure).as("B 는 UPDATE 나 COMMIT 중 한 곳에서 거부돼야 한다").isNotNull();
        assertThat(failure.isPgSerializationFailure()).as(failure.summary()).isTrue();
        System.out.println("※ SSI 거부: " + failure.summary());
        b.rollback();

        assertThat(admin.number(ON_CALL)).isEqualTo(1);
    }
}
