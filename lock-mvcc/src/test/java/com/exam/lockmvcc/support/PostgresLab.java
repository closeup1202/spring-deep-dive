package com.exam.lockmvcc.support;

import org.junit.jupiter.api.BeforeEach;
import org.testcontainers.containers.JdbcDatabaseContainer;

public abstract class PostgresLab extends SessionLab {

    @Override
    protected JdbcDatabaseContainer<?> container() {
        return Containers.Postgres.CONTAINER;
    }

    @BeforeEach
    protected void extensions() {
        // pageinspect: 힙 페이지를 직접 열어 튜플 버전(xmin/xmax)을 본다
        // pgrowlocks : 튜플 헤더에 기록된 행 락을 본다 (pg_locks 에는 행 락이 없다)
        admin.exec("CREATE EXTENSION IF NOT EXISTS pageinspect");
        admin.exec("CREATE EXTENSION IF NOT EXISTS pgrowlocks");
    }
}
