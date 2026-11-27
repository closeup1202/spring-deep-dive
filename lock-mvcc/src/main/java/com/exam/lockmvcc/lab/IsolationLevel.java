package com.exam.lockmvcc.lab;

import java.sql.Connection;

/**
 * SQL 표준 격리 수준. 같은 이름이라도 DB 마다 실제 동작이 다르다는 게 이 모듈의 주제다.
 *
 * <pre>
 *                     MySQL InnoDB                         PostgreSQL
 *  READ_UNCOMMITTED   진짜 dirty read 발생                  READ_COMMITTED 로 취급 (dirty read 없음)
 *  READ_COMMITTED     문장마다 새 스냅샷, 갭 락 없음            문장마다 새 스냅샷
 *  REPEATABLE_READ    (기본값) 트랜잭션 스냅샷 + 넥스트키 락     트랜잭션 스냅샷(Snapshot Isolation), 갭 락 없음
 *                     → lost update 를 못 막는다               → 동시 수정 시 40001 로 막는다
 *  SERIALIZABLE       모든 SELECT 를 FOR SHARE 로 바꿈(락 기반)  SSI (락 대신 충돌 추적) → 40001
 * </pre>
 */
public enum IsolationLevel {
    READ_UNCOMMITTED(Connection.TRANSACTION_READ_UNCOMMITTED),
    READ_COMMITTED(Connection.TRANSACTION_READ_COMMITTED),
    REPEATABLE_READ(Connection.TRANSACTION_REPEATABLE_READ),
    SERIALIZABLE(Connection.TRANSACTION_SERIALIZABLE);

    private final int jdbcLevel;

    IsolationLevel(int jdbcLevel) {
        this.jdbcLevel = jdbcLevel;
    }

    public int jdbcLevel() {
        return jdbcLevel;
    }
}
