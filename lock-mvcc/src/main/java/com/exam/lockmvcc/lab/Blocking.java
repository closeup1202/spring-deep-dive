package com.exam.lockmvcc.lab;

import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * "이 SQL 이 락에 막혔나?" 를 판정하는 도구.
 *
 * <p>정의: {@link #PROBE} 안에 끝나지 않으면 막힌 것으로 본다.
 * 로컬 컨테이너에서 단건 SQL 은 수 ms 안에 끝나므로 700ms 면 충분히 보수적이다.
 */
public final class Blocking {

    public static final Duration PROBE = Duration.ofMillis(700);

    private Blocking() {
    }

    public static boolean isBlocked(CompletableFuture<?> future) {
        return isBlocked(future, PROBE);
    }

    public static boolean isBlocked(CompletableFuture<?> future, Duration probe) {
        try {
            future.get(probe.toMillis(), TimeUnit.MILLISECONDS);
            return false;
        } catch (TimeoutException e) {
            return true;
        } catch (ExecutionException e) {
            return false; // 끝나긴 끝났다 (에러로)
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
        }
    }

    public static <T> T await(CompletableFuture<T> future) {
        return await(future, TxSession.SYNC_TIMEOUT);
    }

    public static <T> T await(CompletableFuture<T> future, Duration timeout) {
        try {
            return future.get(timeout.toMillis(), TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            throw new IllegalStateException(timeout.toSeconds() + "초 동안 끝나지 않았다 - 예상하지 못한 락 대기?");
        } catch (ExecutionException e) {
            if (e.getCause() instanceof RuntimeException re) {
                throw re;
            }
            throw new IllegalStateException(e.getCause());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
        }
    }

    /** 끝날 때까지 기다려서 실패했으면 그 에러, 성공했으면 null. 데드락 "누가 희생됐나" 판정용. */
    public static DbError errorOf(CompletableFuture<?> future) {
        try {
            await(future);
            return null;
        } catch (DbError e) {
            return e;
        }
    }
}
