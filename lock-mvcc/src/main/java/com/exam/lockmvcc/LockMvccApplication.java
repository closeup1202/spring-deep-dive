package com.exam.lockmvcc;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/**
 * 락 & MVCC 학습 모듈.
 *
 * <p>실습의 본체는 테스트다 (src/test). 각 테스트가 MySQL/PostgreSQL 컨테이너를 띄우고
 * 세션 두세 개로 "A 창 / B 창" 시나리오를 재현한다. 개념은 LEARN.md, 손으로 따라 치는 실습은 STEPS.md.
 *
 * <p>이 애플리케이션 클래스는 Spring 통합 실습(계좌 이체 데드락 → 재시도)용 컨텍스트를 위해 존재한다.
 */
@SpringBootApplication
public class LockMvccApplication {

    public static void main(String[] args) {
        SpringApplication.run(LockMvccApplication.class, args);
    }
}
