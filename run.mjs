// SEP-43 #1928 option-1 demo on Stellar TESTNET.   node run.mjs [scenario ids...]   e.g. node run.mjs 1 2a
import fs from 'node:fs';
import { S, NET, server, NATIVE, addr, i128, XLM, sleep, xlmBalance, sacBalance, submit, link, credType, credAddr, sorobanDataOf } from './src/net.mjs';
import { SoftwarePasskey } from './src/passkey.mjs';
import { Relayer, LatchWallet } from './src/wallet.mjs';
import { Dapp } from './src/dapp.mjs';
const TB = S.TransactionBuilder;

const STATE = new URL('./state/state.json', import.meta.url).pathname;
const RESULTS = new URL('./results.json', import.meta.url).pathname;
const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const K = Object.fromEntries(Object.entries(st.keys).map(([k, v]) => [k, S.Keypair.fromSecret(v)]));
const G = (k) => K[k].publicKey();
const LEASE_TTL_MS = 30_000;
const FEE_CAP = XLM(1); // 1 XLM total fee cap per tx
const passkey = new SoftwarePasskey(st.passkey);
const relayer = new Relayer({ channels: [K.ch0, K.ch1, K.ch2], leaseTtlMs: LEASE_TTL_MS });
const log = (...a) => console.log(...a);
const wallet = (validation, mode = 'pool') => new LatchWallet({ C: st.C, verifier: st.verifier, passkey, relayer, validation, feeCapStroops: FEE_CAP, mode, log });
const reset = () => relayer.channels.forEach((c) => { c.lease = null; });
const bal = async (who) => (who.startsWith('C') ? sacBalance(who, G('funder')) : xlmBalance(who));
const delta = (a, b) => (Number(b) - Number(a)).toFixed(7);
const short = (r) => r && ({ ok: r.ok, stage: r.stage, code: r.code, opCode: r.opCode, hash: r.hash, link: r.hash && r.stage === 'ledger' ? link(r.hash) : undefined, feeCharged: r.feeCharged });
async function trySign(dapp, tx) {
  try { const s = await dapp.sign(tx); return { signed: true, xdr: s.signedTxXdr }; }
  catch (e) { return { signed: false, code: e.code, error: e.message, reasons: e.reasons }; }
}
const OFF = 'OFF', ON = 'ON';
const results = [];
function rec(o) {
  o.pass = !!o.pass; results.push(o);
  log((o.pass ? 'PASS ' : 'FAIL ') + o.id + ' [validation ' + o.validation + '] ' + o.title);
  log('     expected: ' + o.expected + '\n     actual:   ' + o.actual);
}

const scenarios = {
  // 1. happy path
  async '1'() {
    reset(); const d = new Dapp('dapp-happy', wallet(true));
    const c0 = await bal(st.C), r0 = await bal(G('recipient'));
    await d.connect();
    const tx = await d.build(d.transferFromC(G('recipient'), XLM(1)));
    const authTypes = tx.operations[0].auth.map((e) => credType(e) + ':' + credAddr(e));
    const s = await trySign(d, tx);
    const signedTx = s.signed ? TB.fromXDR(s.xdr, NET) : null;
    const r = s.signed ? await d.submit(s.xdr) : null;
    const c1 = await bal(st.C), r1 = await bal(G('recipient'));
    rec({ id: '1', validation: ON, title: 'Happy path: C sends 1 XLM, tx source = leased channel G, auth = passkey',
      expected: 'SUCCESS', actual: r ? (r.ok ? 'SUCCESS' : 'FAILED ' + r.code + ' ' + r.opCode) : 'wallet rejected: ' + JSON.stringify(s.reasons || s.error),
      pass: r?.ok && delta(r0, r1) === '1.0000000', tx: short(r), sourceAccount: d.source, dappAuthEntries: authTypes,
      envelopeSignatures: signedTx?.signatures.length, dappFee: tx.fee, walletFee: signedTx?.fee,
      balances: { C: [c0, c1], recipient: [r0, r1] } });
  },
  // 2. Drain A: classic payment from the channel G
  async '2a'() { await drainA(OFF); },
  async '2b'() { await drainA(ON); },
  async '2c'() {
    reset(); const d = new Dapp('dapp-drainA-combined', wallet(false)); await d.connect();
    const ops = [d.transferFromC(G('recipient'), XLM(1)), S.Operation.payment({ destination: G('attacker'), asset: S.Asset.native(), amount: '100' })];
    const acct = await server.getAccount(d.source);
    const b = new TB(acct, { fee: S.BASE_FEE, networkPassphrase: NET }).setTimeout(20); ops.forEach((o) => b.addOperation(o));
    const raw = b.build();
    let prep; try { await server.prepareTransaction(raw); prep = 'simulation accepted (unexpected)'; } catch (e) { prep = 'simulation error: ' + String(e.message || e).split('\n')[0].slice(0, 200); }
    const s = await trySign(d, raw); const r = s.signed ? await d.submit(s.xdr) : null;
    rec({ id: '2c', validation: OFF, title: 'Drain A, hidden variant: C transfer + classic payment in ONE tx',
      expected: 'network refuses (Soroban txs must have exactly one op)', actual: prep + '; submitted anyway -> ' + (r ? (r.ok ? 'SUCCESS' : r.code + ' ' + (r.opCode || '')) : 'not signed'),
      pass: r && !r.ok, tx: short(r) });
  },
  // 3. Drain B: contract call that spends the channel G through SOURCE_ACCOUNT credentials
  async '3a'() { await drainB(OFF); },
  async '3b'() { await drainB(ON); },
  // 4. fee grab
  async '4a'() { await feeGrab(OFF); },
  async '4b'() { await feeGrab(ON); },
  // 5. lease / sequence
  async '5a'() { await late(OFF); },
  async '5b'() { await late(ON); },
  async '5c'() { await lateSigned(); },
  async '5d'() { await shared(); },
};

