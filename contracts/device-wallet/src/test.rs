extern crate std;

use super::*;
use ed25519_dalek::{Signer as _, SigningKey as EdKey};
use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature as P256Sig, SigningKey as P256Key};
use soroban_sdk::{
    auth::ContractContext,
    testutils::{Address as _, Events as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec, IntoVal, InvokeError, Symbol,
};

enum Signer {
    P256(P256Key),
    Ed(EdKey),
}

impl Signer {
    fn p256(seed: u8) -> Self {
        Signer::P256(P256Key::from_slice(&[seed; 32]).unwrap())
    }
    fn ed(seed: u8) -> Self {
        Signer::Ed(EdKey::from_bytes(&[seed; 32]))
    }
    fn key(&self, env: &Env) -> DeviceKey {
        match self {
            Signer::P256(k) => {
                let point = k.verifying_key().to_encoded_point(false);
                DeviceKey::P256(BytesN::from_array(env, point.as_bytes().try_into().unwrap()))
            }
            Signer::Ed(k) => DeviceKey::Ed25519(BytesN::from_array(env, &k.verifying_key().to_bytes())),
        }
    }
    fn sign(&self, env: &Env, payload: &[u8; 32]) -> BytesN<64> {
        match self {
            Signer::P256(k) => {
                let sig: P256Sig = k.sign_prehash(payload).unwrap();
                let sig = sig.normalize_s().unwrap_or(sig);
                BytesN::from_array(env, &sig.to_bytes().into())
            }
            Signer::Ed(k) => BytesN::from_array(env, &k.sign(payload).to_bytes()),
        }
    }
}

struct Setup {
    env: Env,
    wallet: Address,
    owner: Address,
    token: Address,
    payee: Address,
    signer: Signer,
}

fn setup_with(signer: Signer, payees_restricted: bool) -> Setup {
    let env = Env::default();
    let owner = Address::generate(&env);
    let payee = Address::generate(&env);
    let issuer = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(issuer).address();
    let payees = if payees_restricted { vec![&env, payee.clone()] } else { Vec::new(&env) };
    let policy = Policy { per_tx: 100, daily: 250, payees };
    let wallet = env.register(DeviceWallet, (owner.clone(), signer.key(&env), token.clone(), policy));
    Setup { env, wallet, owner, token, payee, signer }
}

fn setup(payees_restricted: bool) -> Setup {
    setup_with(Signer::p256(7), payees_restricted)
}

fn transfer_ctx(s: &Setup, from: &Address, to: &Address, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: s.token.clone(),
        fn_name: Symbol::new(&s.env, "transfer"),
        args: vec![&s.env, from.into_val(&s.env), to.into_val(&s.env), amount.into_val(&s.env)],
    })
}

type AuthResult = Result<(), Result<Error, InvokeError>>;

fn check_signed(s: &Setup, signer: &Signer, ctxs: Vec<Context>) -> AuthResult {
    let payload = [42u8; 32];
    let sig = signer.sign(&s.env, &payload);
    let payload: BytesN<32> = BytesN::from_array(&s.env, &payload);
    s.env.try_invoke_contract_check_auth::<Error>(&s.wallet, &payload, sig.into_val(&s.env), &ctxs)
}

fn pay(s: &Setup, to: &Address, amount: i128) -> AuthResult {
    check_signed(s, &s.signer, vec![&s.env, transfer_ctx(s, &s.wallet, to, amount)])
}

fn client(s: &Setup) -> DeviceWalletClient<'_> {
    DeviceWalletClient::new(&s.env, &s.wallet)
}

#[test]
fn p256_and_ed25519_devices_can_pay_within_limits() {
    for signer in [Signer::p256(7), Signer::ed(7)] {
        let s = setup_with(signer, true);
        assert_eq!(pay(&s, &s.payee, 60), Ok(()));
        let info = client(&s).info();
        assert_eq!(info.spent_today, 60);
        assert!(info.key_active);
        assert_eq!(client(&s).key(), Some(s.signer.key(&s.env)));
    }
}

#[test]
fn a_different_key_cannot_sign() {
    for (device, other) in [(Signer::p256(7), Signer::p256(8)), (Signer::ed(7), Signer::ed(8)), (Signer::ed(7), Signer::p256(7))] {
        let s = setup_with(device, true);
        let ctxs = vec![&s.env, transfer_ctx(&s, &s.wallet, &s.payee, 10)];
        assert!(check_signed(&s, &other, ctxs).is_err());
    }
}

