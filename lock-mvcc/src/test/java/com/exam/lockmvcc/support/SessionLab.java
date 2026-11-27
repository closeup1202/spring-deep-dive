package com.exam.lockmvcc.support;

import com.exam.lockmvcc.lab.TxSession;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.testcontainers.containers.JdbcDatabaseContainer;

/**
 * 세션(=터미널 창)을 열고, 테스트가 끝나면 전부 롤백/종료한다.
 * {@code admin} 은 autocommit 세션: 스키마 준비, 결과 확인, 락 모니터링용.
 */
public abstract class SessionLab {

    private final List<TxSession> opened = new ArrayList<>();
    protected TxSession admin;

    protected abstract JdbcDatabaseContainer<?> container();

    @BeforeEach
    protected void openAdmin() {
        admin = session("admin");
    }

    protected TxSession session(String name) {
        JdbcDatabaseContainer<?> c = container();
        TxSession s = TxSession.open(name, c.getJdbcUrl(), c.getUsername(), c.getPassword());
        opened.add(s);
        return s;
    }

    @AfterEach
    protected void closeSessions() {
        Collections.reverse(opened);
        opened.forEach(TxSession::close);
        opened.clear();
        System.out.println("────────────────────────────────────────────────────────────────────────");
    }
}
