// Testnet plumbing. Stellar TESTNET only.
import * as S from '@stellar/stellar-sdk';
export { S };
export const NET = S.Networks.TESTNET;
if (NET !== 'Test SDF Network ; September 2015') throw new Error('testnet only');
export const server = new S.rpc.Server('https://soroban-testnet.stellar.org');
export const HORIZON = 'https://horizon-testnet.stellar.org';
export const NATIVE = S.Asset.native().contractId(NET); // native XLM Stellar Asset Contract
export const link = (h) => 'https://stellar.expert/explorer/testnet/tx/' + h;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const addr = (a) => new S.Address(a).toScVal();
export const i128 = (v) => S.nativeToScVal(BigInt(v), { type: 'i128' });
export const XLM = (n) => BigInt(Math.round(Number(n) * 1e7)); // XLM -> stroops

export async function friendbot(pk) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch('https://friendbot.stellar.org/?addr=' + pk);
    if (r.ok) return true;
    const t = await r.text();
    if (/already funded|createAccountAlreadyExist|op_already_exists/i.test(t)) return true;
    await sleep(4000);
  }
  throw new Error('friendbot failed for ' + pk);
}
export async function xlmBalance(g) {
  const r = await fetch(HORIZON + '/accounts/' + g);
  if (!r.ok) return null;
  return (await r.json()).balances.find((b) => b.asset_type === 'native').balance;
}
/** native XLM balance of any address (G or C) via the SAC, in XLM */
export async function sacBalance(who, viewerG) {
  const acct = await server.getAccount(viewerG);
  const tx = new S.TransactionBuilder(acct, { fee: '100', networkPassphrase: NET })
    .addOperation(new S.Contract(NATIVE).call('balance', addr(who))).setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (S.rpc.Api.isSimulationError(sim)) throw new Error('balance: ' + sim.error);
  return (Number(S.scValToNative(sim.result.retval)) / 1e7).toFixed(7);
}
async function waitTx(h) {
  for (let i = 0; i < 60; i++) {
    const r = await server.getTransaction(h);
    if (r.status !== 'NOT_FOUND') return r;
    await sleep(1500);
  }
  return { status: 'NOT_FOUND' }; // accepted by RPC as PENDING but never made it into a ledger
}
const safe = (f) => { try { return f(); } catch { return undefined; } };
// ---- XDR helpers (stellar-sdk 17 exposes XDR as plain objects with a 'type' discriminator) ----
export const credType = (e) => e.credentials.type; // sorobanCredentialsSourceAccount | sorobanCredentialsAddress | ...AddressV2 | ...AddressWithDelegates
export function credAddr(e) {
  const c = e.credentials; const a = c.address || c.addressV2 || c.addressWithDelegates?.addressCredentials || c.addressWithDelegates;
  return a?.address ? S.Address.fromScAddress(a.address).toString() : null;
}
export const fnName = (inv) => String(inv.function?.contractFn?.functionName ?? '?');
export function sorobanDataOf(tx) { const ext = tx.toEnvelope().v1.tx.ext; return ext?.type === 'sorobanData' ? ext.sorobanData : null; }
// walk a TransactionResult down its first nested union to a readable code chain, e.g. txFailed/opInner/invokeHostFunctionTrapped
function typeChain(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 8) return [];
  const here = typeof o.type === 'string' ? [o.type] : [];
  for (const [k, v] of Object.entries(o)) { if (k === 'type') continue; if (Array.isArray(v)) { if (v[0]) return here.concat(typeChain(v[0], depth + 1)); } else if (v && typeof v === 'object') { const sub = typeChain(v, depth + 1); if (sub.length) return here.concat(sub); } }
  return here;
}
const resCode = (res) => safe(() => res.result.type);
const opCode = (res) => safe(() => typeChain(res.result).slice(1).join('/') || undefined);
/** Submit and wait. Returns the real network verdict. */
export async function submit(tx) {
  const sent = await server.sendTransaction(tx);
  if (sent.status === 'ERROR') {
    return { ok: false, stage: 'rejected at submission (never entered a ledger)', hash: sent.hash,
      code: resCode(sent.errorResult), opCode: opCode(sent.errorResult),
      feeCharged: safe(() => sent.errorResult.feeCharged.toString()) };
  }
  if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') return { ok: false, stage: 'send:' + sent.status, hash: sent.hash };
  const r = await waitTx(sent.hash);
  if (r.status === 'NOT_FOUND') return { ok: false, stage: 'accepted as ' + sent.status + ' by RPC, then silently dropped (not in any ledger after ~90s)', sendStatus: sent.status, hash: sent.hash, code: 'dropped' };
  return { ok: r.status === 'SUCCESS', stage: 'ledger', status: r.status, hash: sent.hash, ledger: r.ledger, link: link(sent.hash),
    code: resCode(r.resultXdr), opCode: opCode(r.resultXdr),
    feeCharged: safe(() => r.resultXdr.feeCharged.toString()) };
}
