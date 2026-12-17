// Scenario 6: nested calls through SEP-43 #1928 option 1, with Latch's passkey account C. Validation ON. TESTNET.
//   node nested.mjs
import fs from 'node:fs';
import { S, NET, server, NATIVE, addr, i128, XLM, sleep, xlmBalance, sacBalance, submit, link, credType, credAddr } from './src/net.mjs';
import { SoftwarePasskey } from './src/passkey.mjs';
import { Relayer, LatchWallet } from './src/wallet.mjs';
import { Dapp } from './src/dapp.mjs';
const TB = S.TransactionBuilder;
const STATE = new URL('./state/state.json', import.meta.url).pathname;
const RESULTS = new URL('./results.json', import.meta.url).pathname;
const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const K = Object.fromEntries(Object.entries(st.keys).map(([k, v]) => [k, S.Keypair.fromSecret(v)]));
const G = (k) => K[k].publicKey();
const ROUTER = st.router;
const LEASE_TTL_MS = 30_000;
const passkey = new SoftwarePasskey(st.passkey);
const relayer = new Relayer({ channels: [K.ch0, K.ch1, K.ch2], leaseTtlMs: LEASE_TTL_MS });
const log = (...a) => console.log(...a);
const wallet = () => new LatchWallet({ C: st.C, verifier: st.verifier, passkey, relayer, validation: true, feeCapStroops: XLM(1), log });
const reset = () => relayer.channels.forEach((c) => { c.lease = null; });
const bal = async (who) => (who.startsWith('C') ? sacBalance(who, G('funder')) : xlmBalance(who));
const short = (r) => r && ({ ok: r.ok, stage: r.stage, code: r.code, opCode: r.opCode, hash: r.hash, link: r.stage === 'ledger' ? link(r.hash) : undefined, feeCharged: r.feeCharged });
const shortAddr = (a) => (a === ROUTER ? 'router' : a === NATIVE ? 'nativeXLM' : a === st.C ? 'C' : Object.entries(K).find(([, k]) => k.publicKey() === a)?.[0] ?? a);
function fmtArg(v) { if (typeof v === 'string' && /^[GC][A-Z2-7]{55}$/.test(v)) return shortAddr(v); if (typeof v === 'bigint') return (Number(v) / 1e7) + ' XLM'; return JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x); }
/** readable auth tree */
export function tree(inv, d = 0) {
  const f = inv.function.contractFn;
  const line = '  '.repeat(d) + shortAddr(S.Address.fromScAddress(f.contractAddress).toString()) + '.' + f.functionName + '(' + f.args.map((a) => fmtArg(S.scValToNative(a))).join(', ') + ')';
  return [line, ...(inv.subInvocations || []).flatMap((s) => tree(s, d + 1))];
}
const entrySummary = (e) => ({ credentials: credType(e), address: credAddr(e) ? shortAddr(credAddr(e)) : null, signed: credType(e) !== 'sorobanCredentialsSourceAccount' && (e.credentials.addressV2 || e.credentials.address)?.signature?.type !== 'scvVoid', root: tree(e.rootInvocation) });

/**
 * The dapp's prepare step, with an optional simulation auth mode. prepareTransaction() has no authMode parameter,
 * so for "record_allow_nonroot" the dapp must call simulateTransaction itself and assemble with assembleTransaction.
 */
async function prepare(tx, authMode) {
  if (!authMode) { try { return { tx: await server.prepareTransaction(tx) }; } catch (e) { return { error: String(e.message || e).split('\n')[0].slice(0, 200) }; } }
  const sim = await server.simulateTransaction(tx, undefined, authMode);
  if (S.rpc.Api.isSimulationError(sim)) return { error: String(sim.error).split('\n')[0].slice(0, 200) };
  return { tx: S.rpc.assembleTransaction(tx, sim).build() };
}
async function trySign(dapp, tx) {
  try { const s = await dapp.sign(tx); return { signed: true, xdr: s.signedTxXdr }; }
  catch (e) { return { signed: false, code: e.code, error: e.message, reasons: e.reasons }; }
}

/** Run one call through the option-1 flow. before(tx, dapp) can modify/sign auth entries of other parties. */
async function option1(id, dappName, mkOp, { authMode, before, recipient = G('recipient') } = {}) {
  reset(); const d = new Dapp(dappName, wallet()); await d.connect();
  const acct = await server.getAccount(d.source);
  const raw = new TB(acct, { fee: S.BASE_FEE, networkPassphrase: NET }).addOperation(mkOp(d)).setTimeout(20).build();
  const p = await prepare(raw, authMode);
  if (p.error) return { id, prepareError: p.error, d };
  let tx = p.tx;
  const dappAuth = tx.operations[0].auth.map(entrySummary);
  if (before) tx = await before(tx, d);
  const s = await trySign(d, tx);
  const signedTx = s.signed ? TB.fromXDR(s.xdr, NET) : null;
  const signedAuth = signedTx ? signedTx.operations[0].auth.map(entrySummary) : null;
  const r = s.signed ? await d.submit(s.xdr) : null;
  return { id, d, tx: signedTx, dappAuth, signedAuth, sign: s, result: r, source: d.source };
}

