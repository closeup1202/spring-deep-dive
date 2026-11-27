package com.exam.lockmvcc.support;

import org.testcontainers.containers.MySQLContainer;
import org.testcontainers.containers.PostgreSQLContainer;

/**
 * 테스트 클래스 전체가 공유하는 싱글톤 컨테이너.
 * holder 클래스를 DB 별로 나눠서, MySQL 테스트만 돌릴 땐 PostgreSQL 은 띄우지 않게 한다.
 * 컨테이너 정리는 Testcontainers 의 Ryuk 이 JVM 종료 시 해준다.
 */
public final class Containers {

    private Containers() {
    }

    public static final class MySql {
        // performance_schema.data_locks / SHOW ENGINE INNODB STATUS 를 보려면 권한이 필요해서 root 로 접속
        public static final MySQLContainer<?> CONTAINER = new MySQLContainer<>("mysql:8.0")
                .withDatabaseName("lab")
                .withUsername("root")
                .withPassword("root");

        static {
            CONTAINER.start();
        }

        private MySql() {
        }
    }

    public static final class Postgres {
        // POSTGRES_USER 는 superuser → pageinspect / pgrowlocks 확장 사용 가능
        public static final PostgreSQLContainer<?> CONTAINER = new PostgreSQLContainer<>("postgres:16-alpine")
                .withDatabaseName("lab");

        static {
            CONTAINER.start();
        }

        private Postgres() {
        }
    }
}
