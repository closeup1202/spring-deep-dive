package com.exam.lockmvcc.account;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import lombok.AccessLevel;
import lombok.Getter;
import lombok.NoArgsConstructor;

@Entity
@Table(name = "bank_account")
@Getter
@NoArgsConstructor(access = AccessLevel.PROTECTED)
public class Account {

    @Id
    private Long id;

    private String owner;

    private long balance;

    public Account(Long id, String owner, long balance) {
        this.id = id;
        this.owner = owner;
        this.balance = balance;
    }

    public void withdraw(long amount) {
        if (balance < amount) {
            throw new IllegalStateException("잔액 부족: " + balance + " < " + amount);
        }
        balance -= amount;
    }

    public void deposit(long amount) {
        balance += amount;
    }
}
