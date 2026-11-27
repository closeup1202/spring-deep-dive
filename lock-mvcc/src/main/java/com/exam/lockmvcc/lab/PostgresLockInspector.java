package com.exam.lockmvcc.lab;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

/**
 * PostgreSQL 의 락을 들여다본다. InnoDB 와 가장 다른 점:
 *
 * <p><b>행 락은 pg_locks 에 없다.</b> 행 락은 튜플 헤더의 xmax 에 "나(xid)가 잠갔다" 라고 적어두는 방식이다.
 * 그래서 행 락 수가 아무리 많아도 공유 메모리를 쓰지 않는다 (InnoDB 는 락 구조체를 메모리에 만든다).
 * 다른 트랜잭션이 그 행을 기다릴 때는 "그 xid 가 끝나기를" 기다린다 → pg_locks 에
 * {@code locktype=transactionid, granted=false} 로 나타난다.
 *
 * <ul>
 *   <li>{@link #locks()} - pg_locks (테이블/트랜잭션ID/튜플 같은 heavyweight lock)</li>
 *   <li>{@link #rowLocks(String)} - pgrowlocks 확장: 테이블을 스캔해서 xmax 로 잠긴 행을 찾는다</li>
 *   <li>{@link #blockedBy(TxSession)} - pg_blocking_pids(): 누가 나를 막고 있나</li>
 * </ul>
 */
public final class PostgresLockInspector {

    private final TxSession monitor;
    private final Map<Integer, String> owners = new LinkedHashMap<>();

    private PostgresLockInspector(TxSession monitor) {
        this.monitor = monitor;
    }

    public static PostgresLockInspector watching(TxSession monitor, TxSession... sessions) {
        PostgresLockInspector inspector = new PostgresLockInspector(monitor);
        for (TxSession s : sessions) {
            inspector.owners.put((int) s.number("SELECT pg_backend_pid()"), s.name());
        }
        return inspector;
    }

    public int pidOf(TxSession session) {
        return owners.entrySet().stream()
                .filter(e -> e.getValue().equals(session.name()))
                .map(Map.Entry::getKey)
                .findFirst()
                .orElseThrow();
    }

    /** 세션의 트랜잭션 ID (아직 쓰기를 안 했으면 null - PG 는 쓰기 시점에 xid 를 할당한다). */
    public String xidOf(TxSession session) {
        Object xid = monitor.scalar("SELECT backend_xid::text FROM pg_stat_activity WHERE pid = ?", pidOf(session));
        return xid == null ? null : xid.toString();
    }

    public List<Map<String, Object>> locks() {
        String pids = owners.keySet().stream().map(String::valueOf).collect(Collectors.joining(","));
        List<Map<String, Object>> rows = monitor.query("""
                SELECT l.pid, l.locktype, l.mode, l.granted,
                       COALESCE(c.relname, '') AS relation,
                       COALESCE(l.transactionid::text, '') AS xid,
                       COALESCE(l.page::text || ',' || l.tuple::text, '') AS tuple
                  FROM pg_locks l
                  LEFT JOIN pg_class c ON c.oid = l.relation
                 WHERE l.pid IN (%s)
                   AND l.locktype <> 'virtualxid'
                 ORDER BY l.pid, l.locktype, relation
                """.formatted(pids));
        for (Map<String, Object> r : rows) {
            r.put("pid", owners.getOrDefault(((Number) r.get("pid")).intValue(), String.valueOf(r.get("pid"))));
        }
        return rows;
    }

    public List<Map<String, Object>> locksOf(TxSession session) {
        return locks().stream().filter(r -> session.name().equals(r.get("pid"))).toList();
    }

    public List<Map<String, Object>> rowLocks(String table) {
        return monitor.query("""
                SELECT locked_row::text AS ctid, locker::text AS locker_xid, multi, modes::text AS modes, pids::text AS pids
                  FROM pgrowlocks(?::text)
                """, table);
    }

    public List<String> blockedBy(TxSession session) {
        Object pids = monitor.scalar("SELECT pg_blocking_pids(?)", pidOf(session));
        List<String> names = new ArrayList<>();
        if (pids instanceof List<?> list) {
            for (Object pid : list) {
                names.add(owners.getOrDefault(((Number) pid).intValue(), String.valueOf(pid)));
            }
        }
        return names;
    }

    public void print(String title) {
        Rows.print("pg_locks - " + title, locks());
    }
}
