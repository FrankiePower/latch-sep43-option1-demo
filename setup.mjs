// One-time testnet setup. Keys live in state/ (gitignored) and are never printed.
//   node setup.mjs
import fs from 'node:fs';
import { S, NET, server, NATIVE, addr, i128, XLM, friendbot, sacBalance, submit } from './src/net.mjs';
const STATE = new URL('./state/state.json', import.meta.url).pathname;
const OLD = new URL('../tw-escrow-proof/state/state.json', import.meta.url).pathname;
fs.mkdirSync(new URL('./state', import.meta.url).pathname, { recursive: true });

let st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
if (!st.passkey) {
  const v3 = JSON.parse(fs.readFileSync(OLD, 'utf8')).v3;
  if (!v3?.P || !v3?.passkeyCredential?.privateKey) throw new Error('passkey account P not found in tw-escrow-proof state');
  st.C = v3.P; st.verifier = v3.latchVerifier;
  st.passkey = { privateKeyPkcs8B64: v3.passkeyCredential.privateKey, rpId: v3.passkeyCredential.rpId, origin: 'http://localhost:8787',
    keyDataHex: v3.passkey.keyDataHex, signCount: v3.passkeyCredential.signCount || 1 };
}
st.keys ??= {};
for (const k of ['funder', 'ch0', 'ch1', 'ch2', 'recipient', 'attacker']) st.keys[k] ??= S.Keypair.random().secret();
fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
const K = Object.fromEntries(Object.entries(st.keys).map(([k, v]) => [k, S.Keypair.fromSecret(v)]));
for (const [k, kp] of Object.entries(K)) { await friendbot(kp.publicKey()); console.log('funded', k, kp.publicKey()); }

// TTL of the passkey account and verifier
const lat = (await server.getLatestLedger()).sequence;
for (const [n, c] of [['C (passkey account P)', st.C], ['webauthn verifier', st.verifier]]) {
  const e = await server.getContractData(c, S.xdr.ScVal.scvLedgerKeyContractInstance(), S.rpc.Durability.Persistent);
  console.log(n, c, 'instance live for ~' + ((e.liveUntilLedgerSeq - lat) * 5 / 86400).toFixed(1) + ' days');
}
// give C some XLM (native SAC balance)
const bal = Number(await sacBalance(st.C, K.funder.publicKey()));
console.log('C XLM balance', bal);
if (bal < 50) {
  const acct = await server.getAccount(K.funder.publicKey());
  let tx = new S.TransactionBuilder(acct, { fee: S.BASE_FEE, networkPassphrase: NET })
    .addOperation(new S.Contract(NATIVE).call('transfer', addr(K.funder.publicKey()), addr(st.C), i128(XLM(200)))).setTimeout(60).build();
  tx = await server.prepareTransaction(tx); tx.sign(K.funder);
  const r = await submit(tx); console.log('fund C with 200 XLM:', r.ok, r.link);
  st.fundC = { hash: r.hash, ok: r.ok }; fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
}
console.log('C XLM balance now', await sacBalance(st.C, K.funder.publicKey()));