#[test]
fn limits_are_enforced_and_the_daily_budget_resets() {
    let s = setup(true);
    let stranger = Address::generate(&s.env);
    assert_eq!(pay(&s, &s.payee, 101), Err(Ok(Error::OverPerTxLimit)));
    assert_eq!(pay(&s, &stranger, 10), Err(Ok(Error::PayeeNotAllowed)));
    assert_eq!(pay(&s, &s.payee, 0), Err(Ok(Error::AmountNotPositive)));
    assert_eq!(pay(&s, &s.payee, -5), Err(Ok(Error::AmountNotPositive)));
    assert_eq!(pay(&s, &s.payee, 100), Ok(()));
    assert_eq!(pay(&s, &s.payee, 100), Ok(()));
    assert_eq!(pay(&s, &s.payee, 51), Err(Ok(Error::OverDailyLimit)));
    assert_eq!(pay(&s, &s.payee, 50), Ok(()));
    assert_eq!(client(&s).info().spent_today, 250);
    s.env.ledger().with_mut(|l| l.timestamp += DAY_SECONDS);
    assert_eq!(client(&s).info().spent_today, 0);
    assert_eq!(pay(&s, &s.payee, 100), Ok(()));
}

#[test]
fn several_transfers_in_one_authorization_count_together() {
    let s = setup(false);
    let a = Address::generate(&s.env);
    let two = |x: i128, y: i128| vec![&s.env, transfer_ctx(&s, &s.wallet, &a, x), transfer_ctx(&s, &s.wallet, &s.payee, y)];
    assert_eq!(check_signed(&s, &s.signer, two(100, 100)), Ok(()));
    assert_eq!(check_signed(&s, &s.signer, two(30, 30)), Err(Ok(Error::OverDailyLimit)));
    assert_eq!(client(&s).info().spent_today, 200);
}

#[test]
fn only_token_transfers_from_the_wallet_are_allowed() {
    let s = setup(false);
    let someone = Address::generate(&s.env);
    let e = &s.env;
    let bad_from = vec![e, transfer_ctx(&s, &someone, &s.payee, 10)];
    assert_eq!(check_signed(&s, &s.signer, bad_from), Err(Ok(Error::BadArguments)));
    let call = |contract: &Address, f: &str, args: Vec<soroban_sdk::Val>| {
        vec![e, Context::Contract(ContractContext { contract: contract.clone(), fn_name: Symbol::new(e, f), args })]
    };
    let approve = call(&s.token, "approve", vec![e, s.wallet.into_val(e), s.payee.into_val(e), 10i128.into_val(e), 1000u32.into_val(e)]);
    assert_eq!(check_signed(&s, &s.signer, approve), Err(Ok(Error::ContextNotAllowed)));
    let other = call(&Address::generate(e), "transfer", vec![e, s.wallet.into_val(e), s.payee.into_val(e), 10i128.into_val(e)]);
    assert_eq!(check_signed(&s, &s.signer, other), Err(Ok(Error::ContextNotAllowed)));
    let own_admin = call(&s.wallet, "set_policy", vec![e]);
    assert_eq!(check_signed(&s, &s.signer, own_admin), Err(Ok(Error::ContextNotAllowed)));
    let short_args = call(&s.token, "transfer", vec![e, s.wallet.into_val(e), s.payee.into_val(e)]);
    assert_eq!(check_signed(&s, &s.signer, short_args), Err(Ok(Error::ContextNotAllowed)));
    // Any payee is fine when the allow-list is empty.
    assert_eq!(pay(&s, &someone, 10), Ok(()));
}

#[test]
fn preflight_reports_the_reason_without_changing_state() {
    let s = setup(true);
    let c = client(&s);
    let stranger = Address::generate(&s.env);
    assert_eq!(c.try_preflight(&s.payee, &101), Err(Ok(Error::OverPerTxLimit)));
    assert_eq!(c.try_preflight(&stranger, &1), Err(Ok(Error::PayeeNotAllowed)));
    assert_eq!(c.preflight(&s.payee, &100), 150);
    assert_eq!(c.info().spent_today, 0);
    assert_eq!(pay(&s, &s.payee, 100), Ok(()));
    assert_eq!(pay(&s, &s.payee, 100), Ok(()));
    assert_eq!(c.try_preflight(&s.payee, &51), Err(Ok(Error::OverDailyLimit)));
    assert_eq!(c.preflight(&s.payee, &50), 0);
}

