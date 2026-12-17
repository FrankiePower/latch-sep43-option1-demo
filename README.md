# SEP-43 #1928 "option 1" demo for Latch (Stellar testnet)

A runnable test of **option 1**: `getAddress()` returns `{ address, sourceAccount? }`. For a contract wallet (C), the dapp builds the transaction with our **G** as the transaction source. The wallet then signs twice: the passkey signs the C's auth entry, and our channel G signs the envelope.

Everything runs on **testnet**, using Latch's real contracts (latch-smart-account and webauthn-verifier from latch-contracts @7b2e669). The passkey account is the same one used in the Trustless Work proof run.

| | |
|---|---|
| Wallet C (passkey account) | `CAUVC62UDX7LY55M2TM5ZDVCRDHSKBDE7CBNQKMC6G5LNQRB743RHAQY` |
| WebAuthn verifier | `CBG6IBJIQASAFNT3IVN7MFNM6CYW27FPFGDDXJW7LN5UGNUHQIL3WXUZ` |
| Channel pool (relayer Gs) | `GCZF2H…KEHT`, `GDYU6Z…SJK2`, `GBYG2M…VY7V` (lease TTL 30 s) |
| Fee cap | 1 XLM per transaction |

## Flow

```mermaid
sequenceDiagram
  participant D as Dapp
  participant W as Latch wallet
  participant R as Relayer (channel pool)
  participant N as Stellar RPC
  D->>W: getAddress()
  W->>R: lease a channel G (30 s)
  W-->>D: { address: C, sourceAccount: G }
  D->>N: getAccount(G)
  D->>D: build tx (source G, sequence n+1), call transfer(C, to, amt)
  D->>N: simulate / prepareTransaction (auth entry for C)
  D->>W: signTransaction(xdr)
  W->>W: validateOption1Tx (when ON)
  W->>W: passkey signs C's auth entry
  W->>N: re-simulate (enforcing) and rebuild with the same source, sequence and timebounds
  W->>R: channel G signs the envelope
  W-->>D: signedTxXdr
  D->>N: sendTransaction
```

## Results (real testnet runs, 17 Dec 2026)

