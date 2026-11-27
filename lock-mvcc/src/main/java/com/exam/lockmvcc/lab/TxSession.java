package com.exam.lockmvcc.lab;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Duration;
import java.time.LocalTime;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * "터미널 하나 = DB 세션 하나" 를 코드로 옮긴 것.
 *
 * <p>락 실습은 보통 mysql 클라이언트 두 개를 띄워놓고 A 창, B 창을 번갈아 치면서 한다.
 * B 창이 멈추면(블로킹) "아 락에 걸렸구나" 를 눈으로 본다.
 * 이 클래스는 그걸 테스트 코드로 재현할 수 있게 해준다.
 *
 * <ul>
 *   <li>세션마다 <b>전용 스레드 1개 + 커넥션 1개</b>를 가진다. 모든 SQL 은 그 스레드에서 순서대로 실행된다.</li>
 *   <li>{@code xxxAsync} 는 바로 Future 를 돌려준다 → 락 대기로 안 끝나는지 {@link Blocking#isBlocked} 로 확인.</li>
 *   <li>동기 메서드는 끝날 때까지 기다린다 (최대 {@link #SYNC_TIMEOUT}).</li>
 * </ul>
 *
 * <p>주의: 한 세션에서 async 로 보낸 SQL 이 막혀 있으면, 그 세션의 다음 SQL 은 그 뒤에 줄을 선다.
 * (진짜 터미널도 앞 명령이 안 끝나면 다음 명령을 못 친다)
 */
public final class TxSession implements AutoCloseable {

    public static final Duration SYNC_TIMEOUT = Duration.ofSeconds(20);
    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("HH:mm:ss.SSS");

    private final String name;
    private final Connection conn;
    private final ExecutorService worker;

    private TxSession(String name, Connection conn, ExecutorService worker) {
        this.name = name;
        this.conn = conn;
        this.worker = worker;
    }

    public static TxSession open(String name, String url, String user, String password) {
        ExecutorService worker = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "tx-" + name);
            t.setDaemon(true);
            return t;
        });
        try {
            Connection conn = worker.submit(() -> DriverManager.getConnection(url, user, password))
                    .get(SYNC_TIMEOUT.toMillis(), TimeUnit.MILLISECONDS);
            return new TxSession(name, conn, worker);
        } catch (Exception e) {
            worker.shutdownNow();
            throw new IllegalStateException("[" + name + "] 커넥션 열기 실패: " + url, e);
        }
    }

    public String name() {
        return name;
    }

    // ------------------------------------------------------------------ 트랜잭션 경계

    /**
     * 격리 수준을 정하고 autocommit 을 끈다.
     *
     * <p>JDBC 의 "BEGIN" 은 사실 {@code autocommit=false} 일 뿐이다.
     * MySQL/PostgreSQL 모두 <b>다음 SQL 이 실행될 때</b> 트랜잭션이 실제로 시작된다.
     * → MVCC 스냅샷 시점이 BEGIN 이 아니라 "첫 SELECT" 라는 실습(InnoDbMvccTest)의 근거.
     */
    public TxSession begin(IsolationLevel level) {
        Blocking.await(submit("BEGIN  -- " + level, () -> {
            conn.setTransactionIsolation(level.jdbcLevel());
            conn.setAutoCommit(false);
            return null;
        }));
        return this;
    }

    public void commit() {
        Blocking.await(commitAsync());
    }

    public CompletableFuture<Void> commitAsync() {
        return submit("COMMIT", () -> {
            conn.commit();
            conn.setAutoCommit(true);
            return null;
        });
    }

    public void rollback() {
        Blocking.await(submit("ROLLBACK", () -> {
            try {
                conn.rollback();
            } finally {
                conn.setAutoCommit(true);
            }
            return null;
        }));
    }

    // ------------------------------------------------------------------ SQL

    /** INSERT/UPDATE/DELETE/DDL/SET. 영향받은 행 수를 돌려준다. */
    public int exec(String sql, Object... args) {
        return Blocking.await(execAsync(sql, args));
    }

    public CompletableFuture<Integer> execAsync(String sql, Object... args) {
        return submit(sql, () -> {
            if (args.length == 0) {
                // VACUUM 처럼 prepared statement 로 못 보내는 명령이 있어 인자 없으면 Statement 사용
                try (Statement st = conn.createStatement()) {
                    st.execute(sql);
                    return Math.max(st.getUpdateCount(), 0);
                }
            }
            try (PreparedStatement ps = conn.prepareStatement(sql)) {
                bind(ps, args);
                ps.execute();
                return Math.max(ps.getUpdateCount(), 0);
            }
        });
    }

    public List<Map<String, Object>> query(String sql, Object... args) {
        return Blocking.await(queryAsync(sql, args));
    }

    public CompletableFuture<List<Map<String, Object>>> queryAsync(String sql, Object... args) {
        return submit(sql, () -> {
            try (PreparedStatement ps = conn.prepareStatement(sql)) {
                bind(ps, args);
                try (ResultSet rs = ps.executeQuery()) {
                    return Rows.read(rs);
                }
            }
        });
    }

    /** 첫 행 첫 컬럼. 없으면 null. */
    public Object scalar(String sql, Object... args) {
        return Rows.scalar(query(sql, args));
    }

    /** 첫 행 첫 컬럼을 long 으로. COUNT(*), balance 같은 걸 읽을 때. */
    public long number(String sql, Object... args) {
        return Rows.number(query(sql, args));
    }

    public CompletableFuture<Long> numberAsync(String sql, Object... args) {
        return queryAsync(sql, args).thenApply(Rows::number);
    }

    // ------------------------------------------------------------------ 내부

    private static void bind(PreparedStatement ps, Object[] args) throws SQLException {
        for (int i = 0; i < args.length; i++) {
            ps.setObject(i + 1, args[i]);
        }
    }

    private <T> CompletableFuture<T> submit(String label, Callable<T> work) {
        String sql = label.replaceAll("\\s+", " ").trim();
        CompletableFuture<T> result = new CompletableFuture<>();
        worker.execute(() -> {
            long start = System.nanoTime();
            log("▶ " + sql);
            try {
                T value = work.call();
                long ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
                // 오래 걸린 건 락 대기였을 가능성이 높으니 눈에 띄게
                log((ms >= 300 ? "◀ (" + ms + "ms 대기 후) " : "◀ ") + sql);
                result.complete(value);
            } catch (SQLException e) {
                DbError error = new DbError(name, sql, e);
                log("× " + sql + "  →  " + error.summary());
                result.completeExceptionally(error);
            } catch (Throwable t) {
                result.completeExceptionally(t);
            }
        });
        return result;
    }

    private void log(String message) {
        System.out.printf("%s [%-5s] %s%n", LocalTime.now().format(TIME), name, message);
    }

    /**
     * 열려 있는 트랜잭션은 롤백하고 닫는다.
     * 락에 막혀 있는 세션이면 정상 종료가 안 되니 커넥션을 강제로 끊는다(abort).
     */
    @Override
    public void close() {
        Future<?> graceful = worker.submit(() -> {
            try {
                if (!conn.getAutoCommit()) {
                    conn.rollback();
                }
            } catch (SQLException ignored) {
                // 이미 깨진 커넥션
            }
            try {
                conn.close();
            } catch (SQLException ignored) {
                // 무시
            }
        });
        try {
            graceful.get(3, TimeUnit.SECONDS);
        } catch (Exception stuck) {
            try {
                conn.abort(Runnable::run);
            } catch (SQLException ignored) {
                // 무시
            }
        } finally {
            worker.shutdownNow();
        }
    }
}
