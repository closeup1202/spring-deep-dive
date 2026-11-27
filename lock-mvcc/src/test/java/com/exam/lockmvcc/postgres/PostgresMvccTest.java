package com.exam.lockmvcc.postgres;

import static com.exam.lockmvcc.lab.Blocking.await;
import static com.exam.lockmvcc.lab.Blocking.isBlocked;
import static com.exam.lockmvcc.lab.IsolationLevel.READ_COMMITTED;
import static com.exam.lockmvcc.lab.IsolationLevel.REPEATABLE_READ;
import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.lab.Rows;
import com.exam.lockmvcc.lab.TxSession;
import com.exam.lockmvcc.support.PostgresLab;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * PostgreSQL MVCC - InnoDB 와 정반대의 설계.
 *
 * <pre>
 *                 InnoDB                                PostgreSQL
 *  옛 버전 위치     undo 로그 (별도 공간)                     테이블(heap) 안에 그대로
 *  UPDATE          행을 제자리 수정 + 옛 값을 undo 로          새 튜플을 INSERT + 옛 튜플 xmax 에 내 xid 기록
 *  가시성 판단      행의 DB_TRX_ID vs Read View               튜플의 xmin/xmax vs 스냅샷 (+ CLOG 로 커밋 여부)
 *  청소            purge 스레드가 undo 정리                  VACUUM 이 죽은 튜플 정리
 *  긴 트랜잭션 비용  undo(history list) 가 쌓임               테이블/인덱스가 부풂 (bloat)
 * </pre>
 *
 * <p>이 테스트는 pageinspect 로 힙 페이지를 직접 열어 튜플 버전을 눈으로 확인한다.
 */
@DisplayName("PostgreSQL - MVCC (xmin/xmax, 튜플 버전, VACUUM)")
class PostgresMvccTest extends PostgresLab {

    private static final String BALANCE = "SELECT balance FROM account WHERE id = 1";

    /** 0번 페이지의 모든 line pointer. t_xmin 이 null 이면 이미 정리된(빈/리다이렉트) 슬롯. */
    private static final String HEAP = """
            SELECT lp, lp_flags, t_xmin::text AS xmin, t_xmax::text AS xmax, t_ctid::text AS ctid
              FROM heap_page_items(get_raw_page('account', 0))
             ORDER BY lp""";

    @BeforeEach
    void schema() {
        admin.exec("DROP TABLE IF EXISTS account");
        // autovacuum 이 끼어들면 결과가 흔들리니 이 테이블만 끈다
        admin.exec("""
                CREATE TABLE account (
                  id      INT PRIMARY KEY,
                  owner   TEXT NOT NULL,
                  balance INT NOT NULL
                ) WITH (autovacuum_enabled = off)""");
        admin.exec("INSERT INTO account VALUES (1, 'kim', 100), (2, 'lee', 100)");
    }

    @Test
    @DisplayName("1) UPDATE = 새 튜플 INSERT + 옛 튜플 xmax 기록. 행의 물리 위치(ctid)가 바뀐다")
    void updateCreatesNewTupleVersion() {
        Map<String, Object> before = admin.query("SELECT ctid::text, xmin::text, xmax::text FROM account WHERE id = 1").get(0);
        admin.exec("UPDATE account SET balance = 200 WHERE id = 1");
        Map<String, Object> after = admin.query("SELECT ctid::text, xmin::text, xmax::text FROM account WHERE id = 1").get(0);

        Rows.print("id=1 업데이트 전", List.of(before));
        Rows.print("id=1 업데이트 후", List.of(after));
        assertThat(after.get("ctid")).as("다른 슬롯의 새 튜플").isNotEqualTo(before.get("ctid"));
        assertThat(after.get("xmin")).as("새 튜플을 만든 트랜잭션").isNotEqualTo(before.get("xmin"));

        List<Map<String, Object>> heap = admin.query(HEAP);
        Rows.print("heap page 0 - 행은 2개인데 튜플은 3개", heap);
        assertThat(heap).hasSize(3);

        Map<String, Object> oldTuple = heap.get(0); // lp=1, 원래 id=1
        assertThat(oldTuple.get("xmax")).as("옛 튜플의 xmax = 지운(업데이트한) 트랜잭션").isEqualTo(after.get("xmin"));
        assertThat(oldTuple.get("ctid")).as("옛 튜플은 새 버전을 가리킨다 (버전 체인)").isEqualTo(after.get("ctid"));
    }