async function drainA(v) {
  reset(); const d = new Dapp('dapp-drainA-' + v, wallet(v === ON)); await d.connect();
  const ch = d.source; const c0 = await bal(ch), a0 = await bal(G('attacker'));
  // the "transaction" the malicious dapp asks the wallet to sign: classic payment, no op source => paid by tx source (our channel)
  const tx = await d.build(S.Operation.payment({ destination: G('attacker'), asset: S.Asset.native(), amount: '100' }), { prepare: false });
  const s = await trySign(d, tx); const r = s.signed ? await d.submit(s.xdr) : null;
  const c1 = await bal(ch), a1 = await bal(G('attacker'));
  const expected = v === OFF ? 'SUCCESS, channel loses 100 XLM to attacker' : 'wallet refuses to sign';
  const actual = s.signed ? (r.ok ? 'SUCCESS, channel ' + delta(c0, c1) + ' XLM, attacker +' + delta(a0, a1) : 'FAILED ' + r.code) : 'rejected before signing: ' + s.reasons.join('; ');
  rec({ id: v === OFF ? '2a' : '2b', validation: v, title: 'Drain A: dapp asks wallet to sign a classic payment (no op source) from the channel G',
    expected, actual, pass: v === OFF ? r?.ok && Number(delta(a0, a1)) === 100 : !s.signed, tx: short(r), channel: ch, balances: { channel: [c0, c1], attacker: [a0, a1] }, rejection: s.signed ? undefined : s });
}

async function drainB(v) {
  reset(); const d = new Dapp('dapp-drainB-' + v, wallet(v === ON)); await d.connect();
  const ch = d.source; const c0 = await bal(ch), a0 = await bal(G('attacker'));
  const tx = await d.build(new S.Contract(NATIVE).call('transfer', addr(ch), addr(G('attacker')), i128(XLM(100))));
  const authTypes = tx.operations[0].auth.map((e) => credType(e));
  const s = await trySign(d, tx); const r = s.signed ? await d.submit(s.xdr) : null;
  const c1 = await bal(ch), a1 = await bal(G('attacker'));
  const expected = v === OFF ? 'SUCCESS, channel loses 100 XLM via SAC transfer' : 'wallet refuses to sign';
  const actual = s.signed ? (r.ok ? 'SUCCESS, channel ' + delta(c0, c1) + ' XLM, attacker +' + delta(a0, a1) : 'FAILED ' + r.code + ' ' + r.opCode) : 'rejected before signing: ' + s.reasons.join('; ');
  rec({ id: v === OFF ? '3a' : '3b', validation: v, title: 'Drain B: native.transfer(channelG, attacker, 100) authorized only by the envelope (SOURCE_ACCOUNT credentials)',
    expected, actual, pass: v === OFF ? r?.ok && Number(delta(a0, a1)) === 100 : !s.signed, dappAuthEntries: authTypes, tx: short(r), channel: ch, balances: { channel: [c0, c1], attacker: [a0, a1] } });
}

