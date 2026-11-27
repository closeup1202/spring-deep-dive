package com.exam.lockmvcc.lab;

import java.sql.SQLException;

/**
 * 세션에서 발생한 SQL 에러. 락/MVCC 실습에서 만나는 에러는 거의 이 다섯 가지다.
 *
 * <pre>
 *                         MySQL (vendor code)          PostgreSQL (SQLState)
 *  데드락                  1213  (SQLState 40001)       40P01 deadlock_detected
 *  락 대기 타임아웃          1205                         55P03 lock_not_available (lock_timeout)
 *  NOWAIT 실패             3572                         55P03
 *  직렬화 실패              -                            40001 serialization_failure
 *  트랜잭션 이미 깨짐        -                            25P02 in_failed_sql_transaction
 * </pre>
 */
public final class DbError extends RuntimeException {

    private final String session;
    private final String sqlState;
    private final int vendorCode;

    DbError(String session, String sql, SQLException cause) {
        super("[" + session + "] " + sql + " → " + cause.getSQLState() + "/" + cause.getErrorCode() + " " + cause.getMessage(), cause);
        this.session = session;
        this.sqlState = cause.getSQLState();
        this.vendorCode = cause.getErrorCode();
    }

    public String session() {
        return session;
    }

    public String sqlState() {
        return sqlState;
    }

    public int vendorCode() {
        return vendorCode;
    }

    public String summary() {
        return "SQLState=" + sqlState + ", code=" + vendorCode + ", " + getCause().getMessage();
    }

    // --- MySQL
    public boolean isMySqlDeadlock() {
        return vendorCode == 1213;
    }

    public boolean isMySqlLockWaitTimeout() {
        return vendorCode == 1205;
    }

    public boolean isMySqlNowait() {
        return vendorCode == 3572;
    }

    // --- PostgreSQL
    public boolean isPgDeadlock() {
        return "40P01".equals(sqlState);
    }

    public boolean isPgSerializationFailure() {
        return "40001".equals(sqlState);
    }

    public boolean isPgLockNotAvailable() {
        return "55P03".equals(sqlState);
    }

    public boolean isPgTransactionAborted() {
        return "25P02".equals(sqlState);
    }
}
