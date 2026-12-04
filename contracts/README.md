# Soroban contracts

`device-wallet/`: smart wallet controlled by a key inside a secure element (P-256: ATECC608A, SE050;
Ed25519: SE050), with owner-set spending limits enforced on-chain (D-019, D-020).

```sh
cd contracts
cargo test                                                   # unit tests
stellar contract build --manifest-path device-wallet/Cargo.toml   # wasm in target/wasm32v1-none/release/
```

Toolchain: Rust with the `wasm32v1-none` target, soroban-sdk 30, stellar-cli 30
(`cargo install --locked stellar-cli --no-default-features` on the server).
