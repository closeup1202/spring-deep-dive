package com.exam.lockmvcc.account;

import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicInteger;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.ConcurrencyFailureException;
import org.springframework.stereotype.Component;

/**
 * 해결책 2: 데드락/직렬화 실패는 "버그" 가 아니라 "정상적인 결과" 로 보고 트랜잭션 전체를 재시도한다.
 *
 * <p>왜 재시도가 안전한가?
 * <ul>
 *   <li>MySQL 데드락(1213): InnoDB 가 희생자 트랜잭션 <b>전체</b>를 롤백한다 → 깨끗한 상태에서 다시 시작 가능.</li>
 *   <li>PostgreSQL 40001/40P01: 트랜잭션이 aborted 상태 → 롤백 후 처음부터 다시.</li>
 *   <li>Spring 은 둘 다 {@link ConcurrencyFailureException} 계열로 번역해 준다 → DB 무관하게 한 군데서 처리.</li>
 * </ul>
 *
 * <p>주의: 재시도 루프는 반드시 <b>@Transactional 바깥</b>에 있어야 한다.
 * 안쪽에서 catch 하면 이미 롤백된(혹은 rollback-only) 트랜잭션 안에서 계속 일하게 된다.
 * 주의 2: MySQL 락 대기 타임아웃(1205)은 기본 설정(innodb_rollback_on_timeout=OFF)에서
 * <b>문장만</b> 롤백한다. 트랜잭션 전체를 롤백하고 재시도해야 한다 (Spring 은 예외 시 전체 롤백하므로 OK).
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class RetryingTransfer {

    static final int MAX_ATTEMPTS = 10;

    private final TransferService transferService;
    private final AtomicInteger retries = new AtomicInteger();

    public void transfer(long fromId, long toId, long amount) {
        for (int attempt = 1; ; attempt++) {
            try {
                transferService.transferNaive(fromId, toId, amount, () -> { });
                return;
            } catch (ConcurrencyFailureException e) {
                if (attempt >= MAX_ATTEMPTS) {
                    throw e;
                }
                retries.incrementAndGet();
                log.info("이체 {}→{} 충돌({}) → {}회차 재시도", fromId, toId, e.getClass().getSimpleName(), attempt + 1);
                backoff(attempt);
            }
        }
    }

    public int retries() {
        return retries.get();
    }

    /** 지터(jitter)를 넣은 백오프. 둘이 똑같은 간격으로 재시도하면 또 부딪힌다. */
    private static void backoff(int attempt) {
        try {
            Thread.sleep(ThreadLocalRandom.current().nextLong(5, 20L * attempt));
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(ie);
        }
    }
}