/** Option-2 contrast: given ONLY the C's auth entry, can a wallet rebuild the invocation the dapp intended? */
function option2Rebuild(op, entry) {
  if (!op.func) op = new TB(new S.Account(S.Keypair.random().publicKey(), '0'), { fee: '100', networkPassphrase: NET }).addOperation(op).setTimeout(20).build().operations[0];
  const call = op.args ? { contractAddress: new S.Address(op.contract).toScAddress(), functionName: op.function, args: op.args } : op.func.invokeContract;
  const root = entry.rootInvocation.function.contractFn;
  const sameContract = Buffer.compare(Buffer.from(call.contractAddress.toXDR()), Buffer.from(root.contractAddress.toXDR())) === 0;
  const sameFn = String(call.functionName) === String(root.functionName);
  const sameArgs = call.args.length === root.args.length && call.args.every((a, i) => Buffer.compare(Buffer.from(a.toXDR()), Buffer.from(root.args[i].toXDR())) === 0);
  return { rebuildable: sameContract && sameFn && sameArgs, rootIsTheCall: sameContract && sameFn, rootHasAllArgs: sameArgs };
}

const results = [];
function rec(o) { o.pass = !!o.pass; results.push(o); log((o.pass ? 'PASS ' : 'FAIL ') + o.id + ' [validation ON] ' + o.title + '\n     ' + o.actual); if (o.authTree) log('     C auth entry:\n       ' + o.authTree.join('\n       ')); }

const routerCall = (fn, args) => S.Operation.invokeContractFunction({ contract: ROUTER, function: fn, args });

for (const [id, fn] of [['6a', 'pay_checked'], ['6b', 'pay_args'], ['6c', 'pay']]) {
  const mk = (d) => routerCall(fn, [addr(NATIVE), addr(d.address), addr(G('recipient')), i128(XLM(1))]);
  const c0 = await bal(st.C), r0 = await bal(G('recipient'));
  // what does the default prepareTransaction do?
  let def = await option1(id, 'dapp-' + id + '-default', mk, {});
  let run = def, neededNonroot = false;
  if (def.prepareError) { neededNonroot = true; log('  default prepareTransaction failed: ' + def.prepareError + ' -> retry with authMode "record_allow_nonroot"'); run = await option1(id, 'dapp-' + id + '-nonroot', mk, { authMode: 'record_allow_nonroot' }); }
  const c1 = await bal(st.C), r1 = await bal(G('recipient'));
  const cEntry = run.signedAuth?.find((e) => e.address === 'C');
  rec({ id, validation: 'ON', title: 'Nested call router.' + fn + '(nativeXLM, C, recipient, 1 XLM) via option 1',
    actual: run.result ? (run.result.ok ? 'SUCCESS' : 'FAILED ' + run.result.code + ' ' + run.result.opCode) : (run.sign && !run.sign.signed ? 'wallet refused: ' + run.sign.reasons.join('; ') : 'prepare failed: ' + run.prepareError),
    pass: run.result?.ok && (Number(r1) - Number(r0)).toFixed(7) === '1.0000000',
    defaultPrepare: def.prepareError ? 'failed: ' + def.prepareError : 'ok', dappMustPassRecordAllowNonroot: neededNonroot,
    authModeUsed: neededNonroot ? 'record_allow_nonroot' : 'default (record)',
    dappAuthEntries: run.dappAuth, signedAuthEntries: run.signedAuth, authTree: cEntry?.root,
    cEntryIsNonRootAuthorization: fn === 'pay',
    balances: { C: [c0, c1], recipient: [r0, r1] }, tx: short(run.result), _op: run.tx?.operations[0] });
}

