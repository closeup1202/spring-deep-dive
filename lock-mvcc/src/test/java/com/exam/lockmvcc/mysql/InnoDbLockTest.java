package com.exam.lockmvcc.mysql;

import static com.exam.lockmvcc.lab.Blocking.await;
import static com.exam.lockmvcc.lab.Blocking.isBlocked;
import static com.exam.lockmvcc.lab.IsolationLevel.READ_COMMITTED;
import static com.exam.lockmvcc.lab.IsolationLevel.REPEATABLE_READ;
import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.lab.MySqlLockInspector;
import com.exam.lockmvcc.lab.TxSession;
import com.exam.lockmvcc.support.MySqlLab;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;

/**
 * InnoDB 행 락의 정체: "행" 이 아니라 <b>인덱스 레코드</b>와 그 사이 <b>갭</b>을 잠근다.
 *
 * <pre>
 *  PRIMARY  :   (-∞) ── 10 ── 20 ── 30 ── (+∞ supremum)
 *  idx_age  :   (-∞) ── (10,10) ── (20,20) ── (30,30) ── (+∞)
 *
 *  레코드 락   : 10 그 자체
 *  갭 락      : 10 과 20 사이의 빈 공간 (INSERT 만 막는다. 갭 락끼리는 서로 충돌 안 함)
 *  넥스트키 락 : 갭 + 레코드 = (10, 20]
 * </pre>
 *
 * <p>규칙 요약 (REPEATABLE READ):
 * <ol>
 *   <li>기본은 넥스트키 락. 스캔하면서 <b>지나간 인덱스 레코드는 전부</b> 잠근다.</li>
 *   <li>유니크 인덱스 + 등치 + 행이 존재 → 레코드 락으로 축소 (팬텀이 생길 수 없으니까).</li>
 *   <li>인덱스를 못 타면 풀스캔 → 테이블 전체 레코드 + 갭이 잠긴다.</li>
 *   <li>READ COMMITTED 는 갭 락을 (FK/중복체크 빼고) 안 쓴다.</li>
 * </ol>
 *
 * <p>각 테스트는 data_locks 를 출력한다. assertion 보다 그 표를 읽는 게 더 중요하다.
 */
@DisplayName("MySQL InnoDB - 레코드 락 / 갭 락 / 넥스트키 락")
class InnoDbLockTest extends MySqlLab {

    @BeforeEach
    void schema() {
        admin.exec("DROP TABLE IF EXISTS member");
        admin.exec("""
                CREATE TABLE member (
                  id   INT PRIMARY KEY,
                  age  INT NOT NULL,
                  name VARCHAR(20) NOT NULL,   -- 인덱스 없음
                  KEY idx_age (age)
                ) ENGINE=InnoDB""");
        admin.exec("INSERT INTO member VALUES (10, 10, 'kim'), (20, 20, 'lee'), (30, 30, 'park')");
    }

    @Test
    @DisplayName("1) PK 등치 + 존재하는 행 → 그 레코드 하나만 잠긴다 (X,REC_NOT_GAP)")
    void uniqueEqualityOnExistingRow_recordLockOnly() {
        TxSession a = session("A");
        TxSession b = session("B");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b);

        a.begin(REPEATABLE_READ);
        a.query("SELECT * FROM member WHERE id = 20 FOR UPDATE");
        locks.print("A: WHERE id = 20 FOR UPDATE");

        assertThat(locks.locksOf(a))
                .anyMatch(l -> l.type().equals("TABLE") && l.mode().equals("IX"))
                .anyMatch(l -> l.is("PRIMARY", "X,REC_NOT_GAP", "20"))
                .noneMatch(l -> l.mode().contains("GAP") && !l.mode().contains("REC_NOT_GAP"));

        b.begin(REPEATABLE_READ);
        assertThat(isBlocked(b.execAsync("UPDATE member SET name = 'x' WHERE id = 10"))).as("다른 행").isFalse();
        assertThat(isBlocked(b.execAsync("INSERT INTO member VALUES (15, 15, 'new')"))).as("갭은 안 잠김").isFalse();

