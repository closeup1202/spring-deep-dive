package com.exam.lockmvcc.support;

import org.testcontainers.containers.JdbcDatabaseContainer;

public abstract class MySqlLab extends SessionLab {

    @Override
    protected JdbcDatabaseContainer<?> container() {
        return Containers.MySql.CONTAINER;
    }
}
