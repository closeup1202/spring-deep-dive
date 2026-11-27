package com.exam.lockmvcc.spring;

import static org.assertj.core.api.Assertions.assertThat;

import com.exam.lockmvcc.account.Account;
import com.exam.lockmvcc.account.AccountRepository;
import com.exam.lockmvcc.account.RetryingTransfer;
import com.exam.lockmvcc.account.TransferService;
import com.exam.lockmvcc.support.Containers;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.ConcurrencyFailureException;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.MySQLContainer;

/**
 * Spring 에서 DB 데드락을 만나면 어떤 모습인가 + 어떻게 다루는가.
 *
 * <p>MySQL 1213 → Hibernate LockAcquisitionException → Spring {@code CannotAcquireLockException}
 * (계층: ConcurrencyFailureException > PessimisticLockingFailureException > CannotAcquireLockException).
 * PostgreSQL 40001/40P01 도 같은 ConcurrencyFailureException 계열로 번역된다.
 */
@SpringBootTest
@DisplayName("Spring - 계좌 이체 데드락: 발생 → 락 순서 고정 → 재시도")
class TransferDeadlockTest {

    @DynamicPropertySource
    static void mysql(DynamicPropertyRegistry registry) {
        MySQLContainer<?> mysql = Containers.MySql.CONTAINER;
        registry.add("spring.datasource.url", mysql::getJdbcUrl);
        registry.add("spring.datasource.username", mysql::getUsername);
        registry.add("spring.datasource.password", mysql::getPassword);
        registry.add("spring.jpa.hibernate.ddl-auto", () -> "create-drop");
        registry.add("spring.datasource.hikari.maximum-pool-size", () -> "20");
    }

    @Autowired
    TransferService transferService;
    @Autowired
    RetryingTransfer retryingTransfer;
    @Autowired
    AccountRepository accounts;

    private final ExecutorService pool = Executors.newFixedThreadPool(8);

    @BeforeEach
    void seed() {
        accounts.deleteAll();
        accounts.save(new Account(1L, "kim", 10_000));
        accounts.save(new Account(2L, "lee", 10_000));
    }

    @AfterEach
    void shutdown() {
        pool.shutdownNow();
    }

    @Test
    @DisplayName("1) 반대 방향 이체 두 개가 각자 첫 락을 잡은 순간 → 정확히 하나가 ConcurrencyFailureException")
    void naiveOrder_deadlocks() throws Exception {
        // 두 트랜잭션이 모두 '첫 번째 락' 을 잡은 다음에야 두 번째 락을 시도하게 맞춘다 → 100% 재현
        CyclicBarrier bothHoldFirstLock = new CyclicBarrier(2);
        Runnable sync = () -> {
            try {
                bothHoldFirstLock.await(5, TimeUnit.SECONDS);
            } catch (Exception e) {
                throw new IllegalStateException(e);
            }
        };

        Future<?> t1 = pool.submit(() -> transferService.transferNaive(1, 2, 100, sync));
        Future<?> t2 = pool.submit(() -> transferService.transferNaive(2, 1, 100, sync));

        List<Throwable> failures = new ArrayList<>();
        for (Future<?> f : List.of(t1, t2)) {
            try {
                f.get(20, TimeUnit.SECONDS);
            } catch (java.util.concurrent.ExecutionException e) {
                failures.add(e.getCause());
            }
        }

        assertThat(failures).hasSize(1);
        Throwable victim = failures.get(0);
        System.out.println("※ 희생자 예외: " + victim.getClass().getName() + " / " + victim.getMessage());
        assertThat(victim).isInstanceOf(ConcurrencyFailureException.class);

        assertThat(accounts.totalBalance()).as("희생자는 통째로 롤백 → 돈은 보존").isEqualTo(20_000);
    }

    @Test
    @DisplayName("2) 락 순서를 id 오름차순으로 고정하면 동시 이체를 아무리 섞어도 데드락이 없다")
    void orderedLocking_neverDeadlocks() throws Exception {
        List<Future<?>> futures = new ArrayList<>();
        for (int i = 0; i < 100; i++) {
            boolean forward = i % 2 == 0;
            futures.add(pool.submit(() -> transferService.transferOrdered(forward ? 1 : 2, forward ? 2 : 1, 10)));
        }
        for (Future<?> f : futures) {
            f.get(30, TimeUnit.SECONDS); // 하나라도 예외면 테스트 실패
        }

        assertThat(accounts.totalBalance()).isEqualTo(20_000);
        assertThat(accounts.findById(1L).orElseThrow().getBalance()).as("50번 보내고 50번 받음").isEqualTo(10_000);
    }

    @Test
    @DisplayName("3) 순서를 못 고치는 상황이라면: 트랜잭션 '바깥' 에서 재시도 → 결국 전부 성공")
    void naiveOrder_withRetry_eventuallySucceeds() throws Exception {
        List<Future<?>> futures = new ArrayList<>();
        for (int i = 0; i < 100; i++) {
            boolean forward = i % 2 == 0;
            futures.add(pool.submit(() -> retryingTransfer.transfer(forward ? 1 : 2, forward ? 2 : 1, 10)));
        }
        for (Future<?> f : futures) {
            f.get(60, TimeUnit.SECONDS);
        }

        System.out.println("※ 데드락으로 인한 재시도 횟수(누적): " + retryingTransfer.retries());
        assertThat(accounts.totalBalance()).isEqualTo(20_000);
        assertThat(accounts.findById(1L).orElseThrow().getBalance()).isEqualTo(10_000);
    }
}
