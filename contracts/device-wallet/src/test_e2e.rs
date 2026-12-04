//! End-to-end auth tests: real SAC token, real signed Soroban authorization entries (not
//! `try_invoke_contract_check_auth`), so the host's nonce, payload and context handling is exercised.
extern crate std;

use super::*;
use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature as P256Sig, SigningKey as P256Key};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    xdr::{self, Limits, WriteXdr},
    IntoVal,
};

#[contract]
pub struct Caller;

#[contractimpl]
impl Caller {
    /// Two wallet transfers inside one transaction.
    pub fn pay_twice(env: Env, token: Address, wallet: Address, to: Address, a1: i128, a2: i128) {
        let t = token::Client::new(&env, &token);
        t.transfer(&wallet, &to, &a1);
        t.transfer(&wallet, &to, &a2);
    }
}

struct World {
    env: Env,
    key: P256Key,
    wallet: Address,
    token: Address,
    to: Address,
}

fn world(payees_restricted: bool) -> World {
    let env = Env::default();
    env.ledger().set_timestamp(DAY_SECONDS * 10 + 5);
    let key = P256Key::from_slice(&[7; 32]).unwrap();
    let point = key.verifying_key().to_encoded_point(false);
    let dk = DeviceKey::P256(BytesN::from_array(&env, point.as_bytes().try_into().unwrap()));
    let owner = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(Address::generate(&env)).address();
    let to = Address::generate(&env);
    let payees = if payees_restricted { soroban_sdk::vec![&env, to.clone()] } else { Vec::new(&env) };
    let wallet = env.register(DeviceWallet, (owner, dk, token.clone(), Policy { per_tx: 100, daily: 150, payees }));
    env.mock_all_auths();
    StellarAssetClient::new(&env, &token).mint(&wallet, &10_000);
    World { env, key, wallet, token, to }
}

fn entry(w: &World, to_val: xdr::ScVal, amount: i128, nonce: i64) -> xdr::SorobanAuthorizationEntry {
    let invocation = xdr::SorobanAuthorizedInvocation {
        function: xdr::SorobanAuthorizedFunction::ContractFn(xdr::InvokeContractArgs {
            contract_address: (&w.token).try_into().unwrap(),
            function_name: "transfer".try_into().unwrap(),
            args: std::vec![
                xdr::ScVal::Address((&w.wallet).try_into().unwrap()),
                to_val,
                xdr::ScVal::I128(xdr::Int128Parts { hi: (amount >> 64) as i64, lo: amount as u64 }),
            ]
            .try_into()
            .unwrap(),
        }),
        sub_invocations: Default::default(),
    };
    let exp = w.env.ledger().sequence() + 100;
    let pre = xdr::HashIdPreimage::SorobanAuthorization(xdr::HashIdPreimageSorobanAuthorization {
        network_id: xdr::Hash(w.env.ledger().network_id().to_array()),
        nonce,
        signature_expiration_ledger: exp,
        invocation: invocation.clone(),
    });
    let payload: [u8; 32] = Sha256::digest(pre.to_xdr(Limits::none()).unwrap()).into();
    let sig: P256Sig = w.key.sign_prehash(&payload).unwrap();
    let sig = sig.normalize_s().unwrap_or(sig);
    xdr::SorobanAuthorizationEntry {
        credentials: xdr::SorobanCredentials::Address(xdr::SorobanAddressCredentials {
            address: (&w.wallet).try_into().unwrap(),
            nonce,
            signature_expiration_ledger: exp,
            signature: xdr::ScVal::Bytes(sig.to_bytes().to_vec().try_into().unwrap()),
        }),
        root_invocation: invocation,
    }
}

#[test]
fn real_transfers_replay_and_multi_entry_accounting() {
    let w = world(false);
    let tc = TokenClient::new(&w.env, &w.token);
    let wc = DeviceWalletClient::new(&w.env, &w.wallet);
    let to_val: xdr::ScVal = (&w.to).try_into().unwrap();

    w.env.set_auths(&[entry(&w, to_val.clone(), 100, 1)]);
    tc.transfer(&w.wallet, &w.to, &100);
    assert_eq!(tc.balance(&w.to), 100);
    assert_eq!(wc.info().spent_today, 100);

    // Same nonce again: rejected by the host.
    w.env.set_auths(&[entry(&w, to_val.clone(), 50, 1)]);
    assert!(tc.try_transfer(&w.wallet, &w.to, &50).is_err());

    // Two entries in one transaction count together: 100 + 30 + 30 > 150, everything rolls back.
    let caller = CallerClient::new(&w.env, &w.env.register(Caller, ()));
    w.env.set_auths(&[entry(&w, to_val.clone(), 30, 2), entry(&w, to_val.clone(), 30, 3)]);
    assert!(caller.try_pay_twice(&w.token, &w.wallet, &w.to, &30, &30).is_err());
    assert_eq!(wc.info().spent_today, 100);
    assert_eq!(tc.balance(&w.to), 100);

    w.env.set_auths(&[entry(&w, to_val.clone(), 25, 4), entry(&w, to_val, 25, 5)]);
    caller.pay_twice(&w.token, &w.wallet, &w.to, &25, &25);
    assert_eq!(wc.info().spent_today, 150);
    assert_eq!(tc.balance(&w.to), 150);
}

#[test]
fn muxed_recipient_is_checked_against_its_account() {
    // Real G-account payees need trustlines, so this one drives __check_auth directly with the
    // MuxedAddress argument exactly as the SAC passes it.
    let w = world(false);
    let account = |k: u8| xdr::ScAddress::Account(xdr::AccountId(xdr::PublicKey::PublicKeyTypeEd25519(xdr::Uint256([k; 32]))));
    let muxed = |k: u8| xdr::ScAddress::MuxedAccount(xdr::MuxedEd25519Account { id: 9, ed25519: xdr::Uint256([k; 32]) });
    let payee = Address::try_from_val(&w.env, &xdr::ScVal::Address(account(5))).unwrap();
    DeviceWalletClient::new(&w.env, &w.wallet).set_policy(&Policy { per_tx: 100, daily: 150, payees: soroban_sdk::vec![&w.env, payee] });

    let check = |to: xdr::ScAddress| {
        let to = MuxedAddress::try_from_val(&w.env, &xdr::ScVal::Address(to)).unwrap();
        let ctx = Context::Contract(soroban_sdk::auth::ContractContext {
            contract: w.token.clone(),
            fn_name: soroban_sdk::Symbol::new(&w.env, "transfer"),
            args: soroban_sdk::vec![&w.env, w.wallet.into_val(&w.env), to.into_val(&w.env), 10i128.into_val(&w.env)],
        });
        let payload = [1u8; 32];
        let sig: P256Sig = w.key.sign_prehash(&payload).unwrap();
        let sig = sig.normalize_s().unwrap_or(sig);
        let sig: BytesN<64> = BytesN::from_array(&w.env, &sig.to_bytes().into());
        w.env.try_invoke_contract_check_auth::<Error>(
            &w.wallet,
            &BytesN::from_array(&w.env, &payload),
            sig.into_val(&w.env),
            &soroban_sdk::vec![&w.env, ctx],
        )
    };
    assert_eq!(check(account(5)), Ok(()));
    assert_eq!(check(muxed(5)), Ok(()));
    assert_eq!(check(muxed(3)), Err(Ok(Error::PayeeNotAllowed)));
    assert_eq!(check(account(3)), Err(Ok(Error::PayeeNotAllowed)));
}
