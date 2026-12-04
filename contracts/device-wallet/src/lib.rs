//! Stebritra device wallet: a Soroban smart wallet whose signer is a key inside a secure element
//! (ATECC608A: P-256; NXP SE050: P-256 or Ed25519). The key never leaves the chip, so a copied
//! device cannot pay. The owner sets limits that the chain enforces even if the device's software
//! is compromised:
//! - the device may only call `transfer` on the wallet's token, from the wallet;
//! - each payment is at most `per_tx`;
//! - payments per UTC day (ledger time) total at most `daily`; the budget resets at 00:00 UTC, so
//!   up to 2 × `daily` can leave within minutes around midnight;
//! - if `payees` is not empty, only those recipients are allowed.
//!
//! The owner (any Stellar address) changes the limits, rotates or revokes the device key, withdraws
//! without limits, upgrades the contract and hands over ownership (two steps). After a compromise,
//! rotate to a **new** key: entries the old key pre-signed become valid again if the same key returns. The device never pays fees: a separate account submits
//! its transactions.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    symbol_short, token, Address, Bytes, BytesN, Env, MuxedAddress, TryFromVal, Vec,
};

const DAY_SECONDS: u64 = 86_400;
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND: u32 = 500_000;
/// Keeps the instance entry (read on every payment) small.
pub const MAX_PAYEES: u32 = 20;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DeviceKey {
    /// SEC1 uncompressed P-256 public key (0x04 ‖ X ‖ Y). Signature: raw r‖s, low-S.
    P256(BytesN<65>),
    /// Ed25519 public key. Signature: 64 bytes over the 32-byte authorization payload.
    Ed25519(BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Largest single payment, token base units.
    pub per_tx: i128,
    /// Largest total per UTC day, token base units.
    pub daily: i128,
    /// Allowed recipients. Empty = any recipient.
    pub payees: Vec<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Spent {
    /// UTC day number (ledger timestamp / 86400).
    pub day: u64,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WalletInfo {
    pub owner: Address,
    /// False after `revoke_key` (see `key()`).
    pub key_active: bool,
    pub token: Address,
    pub policy: Policy,
    /// Spent today (zero if nothing was spent on the current UTC day).
    pub spent_today: i128,
    pub day: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Owner,
    PendingOwner,
    Key,
    Token,
    Policy,
    Spent,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The device may only call `transfer` on the wallet's token.
    ContextNotAllowed = 1,
    /// `from` is not this wallet, or arguments are malformed.
    BadArguments = 2,
    AmountNotPositive = 3,
    PayeeNotAllowed = 4,
    OverPerTxLimit = 5,
    OverDailyLimit = 6,
    InvalidPolicy = 7,
    /// The owner revoked the device key.
    KeyRevoked = 8,
    InvalidKey = 9,
    NoPendingOwner = 10,
}

#[contractevent]
pub struct PolicyChanged {
    pub policy: Policy,
}

#[contractevent]
pub struct KeyRotated {
    pub key: DeviceKey,
}

#[contractevent]
pub struct KeyRevoked {}

#[contractevent]
pub struct OwnerProposed {
    pub new_owner: Address,
}

#[contractevent]
pub struct OwnerChanged {
    pub owner: Address,
}

#[contractevent]
pub struct Withdrawn {
    #[topic]
    pub to: Address,
    pub amount: i128,
}

/// Emitted by every device-authorized payment (inside `__check_auth`).
#[contractevent]
pub struct DevicePayment {
    #[topic]
    pub to: Address,
    pub amount: i128,
    pub spent_today: i128,
}

#[contract]
pub struct DeviceWallet;

fn validate_policy(policy: &Policy) -> Result<(), Error> {
    if policy.per_tx <= 0 || policy.daily <= 0 || policy.per_tx > policy.daily || policy.payees.len() > MAX_PAYEES {
        return Err(Error::InvalidPolicy);
    }
    Ok(())
}

fn validate_key(key: &DeviceKey) -> Result<(), Error> {
    match key {
        DeviceKey::P256(k) if k.get(0) != Some(0x04) => Err(Error::InvalidKey),
        _ => Ok(()),
    }
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
}

fn owner(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Owner).unwrap()
}

fn require_owner(env: &Env) {
    owner(env).require_auth();
    bump(env);
}

fn today(env: &Env) -> u64 {
    env.ledger().timestamp() / DAY_SECONDS
}

fn spent_today(env: &Env) -> i128 {
    let spent: Spent = env.storage().instance().get(&DataKey::Spent).unwrap();
    if spent.day == today(env) {
        spent.amount
    } else {
        0
    }
}

/// Per-payment rules (everything except the daily total).
fn check_payment(policy: &Policy, to: &Address, amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        return Err(Error::AmountNotPositive);
    }
    if !policy.payees.is_empty() && !policy.payees.contains(to) {
        return Err(Error::PayeeNotAllowed);
    }
    if amount > policy.per_tx {
        return Err(Error::OverPerTxLimit);
    }
    Ok(())
}

#[contractimpl]
impl DeviceWallet {
    pub fn __constructor(env: Env, owner: Address, key: DeviceKey, token: Address, policy: Policy) -> Result<(), Error> {
        validate_policy(&policy)?;
        validate_key(&key)?;
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Key, &key);
        s.set(&DataKey::Token, &token);
        s.set(&DataKey::Policy, &policy);
        s.set(&DataKey::Spent, &Spent { day: 0, amount: 0 });
        bump(&env);
        Ok(())
    }

    pub fn set_policy(env: Env, policy: Policy) -> Result<(), Error> {
        require_owner(&env);
        validate_policy(&policy)?;
        env.storage().instance().set(&DataKey::Policy, &policy);
        PolicyChanged { policy }.publish(&env);
        Ok(())
    }

    /// Replaces the device key (new or replaced device).
    pub fn rotate_key(env: Env, key: DeviceKey) -> Result<(), Error> {
        require_owner(&env);
        validate_key(&key)?;
        env.storage().instance().set(&DataKey::Key, &key);
        KeyRotated { key }.publish(&env);
        Ok(())
    }

    /// Removes the device key (lost or stolen device): every device payment fails from now on.
    pub fn revoke_key(env: Env) {
        require_owner(&env);
        env.storage().instance().remove(&DataKey::Key);
        KeyRevoked {}.publish(&env);
    }

    /// Owner withdrawal; device limits do not apply.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        require_owner(&env);
        if amount <= 0 {
            return Err(Error::AmountNotPositive);
        }
        let t: Address = env.storage().instance().get(&DataKey::Token).unwrap();
        token::Client::new(&env, &t).transfer(&env.current_contract_address(), &to, &amount);
        Withdrawn { to, amount }.publish(&env);
        Ok(())
    }

    /// Step 1 of an ownership hand-over; the new owner must call `accept_owner`.
    pub fn propose_owner(env: Env, new_owner: Address) {
        require_owner(&env);
        env.storage().instance().set(&DataKey::PendingOwner, &new_owner);
        OwnerProposed { new_owner }.publish(&env);
    }

    pub fn accept_owner(env: Env) -> Result<(), Error> {
        let s = env.storage().instance();
        let new_owner: Address = s.get(&DataKey::PendingOwner).ok_or(Error::NoPendingOwner)?;
        new_owner.require_auth();
        s.set(&DataKey::Owner, &new_owner);
        s.remove(&DataKey::PendingOwner);
        bump(&env);
        OwnerChanged { owner: new_owner }.publish(&env);
        Ok(())
    }

    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        require_owner(&env);
        env.deployer().update_current_contract(soroban_sdk::ContractExecutable::Wasm(wasm_hash));
    }

    /// Would a device payment of `amount` to `to` pass the limits right now? Read-only; returns the
    /// daily budget left after it. Devices call this (by simulation) before asking the chip to sign,
    /// because a rejection inside `__check_auth` only surfaces as a generic auth error.
    pub fn preflight(env: Env, to: Address, amount: i128) -> Result<i128, Error> {
        let s = env.storage().instance();
        if !s.has(&DataKey::Key) {
            return Err(Error::KeyRevoked);
        }
        let policy: Policy = s.get(&DataKey::Policy).unwrap();
        check_payment(&policy, &to, amount)?;
        let total = spent_today(&env).checked_add(amount).ok_or(Error::BadArguments)?;
        if total > policy.daily {
            return Err(Error::OverDailyLimit);
        }
        Ok(policy.daily - total)
    }

    /// The current device key; None after `revoke_key`.
    pub fn key(env: Env) -> Option<DeviceKey> {
        env.storage().instance().get(&DataKey::Key)
    }

    pub fn info(env: Env) -> WalletInfo {
        let s = env.storage().instance();
        WalletInfo {
            owner: s.get(&DataKey::Owner).unwrap(),
            key_active: s.has(&DataKey::Key),
            token: s.get(&DataKey::Token).unwrap(),
            policy: s.get(&DataKey::Policy).unwrap(),
            spent_today: spent_today(&env),
            day: today(&env),
        }
    }
}