    @Test
    @DisplayName("2) 미커밋 UPDATE 중: 다른 세션은 옛 튜플을 읽는다. xmax 가 차 있어도 'A 가 커밋 안 했으니' 보인다")
    void uncommittedUpdate_othersSeeOldTuple() {
        TxSession a = session("A");
        TxSession b = session("B");

        a.begin(READ_COMMITTED);
        a.exec("UPDATE account SET balance = 200 WHERE id = 1");
        String aXid = String.valueOf(a.scalar("SELECT pg_current_xact_id()::text"));

        CompletableFuture<List<Map<String, Object>>> read =
                b.queryAsync("SELECT xmin::text, xmax::text, balance FROM account WHERE id = 1");
        assertThat(isBlocked(read)).as("읽기는 쓰기를 기다리지 않는다").isFalse();
        Map<String, Object> seen = await(read).get(0);
        Rows.print("B 가 본 id=1 (A 는 아직 미커밋)", List.of(seen));
        assertThat(seen.get("balance")).isEqualTo(100);
        assertThat(seen.get("xmax")).as("B 가 읽은 옛 튜플에 A 의 xid 가 xmax 로 박혀 있다").isEqualTo(aXid);

        a.rollback();
        Map<String, Object> afterRollback = b.query("SELECT xmax::text, balance FROM account WHERE id = 1").get(0);
        assertThat(afterRollback.get("xmax"))
                .as("롤백해도 xmax 는 지워지지 않는다. 'xmax 의 트랜잭션이 abort 됐다'(CLOG) 로 판단해 여전히 살아있는 튜플")
                .isEqualTo(aXid);
        assertThat(afterRollback.get("balance")).isEqualTo(100);
    }

    @Test
    @DisplayName("3) 오래 열린 트랜잭션이 있으면 VACUUM 이 죽은 튜플을 못 치운다 (테이블 bloat 의 원인)")
    void longTransactionBlocksVacuum() {
        TxSession reporter = session("LONG");
        String liveTuples = "SELECT COUNT(*) FROM heap_page_items(get_raw_page('account', 0)) WHERE t_xmin IS NOT NULL";

        reporter.begin(REPEATABLE_READ);
        assertThat(reporter.number(BALANCE)).isEqualTo(100); // 스냅샷 고정 (예: 오래 걸리는 리포트 쿼리)

        admin.exec("UPDATE account SET balance = 200 WHERE id = 1"); // 옛 튜플은 이제 '거의' 죽음
        admin.exec("VACUUM account");
        Rows.print("LONG 트랜잭션이 열린 채 VACUUM", admin.query(HEAP));
        assertThat(admin.number(liveTuples))
                .as("LONG 의 스냅샷이 옛 버전을 볼 수 있으므로 지울 수 없다")
                .isEqualTo(3);
        assertThat(reporter.number(BALANCE)).as("실제로 LONG 은 아직 옛 튜플을 읽고 있다").isEqualTo(100);

        reporter.commit();
        admin.exec("VACUUM account");
        Rows.print("LONG 종료 후 VACUUM", admin.query(HEAP));
        assertThat(admin.number(liveTuples)).as("이제 정리됨").isEqualTo(2);
        // 운영 팁: pg_stat_activity 에서 state = 'idle in transaction' 이 오래된 세션을 찾아라.
        //         idle_in_transaction_session_timeout 으로 강제 종료할 수 있다.
    }

    @Test
    @DisplayName("4) PG 에는 갭 락이 없다: 범위를 FOR UPDATE 해도 그 사이 INSERT 는 막히지 않는다 (MySQL 과 비교)")
    void noGapLocks() {
        TxSession a = session("A");
        TxSession b = session("B");
        String range = "SELECT COUNT(*) FROM account WHERE id BETWEEN 1 AND 10";

        a.begin(REPEATABLE_READ);
        a.query("SELECT * FROM account WHERE id BETWEEN 1 AND 10 FOR UPDATE");

        CompletableFuture<Integer> insert = b.execAsync("INSERT INTO account VALUES (5, 'park', 100)");
        assertThat(isBlocked(insert)).as("존재하는 행만 잠근다. 빈 공간은 잠그지 않는다").isFalse();
        await(insert);

        assertThat(a.number(range)).as("RR 스냅샷이라 A 에겐 여전히 2건 (팬텀은 '읽기'로는 안 보임)").isEqualTo(2);
        a.commit();
        assertThat(admin.number(range)).isEqualTo(3);
        // 범위 단위의 정합성이 필요하면: SERIALIZABLE(SSI) 또는 EXCLUDE 제약 / 유니크 제약 / advisory lock
    }
}