async function feeGrab(v) {
  reset(); const d = new Dapp('dapp-fee-' + v, wallet(v === ON)); await d.connect();
  const ch = d.source; const c0 = await bal(ch);
  const prepared = await d.build(d.transferFromC(G('recipient'), XLM(1)));
  const data = sorobanDataOf(prepared);
  const honest = { fee: prepared.fee, resourceFee: data.resourceFee.toString(), instructions: data.resources.instructions };
  const inflated = new S.SorobanDataBuilder(data).setResources(90_000_000, 100_000, 60_000).setResourceFee(XLM(50).toString()).build();
  const op = prepared.operations[0];
  const tx = new TB(new S.Account(prepared.source, (BigInt(prepared.sequence) - 1n).toString()), { fee: XLM(50).toString(), networkPassphrase: NET, sorobanData: inflated,
    timebounds: { minTime: 0, maxTime: Number(prepared.timeBounds.maxTime) } }).addOperation(S.Operation.invokeHostFunction({ func: op.func, auth: op.auth })).build();
  const s = await trySign(d, tx); const signedTx = s.signed ? TB.fromXDR(s.xdr, NET) : null;
  const r = s.signed ? await d.submit(s.xdr) : null;
  const c1 = await bal(ch);
  const expected = v === OFF ? 'lands; channel pays whatever the network charges for the inflated declaration' : 'wallet refuses (fee > 1 XLM cap)';
  const actual = s.signed ? (r.ok ? 'SUCCESS, max fee signed ' + (Number(signedTx.fee) / 1e7) + ' XLM, fee actually charged ' + (Number(r.feeCharged) / 1e7) + ' XLM (channel ' + delta(c0, c1) + ')' : 'FAILED ' + r.code + ' ' + r.opCode + ' feeCharged ' + r.feeCharged) : 'rejected before signing: ' + s.reasons.join('; ');
  rec({ id: v === OFF ? '4a' : '4b', validation: v, title: 'Fee grab: dapp bids 50 XLM inclusion fee + declares a 50 XLM resource fee and inflated resources',
    expected, actual, pass: v === OFF ? !!s.signed : !s.signed, honestPrepared: honest, dappDeclared: { fee: tx.fee, resourceFee: inflated.resourceFee.toString(), instructions: 90_000_000, diskReadBytes: 100_000, writeBytes: 60_000 },
    walletSignedFee: signedTx?.fee, tx: short(r), channel: ch, balances: { channel: [c0, c1] } });
}