#[contractimpl]
impl CustomAccountInterface for DeviceWallet {
    /// P-256: raw r‖s, low-S (Soroban rejects high-S). Ed25519: standard 64-byte signature.
    type Signature = BytesN<64>;
    type Error = Error;

    #[allow(non_snake_case)]
    fn __check_auth(env: Env, signature_payload: Hash<32>, signature: BytesN<64>, auth_contexts: Vec<Context>) -> Result<(), Error> {
        let s = env.storage().instance();
        let key: DeviceKey = s.get(&DataKey::Key).ok_or(Error::KeyRevoked)?;
        // Both verifiers trap on an invalid signature.
        match key {
            DeviceKey::P256(k) => env.crypto().secp256r1_verify(&k, &signature_payload, &signature),
            DeviceKey::Ed25519(k) => {
                let msg: Bytes = signature_payload.to_bytes().into();
                env.crypto().ed25519_verify(&k, &msg, &signature)
            }
        }

        let token: Address = s.get(&DataKey::Token).unwrap();
        let policy: Policy = s.get(&DataKey::Policy).unwrap();
        let me = env.current_contract_address();
        let transfer = symbol_short!("transfer");

        let mut payments: Vec<(Address, i128)> = Vec::new(&env);
        let mut total: i128 = 0;
        for ctx in auth_contexts.iter() {
            let Context::Contract(c) = ctx else {
                return Err(Error::ContextNotAllowed);
            };
            if c.contract != token || c.fn_name != transfer || c.args.len() != 3 {
                return Err(Error::ContextNotAllowed);
            }
            let from = Address::try_from_val(&env, &c.args.get_unchecked(0)).map_err(|_| Error::BadArguments)?;
            // SAC `transfer` takes a MuxedAddress; limits apply to the underlying account.
            let to = MuxedAddress::try_from_val(&env, &c.args.get_unchecked(1)).map_err(|_| Error::BadArguments)?.address();
            let amount = i128::try_from_val(&env, &c.args.get_unchecked(2)).map_err(|_| Error::BadArguments)?;
            if from != me {
                return Err(Error::BadArguments);
            }
            check_payment(&policy, &to, amount)?;
            total = total.checked_add(amount).ok_or(Error::BadArguments)?;
            payments.push_back((to, amount));
        }

        let spent = spent_today(&env).checked_add(total).ok_or(Error::BadArguments)?;
        if spent > policy.daily {
            return Err(Error::OverDailyLimit);
        }
        s.set(&DataKey::Spent, &Spent { day: today(&env), amount: spent });
        bump(&env);
        for (to, amount) in payments.iter() {
            DevicePayment { to, amount, spent_today: spent }.publish(&env);
        }
        Ok(())
    }
}

#[cfg(test)]
mod test;
#[cfg(test)]
mod test_e2e;
