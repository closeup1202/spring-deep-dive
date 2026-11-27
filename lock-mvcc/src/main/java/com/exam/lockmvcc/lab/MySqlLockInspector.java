package com.exam.lockmvcc.lab;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * InnoDB 가 지금 "어떤 인덱스의 어떤 레코드/갭" 에 락을 걸고 있는지 보여준다.
 *
 * <p>출처: {@code performance_schema.data_locks} (MySQL 8.0+). LOCK_MODE 읽는 법:
 * <pre>
 *  IX                    테이블 레벨 의도 락 (행 X 락을 걸 거라는 표시)
 *  X                     넥스트키 락 = 레코드 + 그 앞의 갭   (LOCK_DATA 레코드 포함, 앞 갭까지)
 *  X,REC_NOT_GAP         레코드 락만
 *  X,GAP                 갭 락만 (LOCK_DATA 레코드 "앞" 의 빈 공간)
 *  X,INSERT_INTENTION    INSERT 하려고 갭에 들어가려는 대기 락
 *  S / S,REC_NOT_GAP ... 공유(FOR SHARE) 버전
 * </pre>
 * LOCK_DATA 가 {@code supremum pseudo-record} 면 "인덱스의 맨 끝(+∞)" 을 뜻한다.
 *
 * <p>주의: 감시 대상 세션의 thread id 를 먼저 조회하므로, 세션이 트랜잭션을 시작하기 <b>전에</b> 만들어야 한다.
 */
public final class MySqlLockInspector {

    private final TxSession monitor;
    private final Map<Long, String> owners = new LinkedHashMap<>();

    private MySqlLockInspector(TxSession monitor) {
        this.monitor = monitor;
    }

    public static MySqlLockInspector watching(TxSession monitor, TxSession... sessions) {
        MySqlLockInspector inspector = new MySqlLockInspector(monitor);
        for (TxSession s : sessions) {
            inspector.owners.put(s.number("SELECT PS_CURRENT_THREAD_ID()"), s.name());
        }
        return inspector;
    }

    public record LockRow(String owner, String table, String index, String type, String mode, String status, String data) {
        public boolean is(String index, String mode, String data) {
            return index.equals(this.index) && mode.equals(this.mode) && data.equals(this.data);
        }
    }

    public List<LockRow> locks() {
        List<Map<String, Object>> rows = monitor.query("""
                SELECT THREAD_ID, OBJECT_NAME, INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
                  FROM performance_schema.data_locks
                 WHERE OBJECT_SCHEMA = DATABASE()
                 ORDER BY THREAD_ID, LOCK_TYPE DESC, INDEX_NAME, LOCK_DATA, LOCK_MODE
                """);
        List<LockRow> result = new ArrayList<>();
        for (Map<String, Object> r : rows) {
            long thread = ((Number) r.get("thread_id")).longValue();
            result.add(new LockRow(
                    owners.getOrDefault(thread, "thread#" + thread),
                    str(r.get("object_name")),
                    str(r.get("index_name")),
                    str(r.get("lock_type")),
                    str(r.get("lock_mode")),
                    str(r.get("lock_status")),
                    str(r.get("lock_data"))));
        }
        return result;
    }

    public List<LockRow> locksOf(TxSession session) {
        return locks().stream().filter(l -> l.owner().equals(session.name())).toList();
    }

    public void print(String title) {
        List<Map<String, Object>> table = new ArrayList<>();
        for (LockRow l : locks()) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("who", l.owner());
            row.put("table", l.table());
            row.put("index", l.index());
            row.put("type", l.type());
            row.put("mode", l.mode());
            row.put("status", l.status());
            row.put("data", l.data());
            table.add(row);
        }
        Rows.print("data_locks - " + title, table);
    }

    /** 누가 누구를 기다리는지 (performance_schema.data_lock_waits). */
    public void printWaits(String title) {
        List<Map<String, Object>> rows = monitor.query("""
                SELECT w.REQUESTING_THREAD_ID AS waiter, r.LOCK_MODE AS wants, r.LOCK_DATA AS wants_data,
                       w.BLOCKING_THREAD_ID  AS holder, b.LOCK_MODE AS holds, b.LOCK_DATA AS holds_data
                  FROM performance_schema.data_lock_waits w
                  JOIN performance_schema.data_locks r ON r.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
                  JOIN performance_schema.data_locks b ON b.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
                """);
        for (Map<String, Object> r : rows) {
            r.put("waiter", owners.getOrDefault(((Number) r.get("waiter")).longValue(), String.valueOf(r.get("waiter"))));
            r.put("holder", owners.getOrDefault(((Number) r.get("holder")).longValue(), String.valueOf(r.get("holder"))));
        }
        Rows.print("data_lock_waits - " + title, rows);
    }

    /** SHOW ENGINE INNODB STATUS 의 LATEST DETECTED DEADLOCK 섹션. */
    public String latestDeadlock() {
        String status = String.valueOf(monitor.query("SHOW ENGINE INNODB STATUS").get(0).get("status"));
        int start = status.indexOf("LATEST DETECTED DEADLOCK");
        if (start < 0) {
            return "(감지된 데드락 없음)";
        }
        int end = status.indexOf("\nTRANSACTIONS\n", start);
        return status.substring(start, end < 0 ? status.length() : end);
    }

    private static String str(Object o) {
        return o == null ? "" : o.toString();
    }
}