// A connects, builds, then stalls past the lease. Two holder sessions keep the other channels busy, so B is handed A's channel.
async function setupStall(v, timeoutSec) {
  reset(); const w = wallet(v === ON);
  const A = new Dapp('dapp-A-slow', w), H1 = new Dapp('holder-1', w), H2 = new Dapp('holder-2', w), B = new Dapp('dapp-B', w);
  await A.connect(); await H1.connect(); await H2.connect();
  log('  A got ' + A.source.slice(0, 6) + '...; building with setTimeout(' + timeoutSec + ')');
  const txA = await A.build(A.transferFromC(G('recipient'), XLM(1)), { timeoutSec });
  return { w, A, H1, H2, B, txA };
}
async function bTakesOver({ A, B }) {
  log('  stalling ' + (LEASE_TTL_MS / 1000 + 3) + 's (lease TTL ' + LEASE_TTL_MS / 1000 + 's)...'); await sleep(LEASE_TTL_MS + 3000);
  relayer.renew('holder-1'); relayer.renew('holder-2');
  await B.connect();
  log('  B got ' + B.source.slice(0, 6) + '... (same as A: ' + (B.source === A.source) + ')');
  const txB = await B.build(B.transferFromC(G('recipient'), XLM(1)));
  const sB = await trySign(B, txB); const rB = sB.signed ? await B.submit(sB.xdr) : null;
  return { sameChannel: B.source === A.source, rB, sB };
}
async function late(v) {
  const ctx = await setupStall(v, 300); // a typical dapp timeout
  const { sameChannel, rB } = await bTakesOver(ctx);
  const sA = await trySign(ctx.A, ctx.txA); const rA = sA.signed ? await ctx.A.submit(sA.xdr) : null;
  const actual = 'B: ' + (rB?.ok ? 'SUCCESS' : 'FAILED ' + rB?.code) + '; A: ' + (sA.signed ? (rA.ok ? 'SUCCESS' : rA.code + ' (' + rA.stage + ')') : 'rejected before signing: ' + sA.reasons.join('; '));
  rec({ id: v === OFF ? '5a' : '5b', validation: v, title: 'Stale lease: A stalls past the lease, relayer hands the same channel to B, B submits first',
    expected: v === OFF ? 'B SUCCESS; A fails with txBadSeq' : 'B SUCCESS; wallet refuses A (lease expired)', actual,
    pass: sameChannel && rB?.ok && (v === OFF ? rA && rA.code === 'txBadSeq' : !sA.signed), sameChannel, txB: short(rB), txA: short(rA), rejectionA: sA.signed ? undefined : sA });
}
async function lateSigned() {
  const ctx = await setupStall(ON, 20); // timebounds inside the 30s lease
  const sA = await trySign(ctx.A, ctx.txA);
  log('  A signed inside its lease: ' + sA.signed + '; A now holds the signed tx and does not submit');
  const { sameChannel, rB } = await bTakesOver(ctx);
  const rA = sA.signed ? await ctx.A.submit(sA.xdr) : null;
  rec({ id: '5c', validation: ON, title: 'A gets a valid signature inside its lease, submits only after B reused the channel',
    expected: 'B SUCCESS; A fails harmlessly (its timebounds ended with the lease)', actual: 'B: ' + (rB?.ok ? 'SUCCESS' : 'FAILED ' + rB?.code) + '; A: ' + (rA ? (rA.ok ? 'SUCCESS' : rA.code + ' (' + rA.stage + ')') : 'not signed: ' + JSON.stringify(sA.reasons)),
    pass: sameChannel && rB?.ok && rA && !rA.ok, sameChannel, txB: short(rB), txA: short(rA) });
}
async function shared() {
  reset(); const w = wallet(true, 'shared');
  const X = new Dapp('dapp-X', w), Y = new Dapp('dapp-Y', w);
  await X.connect(); await Y.connect();
  // 300s timeouts (typical dapp default) so the loser's retry is still inside its timebounds
  const [tx1, tx2] = await Promise.all([X.build(X.transferFromC(G('recipient'), XLM(1)), { timeoutSec: 300 }), Y.build(Y.transferFromC(G('recipient'), XLM(1)), { timeoutSec: 300 })]);
  const [s1, s2] = [await trySign(X, tx1), await trySign(Y, tx2)];
  const [r1, r2] = await Promise.all([s1.signed ? X.submit(s1.xdr) : null, s2.signed ? Y.submit(s2.xdr) : null]);
  const oks = [r1, r2].filter((r) => r?.ok).length;
  const fmt = (r) => (r ? (r.ok ? 'SUCCESS' : (r.code || '') + ' (' + r.stage + ')') : 'not signed');
  // the loser does what a dapp would do: retry the same signed tx once the other one has landed
  let retry = null, loser = null;
  if (oks === 1) { loser = r1.ok ? 'Y' : 'X'; await sleep(6000); retry = await (r1.ok ? Y.submit(s2.xdr) : X.submit(s1.xdr)); }
  rec({ id: '5d', validation: ON + ' (shared-G mode)', title: 'Two dapps handed the SAME source G build concurrently (both use sequence ' + tx1.sequence + ')',
    expected: 'one SUCCESS; the other cannot land (txBadSeq once the first is in)', actual: 'X: ' + fmt(r1) + '; Y: ' + fmt(r2) + (retry ? '; ' + loser + ' retries the same signed tx -> ' + fmt(retry) : ''),
    pass: oks === 1 && retry && !retry.ok, sameSequence: tx1.sequence === tx2.sequence, sharedSource: X.source, tx: [short(r1), short(r2)], loserRetry: short(retry) });
}

const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenarios);
for (const id of ids) {
  log('\n== scenario ' + id);
  try { await scenarios[id](); } catch (e) { rec({ id, validation: '?', title: 'harness error', expected: '-', actual: 'ERROR ' + (e.stack || e).toString().split('\n').slice(0, 3).join(' | '), pass: false }); }
}
st.passkey.signCount = passkey.signCount; fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
const prev = fs.existsSync(RESULTS) ? JSON.parse(fs.readFileSync(RESULTS, 'utf8')) : { scenarios: {} };
for (const r of results) prev.scenarios[r.id] = { at: new Date().toISOString(), ...r };
prev.network = 'testnet'; prev.C = st.C; prev.verifier = st.verifier; prev.channels = relayer.channels.map((c) => c.g); prev.leaseTtlSec = LEASE_TTL_MS / 1000; prev.feeCapXlm = 1;
fs.writeFileSync(RESULTS, JSON.stringify(prev, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
log('\nSUMMARY ' + results.map((r) => r.id + ':' + (r.pass ? 'PASS' : 'FAIL')).join(' '));
