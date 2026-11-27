package com.exam.lockmvcc.account;

import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * 계좌 이체 = 두 행을 잠가야 하는 가장 흔한 데드락 시나리오.
 *
 * <pre>
 *   T1: 1→2 이체   lock(1) ........ lock(2) 대기 ─┐
 *   T2: 2→1 이체        lock(2) ... lock(1) 대기 ─┘  ← 서로가 서로를 기다림 = 데드락
 * </pre>
 */
@Service
@RequiredArgsConstructor
public class TransferService {

    private final AccountRepository accounts;

    /**
     * 요청이 들어온 순서(from → to)대로 잠근다. 반대 방향 이체가 동시에 오면 데드락.
     *
     * @param afterFirstLock 첫 번째 락을 잡은 직후 실행할 훅. 테스트에서 두 트랜잭션의 타이밍을 맞추는 용도.
     */
    @Transactional
    public void transferNaive(long fromId, long toId, long amount, Runnable afterFirstLock) {
        Account from = lock(fromId);
        afterFirstLock.run();
        Account to = lock(toId);

        from.withdraw(amount);
        to.deposit(amount);
    }

    /**
     * 해결책 1: 락 획득 순서를 전역적으로 고정한다 (항상 id 작은 쪽부터).
     * 모두가 같은 순서로 잠그면 "순환 대기" 가 생길 수 없다 → 데드락 원천 차단.
     */
    @Transactional
    public void transferOrdered(long fromId, long toId, long amount) {
        Account first = lock(Math.min(fromId, toId));
        Account second = lock(Math.max(fromId, toId));

        Account from = first.getId() == fromId ? first : second;
        Account to = first.getId() == fromId ? second : first;
        from.withdraw(amount);
        to.deposit(amount);
    }

    private Account lock(long id) {
        return accounts.findByIdForUpdate(id)
                .orElseThrow(() -> new IllegalArgumentException("계좌 없음: " + id));
    }
}