#[test]
fn revoked_and_rotated_keys() {
    let s = setup(true);
    s.env.mock_all_auths();
    let c = client(&s);
    c.revoke_key();
    assert_eq!(c.key(), None);
    assert!(!c.info().key_active);
    assert_eq!(pay(&s, &s.payee, 10), Err(Ok(Error::KeyRevoked)));
    assert_eq!(c.try_preflight(&s.payee, &10), Err(Ok(Error::KeyRevoked)));

    let new = Signer::ed(9);
    c.rotate_key(&new.key(&s.env));
    let ctxs = || vec![&s.env, transfer_ctx(&s, &s.wallet, &s.payee, 10)];
    assert_eq!(check_signed(&s, &new, ctxs()), Ok(()));
    assert!(check_signed(&s, &s.signer, ctxs()).is_err());

    let bad = DeviceKey::P256(BytesN::from_array(&s.env, &[2u8; 65]));
    assert_eq!(c.try_rotate_key(&bad), Err(Ok(Error::InvalidKey)));
}

#[test]
fn admin_functions_need_the_owner() {
    let s = setup(true);
    let c = client(&s);
    let p = Policy { per_tx: 10, daily: 20, payees: Vec::new(&s.env) };
    assert!(c.try_set_policy(&p).is_err());
    assert!(c.try_revoke_key().is_err());
    assert!(c.try_withdraw(&s.owner, &1).is_err());

    s.env.mock_all_auths();
    c.set_policy(&p);
    assert_eq!(s.env.events().all().events().len(), 1);
    let auths = s.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, s.owner);
    assert_eq!(c.info().policy, p);
    let bad = Policy { per_tx: 30, daily: 20, payees: Vec::new(&s.env) };
    assert_eq!(c.try_set_policy(&bad), Err(Ok(Error::InvalidPolicy)));
}

#[test]
fn owner_withdraws_without_limits() {
    let s = setup(true);
    s.env.mock_all_auths();
    StellarAssetClient::new(&s.env, &s.token).mint(&s.wallet, &1_000);
    let c = client(&s);
    let dest = Address::generate(&s.env);
    c.withdraw(&dest, &900);
    let t = TokenClient::new(&s.env, &s.token);
    assert_eq!(t.balance(&dest), 900);
    assert_eq!(t.balance(&s.wallet), 100);
    assert_eq!(c.try_withdraw(&dest, &0), Err(Ok(Error::AmountNotPositive)));
}

#[test]
fn constructor_validates_policy_and_key() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let token = Address::generate(&env);
    let key = Signer::p256(1).key(&env);
    let bad_policy = Policy { per_tx: 0, daily: 10, payees: Vec::new(&env) };
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(DeviceWallet, (owner.clone(), key.clone(), token.clone(), bad_policy))
    }));
    assert!(r.is_err());
}

#[test]
fn ownership_hand_over_takes_two_steps() {
    let s = setup(true);
    let c = client(&s);
    let next = Address::generate(&s.env);
    assert_eq!(c.try_accept_owner(), Err(Ok(Error::NoPendingOwner)));
    assert!(c.try_propose_owner(&next).is_err()); // needs the current owner
    s.env.mock_all_auths();
    c.propose_owner(&next);
    assert_eq!(c.info().owner, s.owner);
    c.accept_owner();
    assert_eq!(s.env.auths()[0].0, next);
    assert_eq!(c.info().owner, next);
    assert_eq!(c.try_accept_owner(), Err(Ok(Error::NoPendingOwner)));
}

#[test]
fn payee_list_is_capped() {
    let s = setup(true);
    s.env.mock_all_auths();
    let c = client(&s);
    let mut payees = Vec::new(&s.env);
    for _ in 0..MAX_PAYEES {
        payees.push_back(Address::generate(&s.env));
    }
    c.set_policy(&Policy { per_tx: 10, daily: 20, payees: payees.clone() });
    payees.push_back(Address::generate(&s.env));
    assert_eq!(c.try_set_policy(&Policy { per_tx: 10, daily: 20, payees }), Err(Ok(Error::InvalidPolicy)));
}
