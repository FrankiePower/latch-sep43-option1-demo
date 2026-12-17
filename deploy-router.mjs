// Deploy the demo router (router/, built with "stellar contract build") to TESTNET. Keys stay in state/.
//   node deploy-router.mjs
import fs from 'node:fs';
import crypto from 'node:crypto';
import { S, NET, server, submit, link } from './src/net.mjs';
const STATE = new URL('./state/state.json', import.meta.url).pathname;
const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const funder = S.Keypair.fromSecret(st.keys.funder);
if (st.router) { console.log('router already deployed', st.router); process.exit(0); }
const wasm = fs.readFileSync(new URL('./router/target/wasm32v1-none/release/option1_router.wasm', import.meta.url));
const wasmHash = crypto.createHash('sha256').update(wasm).digest('hex');
async function send(op, label) {
  const acct = await server.getAccount(funder.publicKey());
  let tx = new S.TransactionBuilder(acct, { fee: S.BASE_FEE, networkPassphrase: NET }).addOperation(op).setTimeout(60).build();
  tx = await server.prepareTransaction(tx); tx.sign(funder);
  const r = await submit(tx); console.log(label, r.ok, link(r.hash), r.code);
  if (!r.ok) throw new Error(label + ' failed');
  return r;
}
await send(S.Operation.uploadContractWasm({ wasm }), 'upload router wasm ' + wasmHash);
const dep = await send(S.Operation.createCustomContract({ address: new S.Address(funder.publicKey()), wasmHash: Buffer.from(wasmHash, 'hex'),
  salt: crypto.randomBytes(32) }), 'deploy router');
const router = await server.getTransaction(dep.hash).then((t) => S.Address.fromScVal(t.returnValue).toString());
st.router = router; st.routerWasmHash = wasmHash; st.routerDeploy = { upload: null, deploy: dep.hash };
fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
console.log('router', router);