// 6d: two parties. The approver (a G) signs its own auth entry BEFORE handing the tx to the wallet.
{
  reset();
  const id = '6d';
  // use the attacker G as the independent second party ("approver")
  const mk2 = (d) => routerCall('pay_cosigned', [addr(NATIVE), addr(d.address), addr(G('attacker')), addr(G('recipient')), i128(XLM(1))]);
  const c0 = await bal(st.C), r0 = await bal(G('recipient'));
  let beforeAuth = null;
  const run = await option1(id, 'dapp-6d', mk2, { before: async (tx, d) => {
    const op = tx.operations[0];
    const validUntil = (await server.getLatestLedger()).sequence + 60;
    const auth = await Promise.all(op.auth.map((e) => credAddr(e) === G('attacker') ? S.authorizeEntry(e, K.attacker, validUntil, NET) : e));
    beforeAuth = auth.map(entrySummary);
    return new TB(new S.Account(tx.source, (BigInt(tx.sequence) - 1n).toString()), { fee: tx.fee, networkPassphrase: NET,
      timebounds: { minTime: Number(tx.timeBounds?.minTime || 0), maxTime: Number(tx.timeBounds?.maxTime || 0) },
      sorobanData: tx.toEnvelope().v1.tx.ext.sorobanData }).addOperation(S.Operation.invokeHostFunction({ func: op.func, auth })).build();
  } });
  const c1 = await bal(st.C), r1 = await bal(G('recipient'));
  // negative: same call, approver entry NOT signed -> must fail
  const neg = await option1('6d-neg', 'dapp-6d-nosig', mk2, {});
  const cEntry = run.signedAuth?.find((e) => e.address === 'C');
  rec({ id, validation: 'ON', title: 'Two-party call router.pay_cosigned(nativeXLM, C, approverG, recipient, 1 XLM): approver G pre-signs its own entry, wallet signs C via option 1',
    actual: run.result ? (run.result.ok ? 'SUCCESS' : 'FAILED ' + run.result.code + ' ' + run.result.opCode) : 'wallet refused: ' + JSON.stringify(run.sign?.reasons || run.prepareError),
    pass: run.result?.ok && (Number(r1) - Number(r0)).toFixed(7) === '1.0000000',
    dappAuthEntries: run.dappAuth, afterApproverSigned: beforeAuth, signedAuthEntries: run.signedAuth, authTree: cEntry?.root,
    balances: { C: [c0, c1], recipient: [r0, r1] }, tx: short(run.result), _op: run.tx?.operations[0] });
  rec({ id: '6d-neg', validation: 'ON', title: 'Same two-party call, approver entry left unsigned (expected: cannot land)',
    actual: neg.result ? (neg.result.ok ? 'SUCCESS (unexpected)' : 'FAILED ' + neg.result.code + ' ' + (neg.result.opCode || '')) : 'wallet refused: ' + (neg.sign?.error || neg.prepareError) + ' ' + JSON.stringify(neg.sign?.reasons || []),
    walletError: neg.sign ? { error: neg.sign.error, reasons: neg.sign.reasons } : undefined,
    pass: (neg.result && !neg.result.ok) || (!neg.result && /enforcing simulation failed/.test(neg.sign?.error || '')), tx: short(neg.result) });
}

// option-2 rebuild analysis, from the recorded C entries of each call (simulated fresh, recording mode)
const opt2 = {};
{
  const d = { address: st.C };
  const acct = await server.getAccount(G('funder'));
  for (const [id, fn, args] of [
    ['6a', 'pay_checked', [addr(NATIVE), addr(st.C), addr(G('recipient')), i128(XLM(1))]],
    ['6b', 'pay_args', [addr(NATIVE), addr(st.C), addr(G('recipient')), i128(XLM(1))]],
    ['6c', 'pay', [addr(NATIVE), addr(st.C), addr(G('recipient')), i128(XLM(1))]],
    ['6d', 'pay_cosigned', [addr(NATIVE), addr(st.C), addr(G('attacker')), addr(G('recipient')), i128(XLM(1))]],
  ]) {
    const op = routerCall(fn, args);
    const tx = new TB(acct, { fee: '100', networkPassphrase: NET }).addOperation(op).setTimeout(20).build();
    const sim = await server.simulateTransaction(tx, undefined, 'record_allow_nonroot');
    const entries = sim.result.auth;
    const cEntry = entries.find((e) => credAddr(e) === st.C);
    const a = option2Rebuild(op, cEntry);
    opt2[id] = { fn, entries: entries.length, cEntryRoot: tree(cEntry.rootInvocation), ...a };
  }
}
for (const r of results) { if (opt2[r.id]) r.option2 = opt2[r.id]; delete r._op; }

st.passkey.signCount = passkey.signCount; fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
const prev = fs.existsSync(RESULTS) ? JSON.parse(fs.readFileSync(RESULTS, 'utf8')) : { scenarios: {} };
for (const r of results) prev.scenarios[r.id] = { at: new Date().toISOString(), ...r };
prev.router = ROUTER; prev.option2Rebuild = opt2;
fs.writeFileSync(RESULTS, JSON.stringify(prev, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
log('\nOPTION-2 REBUILD ' + JSON.stringify(Object.fromEntries(Object.entries(opt2).map(([k, v]) => [k, { rebuildable: v.rebuildable, entries: v.entries }]))));
log('SUMMARY ' + results.map((r) => r.id + ':' + (r.pass ? 'PASS' : 'FAIL')).join(' '));