        CompletableFuture<Integer> same = b.execAsync("UPDATE member SET name = 'x' WHERE id = 20");
        assertThat(isBlocked(same)).as("같은 레코드").isTrue();
        locks.print("B 가 id=20 을 기다리는 중");
        locks.printWaits("B → A");

        a.commit();
        assertThat(await(same)).isEqualTo(1);
        b.rollback();
    }

    @Test
    @DisplayName("2) PK 등치 + 없는 행 → 갭 락. INSERT 는 막히지만 같은 갭 락끼리는 공존한다")
    void uniqueEqualityOnMissingRow_gapLock() {
        TxSession a = session("A");
        TxSession b = session("B");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b);

        a.begin(REPEATABLE_READ);
        a.query("SELECT * FROM member WHERE id = 15 FOR UPDATE"); // 없는 행
        locks.print("A: WHERE id = 15 FOR UPDATE (없는 행)");

        assertThat(locks.locksOf(a))
                .as("15 가 들어갈 자리 = 20 앞의 갭 (10, 20)")
                .anyMatch(l -> l.is("PRIMARY", "X,GAP", "20"));

        b.begin(REPEATABLE_READ);
        assertThat(isBlocked(b.queryAsync("SELECT * FROM member WHERE id = 15 FOR UPDATE")))
                .as("갭 락은 '삽입 방지' 용도라 갭 락끼리는 충돌하지 않는다 (데드락의 씨앗 → InnoDbDeadlockTest)")
                .isFalse();
        assertThat(isBlocked(b.execAsync("INSERT INTO member VALUES (25, 25, 'new')"))).as("다른 갭").isFalse();

        CompletableFuture<Integer> insert = b.execAsync("INSERT INTO member VALUES (12, 12, 'new')");
        assertThat(isBlocked(insert)).as("(10,20) 갭에 INSERT → INSERT_INTENTION 대기").isTrue();
        locks.print("B 의 INSERT 12 가 갭에서 대기");

        a.commit();
        await(insert);
        b.rollback();
    }

    @Test
    @DisplayName("3) PK 범위 조건 → 범위를 덮는 갭까지 잠겨서 팬텀 INSERT 를 막는다")
    void uniqueRange_locksGaps() {
        TxSession a = session("A");
        TxSession b = session("B");
        TxSession c = session("C");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b, c);

        a.begin(REPEATABLE_READ);
        a.query("SELECT * FROM member WHERE id > 10 AND id < 25 FOR UPDATE");
        locks.print("A: WHERE id > 10 AND id < 25 FOR UPDATE");

        b.begin(REPEATABLE_READ);
        c.begin(REPEATABLE_READ);
        assertThat(isBlocked(b.execAsync("INSERT INTO member VALUES (35, 35, 'new')"))).as("범위 밖 (30,+∞)").isFalse();

        CompletableFuture<Integer> in15 = b.execAsync("INSERT INTO member VALUES (15, 15, 'new')");
        CompletableFuture<Integer> in22 = c.execAsync("INSERT INTO member VALUES (22, 22, 'new')");
        assertThat(isBlocked(in15)).as("(10,20] 넥스트키").isTrue();
        assertThat(isBlocked(in22)).as("(20,30) 갭 - 스캔이 30 에서 멈추며 그 앞 갭을 잠갔다").isTrue();
        locks.print("B(15), C(22) 대기");

        a.commit();
        await(in15);
        await(in22);
    }

    @Test
    @DisplayName("4) 비유니크 인덱스 등치 → 넥스트키 + 다음 갭 + PK 레코드 락")
    void nonUniqueEquality_nextKeyLock() {
        TxSession a = session("A");
        TxSession b = session("B");
        TxSession c = session("C");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b, c);

        a.begin(REPEATABLE_READ);
        a.query("SELECT * FROM member WHERE age = 20 FOR UPDATE");
        locks.print("A: WHERE age = 20 FOR UPDATE");

        // 비유니크라 age=20 인 행이 또 들어올 수 있다 → 그 앞뒤 갭을 모두 막아야 팬텀이 안 생긴다
        assertThat(locks.locksOf(a))
                .anyMatch(l -> l.is("idx_age", "X", "20, 20"))            // ((10,10), (20,20)] 넥스트키
                .anyMatch(l -> l.is("idx_age", "X,GAP", "30, 30"))        // ((20,20), (30,30)) 갭
                .anyMatch(l -> l.is("PRIMARY", "X,REC_NOT_GAP", "20"));   // 클러스터드 인덱스의 실제 행

        b.begin(REPEATABLE_READ);
        c.begin(REPEATABLE_READ);
        assertThat(isBlocked(b.execAsync("INSERT INTO member VALUES (35, 35, 'new')"))).as("age 35").isFalse();

        CompletableFuture<Integer> age15 = b.execAsync("INSERT INTO member VALUES (15, 15, 'new')");
        CompletableFuture<Integer> age25 = c.execAsync("INSERT INTO member VALUES (25, 25, 'new')");
        assertThat(isBlocked(age15)).as("age 15 → 앞 갭").isTrue();
        assertThat(isBlocked(age25)).as("age 25 → 뒤 갭").isTrue();

        a.commit();
        await(age15);
        await(age25);
    }

    @Test
    @DisplayName("5) 인덱스 없는 컬럼으로 잠그면 → 풀스캔 → 모든 레코드 + 모든 갭이 잠긴다")
    void noIndex_locksWholeTable() {
        TxSession a = session("A");
        TxSession b = session("B");
        TxSession c = session("C");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b, c);

        a.begin(REPEATABLE_READ);
        a.query("SELECT * FROM member WHERE name = 'lee' FOR UPDATE"); // 1건만 원했는데...
        locks.print("A: WHERE name = 'lee' FOR UPDATE (name 은 인덱스 없음)");

        assertThat(locks.locksOf(a))
                .anyMatch(l -> l.is("PRIMARY", "X", "10"))
                .anyMatch(l -> l.is("PRIMARY", "X", "30"))
                .anyMatch(l -> l.is("PRIMARY", "X", "supremum pseudo-record"));

        b.begin(REPEATABLE_READ);
        c.begin(REPEATABLE_READ);
        CompletableFuture<Integer> otherRow = b.execAsync("UPDATE member SET name = 'x' WHERE id = 30");
        CompletableFuture<Integer> farInsert = c.execAsync("INSERT INTO member VALUES (999, 99, 'new')");
        assertThat(isBlocked(otherRow)).as("전혀 상관없는 행").isTrue();
        assertThat(isBlocked(farInsert)).as("맨 끝 (30,+∞) 까지").isTrue();

        a.commit();
        await(otherRow);
        await(farInsert);
        // 교훈: "UPDATE ... WHERE 인덱스없는컬럼" 하나가 사실상 테이블 락이 된다. 락 문제의 절반은 인덱스 문제.
    }

    @Test
    @DisplayName("6) 같은 쿼리를 READ COMMITTED 로 → 갭 락 없음 + 조건 불일치 행 락은 즉시 해제")
    void noIndex_readCommitted_releasesNonMatchingRows() {
        TxSession a = session("A");
        TxSession b = session("B");
        MySqlLockInspector locks = MySqlLockInspector.watching(admin, a, b);

        a.begin(READ_COMMITTED);
        a.query("SELECT * FROM member WHERE name = 'lee' FOR UPDATE");
        locks.print("A(RC): WHERE name = 'lee' FOR UPDATE");

        assertThat(locks.locksOf(a))
                .anyMatch(l -> l.is("PRIMARY", "X,REC_NOT_GAP", "20"))
                .noneMatch(l -> l.data().equals("10") || l.data().equals("30"))
                .noneMatch(l -> l.data().startsWith("supremum"));

        b.begin(READ_COMMITTED);
        assertThat(isBlocked(b.execAsync("UPDATE member SET name = 'x' WHERE id = 30"))).isFalse();
        assertThat(isBlocked(b.execAsync("INSERT INTO member VALUES (999, 99, 'new')"))).isFalse();
        CompletableFuture<Integer> same = b.execAsync("UPDATE member SET name = 'x' WHERE id = 20");
        assertThat(isBlocked(same)).isTrue();

        a.commit();
        await(same);
        b.rollback();
        // 대가: RC 에서는 팬텀이 생긴다. 그래도 많은 서비스(대부분의 PG 사용처 포함)가 RC 를 쓴다.
    }
}