| # | Scenario | Validation | Expected | Actual | Tx |
|---|---|---|---|---|---|
| 1 | Happy path: C sends 1 XLM, source = leased channel, auth = passkey | ON | success | ✅ success (fee 0.00128 XLM) | [ff296d10…](https://stellar.expert/explorer/testnet/tx/ff296d10643d3444772c066b8ee36c8d1984e3c222f35ae670c46ea92157d680) |
| 2a | Drain A: dapp asks the wallet to sign a classic payment with no op source | OFF | channel drained | ✅ channel −100 XLM, attacker +100 XLM | [2640ad72…](https://stellar.expert/explorer/testnet/tx/2640ad72bacc0dc2f3be7014305536485227b11357f1e7cc074449b924f88669) |
| 2b | Drain A | ON | refused | ✅ refused before signing: "op type payment not allowed" | – |
| 2c | Drain A, hidden in one tx (C transfer + payment) | OFF | network refuses | ✅ simulation error, and submission gives `txMalformed` | [f02d35c9…](https://stellar.expert/explorer/testnet/tx/f02d35c96d041df2b4b17006f1b1fb43909c93db4c015dd4813acabd7dc2f900) (rejected) |
| 3a | Drain B: `native.transfer(channelG, attacker, 100)` using SOURCE_ACCOUNT credentials | OFF | channel drained | ✅ channel −100 XLM, attacker +100 XLM | [354e800e…](https://stellar.expert/explorer/testnet/tx/354e800e875128bf6f220fc31cc7b7022a1456ea03c12c47ba149a3ddd3843cb) |
| 3b | Drain B | ON | refused | ✅ refused: SOURCE_ACCOUNT credentials, no auth entry for C | – |
| 4a | Fee grab: 50 XLM inclusion bid + 50 XLM resource fee + inflated resources | OFF | lands | ✅ lands; **signed max fee 100 XLM, actually charged 0.0085 XLM** | [411fa692…](https://stellar.expert/explorer/testnet/tx/411fa69286f802ec31a8885560814a1ae03ed983e5aa72d50c76d33636422e3f) |
| 4b | Fee grab | ON | refused | ✅ refused: fee 100 XLM > 1 XLM cap | – |
| 5a | Stale lease: A stalls past 30 s, B gets the same channel and submits first | OFF | A gets `txBadSeq` | ✅ B success; A `txBadSeq` | B [e5719839…](https://stellar.expert/explorer/testnet/tx/e57198394ec72c1203eb1d047f9100c762d86bc60a6cfff5e6bd26d37bc262c7), A [fa20aed4…](https://stellar.expert/explorer/testnet/tx/fa20aed41a762d51b262a1a268c129b2736782ef0a4984ed6e6b664d68d58209) (rejected) |
| 5b | Stale lease | ON | A refused | ✅ B success; A refused before signing (its channel now belongs to B) | B [2e50bace…](https://stellar.expert/explorer/testnet/tx/2e50bace4f19fbdfc4788e7ed86bd2d2835cb8182bf8a3ace6b71d5eb389a4cb) |
| 5c | A is signed inside its lease but only submits after B reused the channel | ON | A fails harmlessly | ✅ B success; A `txTooLate` (timebounds ended with the lease) | B [2320d924…](https://stellar.expert/explorer/testnet/tx/2320d924813748e83f9a2d4995a7700c22257c3a7abaf4b7b2f776e01f544ef1), A [f533a42a…](https://stellar.expert/explorer/testnet/tx/f533a42a0d64ff03ab4f1ed6a09be090f9f3150ca8a27fe7c01df82dea037955) (rejected) |
| 5d | Two dapps share one source G and build at the same time (same sequence) | ON, shared-G mode | one lands, one can't | ✅ Y success. X was accepted as PENDING and then silently dropped; its retry gave `txBadSeq` | Y [c60b2978…](https://stellar.expert/explorer/testnet/tx/c60b297883a2c1096b75bfcaa165915d42c4f5386a39e2a883e43fff742e3307), X [c6060a90…](https://stellar.expert/explorer/testnet/tx/c6060a90356ff3937a9c25a70ad785b233e116f71ea2a390858452d956c9fe12) (never landed) |

"(rejected)" means the network refused the transaction at submission, so it never entered a ledger and stellar.expert has no page for it. For those rows, the `feeCharged` value in results.json is the maximum fee taken from the error result. Nothing was actually charged.

## Scenario 6: nested calls (overcat's router test), validation ON

Router contract (source in `router/src/lib.rs`, soroban-sdk 26.1.0): `CC6RXS4VA67SVZ4RDG3DLTU5KOFFLPJD2GUIGHTGUCZ6UEP6WJXYCPLU`, deployed in [f96e2690…](https://stellar.expert/explorer/testnet/tx/f96e269001ffe5719b9093244047bd1ce6ac9de7a681d5b1e985a12295024a95). It has overcat's three functions plus `pay_cosigned`, a two-party variant where a separate approver G must also authorize. Run with `node nested.mjs`.

| # | Call (from = passkey C, 1 XLM) | Lands under option 1? | Root of C's auth entry | Latch `__check_auth` accepts? | Could an option-2 wallet rebuild the call from the entry alone? | Tx |
|---|---|---|---|---|---|---|
| 6a | `pay_checked` (`from.require_auth()`) | ✅ success | `router.pay_checked(token, C, to, 1)` → `token.transfer(C, to, 1)` | ✅ yes | **Yes**: the root is the call, with all 4 args | [78899dc5…](https://stellar.expert/explorer/testnet/tx/78899dc5d5c34be9fa5892c0b7e775afc5a968d381adf9edb323b4130449411b) |
| 6b | `pay_args` (`require_auth_for_args((amount,))`) | ✅ success | `router.pay_args(1)` → `token.transfer(C, to, 1)` | ✅ yes | **No**: the root is the router call but carries only the amount; token, from and to are missing | [a8274bf8…](https://stellar.expert/explorer/testnet/tx/a8274bf8d6558969a4a1305eab8e72f23ebc16fc8976a803c8b72d3285246df3) |
| 6c | `pay` (only the token calls `require_auth`) | ✅ success, **but only if the dapp simulates with `authMode: "record_allow_nonroot"`** | `token.transfer(C, to, 1)` (non-root authorization; the router is not in the entry) | ✅ yes, the non-root entry was accepted | **No**: the root is the token's transfer, and the router isn't mentioned | [3a7a91e7…](https://stellar.expert/explorer/testnet/tx/3a7a91e7173124845c7cd2f45a793fecec5ceecf59a9ae2bfc5b65a2954de52f) |
| 6d | `pay_cosigned` (C + approver G) | ✅ success: the approver G signed its own entry first, then the wallet signed C's entry and the envelope | `router.pay_cosigned(token, C, approver, to, 1)` → `token.transfer(...)`; 2 entries in the tx | ✅ yes | Partly: C's root has the full call, but one `signAuthEntry` call can't carry the approver's entry | [c6cc8b45…](https://stellar.expert/explorer/testnet/tx/c6cc8b457afc79f124d3a371449b2d5ed65965e3aaa98783181dd61129460d43) |
| 6d-neg | same, approver entry left unsigned | stopped inside the wallet: its enforcing re-simulation failed with `Error(Auth, InvalidAction)`, so nothing was signed or submitted | – | – | – | – (no tx) |

Notes:
- **6c and the dapp:** the default `prepareTransaction()` fails for `pay` with `HostError: Error(Auth, InvalidAction)`. `prepareTransaction` has no `authMode` parameter, so the dapp must call `simulateTransaction(tx, undefined, "record_allow_nonroot")` itself and assemble the result with `assembleTransaction`. The dapp has to know to do this, and only when the contract authorizes the user without a top-level `require_auth`. That burden falls on the dapp under option 1, and on the wallet under options 2 and 3. This is the non-root case overcat called "less common".
- **Latch's account** accepted every entry shape, including the non-root one in 6c. Its admin rule has no policies attached, so a policy that restricts which contracts a signer may call (a function- or contract-scoped context rule) was not tested here.
- **The wallet keeps the other party's entry.** In 6d the approver's signed entry survived the wallet's enforcing re-simulation and rebuild unchanged, and both entries were signed in the submitted tx.
- **Takeaway:** under option 1 the dapp builds the whole transaction, so nested and partial authorization and multi-party entries all work. The wallet only signs the entries that belong to its C. Options 1 and 3 both give the signing party the full call. Option 2 (the wallet gets only the auth entry) can't rebuild 6b or 6c, and has no place for a second party's entry as in 6d. The problems option 1 does have are the ones from scenarios 2 to 5: draining, the fee cap, and leases and sequence numbers.

## What `validateOption1Tx` checks (src/wallet.mjs)

1. No fee-bump envelopes.
2. The tx source is the channel leased to **this** session, the lease hasn't expired, and the sequence number is the one leased.
3. `timebounds.maxTime` is set and is no later than the lease expiry. This is what makes 5c safe: a stale signed tx can't land after the channel is reused.
4. Exactly one operation, which must be `InvokeHostFunction` → `invokeContract`, with no explicit op source.
5. No auth entry uses `SOURCE_ACCOUNT` credentials, there is at least one address-credential entry for the wallet's C, and none of our relayer Gs is asked to authorize.
6. Total fee (inclusion fee + resource fee) is at most the cap. This is checked again after the wallet re-simulates.

## Surprises and notes

- **The fee grab costs little on today's testnet.** We signed a transaction with a 100 XLM max fee, but only 0.0085 XLM was charged (6.7× a normal transfer). Unused refundable resource fee is refunded, and the inclusion fee is charged at the going rate, not the bid. The real exposure is surge pricing and inflated non-refundable resources. The cap is still needed, because the wallet signs the *maximum*.
- **Drain A can't hide inside a contract call.** Soroban transactions must contain exactly one operation (2c: simulation error, then `txMalformed`). So the realistic Drain A is a separate classic transaction that the dapp asks the wallet to sign. A naive wallet that signs any tx whose source is its channel gets drained (2a).
- **Drain B works exactly as described.** Simulation gives the channel's `transfer` an auth entry with `SOURCE_ACCOUNT` credentials, so the envelope signature alone authorizes it (3a). A malicious contract could also take the channel G as an argument and do this inside a call that looks harmless.
- **Sharing one G doesn't fail cleanly (5d).** In one run the loser got `TRY_AGAIN_LATER` from RPC. In the recorded run it was accepted as PENDING and then silently dropped, and only a retry showed `txBadSeq`. So a dapp may simply see a transaction that never confirms.
- **Leases need a field option 1 doesn't have.** To be safe, the dapp's timebounds must end before the lease does (rule 3). But `getAddress` gives the dapp no lease expiry. Here the demo dapp uses a 20 s timeout against a 30 s lease. Real dapps default to around 300 s, which would be refused (5b) or would collide (5a). That's a concrete gap to raise in #1928.
- **The wallet still has to rebuild the dapp's tx.** The dapp simulates before the passkey signs, so the wallet re-simulates in enforcing mode and rebuilds with the same source, sequence, timebounds and memo. In practice the dapp doesn't fully control the final transaction under option 1 either.
- In 5b the refusal reason is "not leased to this session", because the channel had already been re-leased to B by the time A came back. Without B it would say "lease expired".
- The passkey is a software P-256 key: the private key of the same CDP virtual-authenticator credential registered in the Trustless Work proof run. The WebAuthn encoding mirrors `tw-escrow-proof/passkey/core.mjs`. stellar-sdk 17.5.0 represents XDR as plain objects, and simulation now returns `sorobanCredentialsAddressV2` entries.
- The passkey account and verifier instances have about 6.9 days of TTL left (as of 17 Dec). They weren't extended.

## Reproducing

`setup.mjs` reads the passkey account and P-256 credential from a sibling `../tw-escrow-proof/state/state.json`, produced by the passkey run in [latch-trustless-work-proof](https://github.com/FrankiePower/latch-trustless-work-proof) (branch `passkey-run`).

## Run it

```bash
npm install
node setup.mjs        # keys in state/ (gitignored), friendbot, funds C with 200 XLM
node run.mjs          # scenarios 1-5 -> results.json, or: node run.mjs 1 3a 5d
node deploy-router.mjs # once: deploy the nested-call router
node nested.mjs       # scenario 6 (nested calls)
```

Files: `src/dapp.mjs` (option-1 dapp), `src/wallet.mjs` (wallet, relayer, `validateOption1Tx`), `src/passkey.mjs`, `src/net.mjs`, `results.json`, `run-log.txt`.
