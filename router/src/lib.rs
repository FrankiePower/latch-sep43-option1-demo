#![no_std]
//! Router replicating overcat's test in stellar-protocol #1928 (comment 17), plus a two-party variant.
use soroban_sdk::{contract, contractimpl, token, Address, Env, IntoVal};

#[contract]
pub struct Router;

#[contractimpl]
impl Router {
    // Calls from.require_auth() itself, then the token.
    pub fn pay_checked(e: Env, token: Address, from: Address, to: Address, amount: i128) {
        from.require_auth();
        token::Client::new(&e, &token).transfer(&from, &to, &amount);
    }

    // Calls from.require_auth_for_args() with only the amount, then the token.
    pub fn pay_args(e: Env, token: Address, from: Address, to: Address, amount: i128) {
        from.require_auth_for_args((amount,).into_val(&e));
        token::Client::new(&e, &token).transfer(&from, &to, &amount);
    }

    // Does not call from.require_auth(); only the token does.
    pub fn pay(e: Env, token: Address, from: Address, to: Address, amount: i128) {
        token::Client::new(&e, &token).transfer(&from, &to, &amount);
    }

    // Two parties: from pays to through the router, and a separate approver must also authorize.
    // Produces two auth entries (from = passkey C, approver = another party's G).
    pub fn pay_cosigned(e: Env, token: Address, from: Address, approver: Address, to: Address, amount: i128) {
        approver.require_auth();
        from.require_auth();
        token::Client::new(&e, &token).transfer(&from, &to, &amount);
    }
}
