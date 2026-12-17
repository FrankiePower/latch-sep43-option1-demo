// Mock Latch wallet + relayer implementing SEP-43 #1928 "option 1":
//   getAddress() -> { address: C, sourceAccount: G }   (G = a leased relayer channel account)
//   signTransaction(xdr) -> passkey signs the C's auth entry, channel G signs the envelope.
import { S, NET, server, credType, credAddr, fnName, sorobanDataOf } from './net.mjs';
import { signLatchAuthEntry } from './passkey.mjs';
const { xdr, TransactionBuilder } = S;

export class SepError extends Error { constructor(code, message, reasons = []) { super(message); this.code = code; this.reasons = reasons; } }

const big = (x) => BigInt(x.toString());

/** Channel pool with time-limited leases (the relayer side). */
export class Relayer {
  constructor({ channels, leaseTtlMs }) {
    this.leaseTtlMs = leaseTtlMs;
    this.channels = channels.map((kp, i) => ({ name: 'ch' + i, kp, g: kp.publicKey(), lease: null, lastLeased: 0 }));
  }
  free(now = Date.now()) { return this.channels.filter((c) => !c.lease || c.lease.expiresAt <= now); }
  async lease(sessionId) {
    const now = Date.now();
    const c = this.free(now).sort((a, b) => a.lastLeased - b.lastLeased)[0];
    if (!c) throw new SepError(-3, 'no free channel account; try again later');
    const acct = await server.getAccount(c.g);
    c.lease = { sessionId, expiresAt: now + this.leaseTtlMs, seqAtLease: BigInt(acct.sequenceNumber()) };
    c.lastLeased = now;
    return c;
  }
  renew(sessionId) { const c = this.byG(null, sessionId); if (c) c.lease.expiresAt = Date.now() + this.leaseTtlMs; return c; }
  byG(g, sessionId) { return this.channels.find((c) => (g ? c.g === g : true) && (sessionId ? c.lease?.sessionId === sessionId : true)); }
}

/**
 * Option-1 guard, run by the wallet BEFORE it signs anything.
 * Returns { ok, reasons[] }. ctx: { C, channel, sessionId, now, expectedSeq, feeCapStroops, ourGs, requireLease }
 */
export function validateOption1Tx(tx, ctx) {
  const r = [];
  if (tx instanceof S.FeeBumpTransaction) return { ok: false, reasons: ['fee-bump envelopes are not accepted'] };
  // tx source must be the channel leased to THIS session, lease still valid, sequence as leased
  const ch = ctx.channel;
  if (!ch) r.push('tx source ' + tx.source + ' is not a channel leased to this session');
  else {
    if (ctx.requireLease) {
      if (!ch.lease || ch.lease.sessionId !== ctx.sessionId) r.push('channel ' + ch.name + ' is not leased to session ' + ctx.sessionId);
      else if (ch.lease.expiresAt <= ctx.now) r.push('lease on ' + ch.name + ' expired ' + Math.round((ctx.now - ch.lease.expiresAt) / 1000) + 's ago');
      else {
        const maxT = Number(tx.timeBounds?.maxTime || 0);
        if (!maxT || maxT * 1000 > ch.lease.expiresAt) r.push('tx timebounds.maxTime must be set and <= lease expiry (so a stale tx can never land after the channel is reused)');
      }
    }
    if (ctx.expectedSeq !== undefined && BigInt(tx.sequence) !== ctx.expectedSeq) r.push('sequence ' + tx.sequence + ' != expected ' + ctx.expectedSeq);
  }
  // exactly one InvokeHostFunction(invokeContract) op, no explicit op source
  if (tx.operations.length !== 1) r.push('expected exactly 1 operation, got ' + tx.operations.length + ' (' + tx.operations.map((o) => o.type).join(',') + ')');
  tx.operations.forEach((op, i) => {
    if (op.type !== 'invokeHostFunction') r.push('op[' + i + '] type ' + op.type + ' not allowed (only invokeHostFunction)');
    else if (op.func.type !== 'hostFunctionTypeInvokeContract') r.push('op[' + i + '] host function ' + op.func.type + ' not allowed');
    if (op.source) r.push('op[' + i + '] has explicit source ' + op.source);
    if (op.type === 'invokeHostFunction') {
      const auth = op.auth || [];
      let forC = 0;
      auth.forEach((e, j) => {
        if (credType(e) === 'sorobanCredentialsSourceAccount') r.push('op[' + i + '].auth[' + j + '] uses SOURCE_ACCOUNT credentials: the channel G envelope signature would authorize ' + fnName(e.rootInvocation) + '()');
        else {
          const a = credAddr(e);
          if (a === ctx.C) forC++;
          if (ctx.ourGs.has(a)) r.push('op[' + i + '].auth[' + j + '] asks one of our relayer accounts (' + a + ') to authorize');
        }
      });
      if (!forC) r.push('no address-credential auth entry for the wallet account ' + ctx.C);
    }
  });
  // fee cap (inclusion bid + declared Soroban resource fee)
  const fee = BigInt(tx.fee);
  if (fee > ctx.feeCapStroops) r.push('fee ' + fee + ' stroops > cap ' + ctx.feeCapStroops);
  return { ok: r.length === 0, reasons: r };
}

export class LatchWallet {
  /** mode 'pool': lease a channel per session. mode 'shared': hand every dapp the same G (no leases). */
  constructor({ C, verifier, passkey, relayer, validation = true, feeCapStroops = 10_000_000n, mode = 'pool', log = () => {} }) {
    Object.assign(this, { C, verifier, passkey, relayer, validation, feeCapStroops, mode, log });
  }
  ourGs() { return new Set(this.relayer.channels.map((c) => c.g)); }

  // ---- SEP-43 surface ----
  async getAddress({ sessionId }) {
    if (this.mode === 'shared') return { address: this.C, sourceAccount: this.relayer.channels[0].g };
    const c = await this.relayer.lease(sessionId);
    this.log('  wallet: leased ' + c.name + ' (' + c.g.slice(0, 6) + '...) to ' + sessionId + ' for ' + this.relayer.leaseTtlMs / 1000 + 's, seq ' + c.lease.seqAtLease);
    return { address: this.C, sourceAccount: c.g };
  }

  async signTransaction(txXdr, { networkPassphrase, address, sessionId } = {}) {
    if (networkPassphrase && networkPassphrase !== NET) throw new SepError(-4, 'wrong network');
    let tx = TransactionBuilder.fromXDR(txXdr, NET);
    const shared = this.mode === 'shared';
    const channel = shared ? this.relayer.channels.find((c) => c.g === tx.source) : this.relayer.byG(tx.source);
    const ctx = () => ({ C: this.C, channel: shared ? channel : this.relayer.byG(tx.source, sessionId), sessionId, now: Date.now(),
      feeCapStroops: this.feeCapStroops, ourGs: this.ourGs(), requireLease: !shared,
      expectedSeq: !shared && channel?.lease ? channel.lease.seqAtLease + 1n : undefined });
    if (this.validation) {
      const v = validateOption1Tx(tx, ctx());
      if (!v.ok) throw new SepError(-4, 'rejected by validateOption1Tx (before signing)', v.reasons);
    }
    // (a) passkey signs the C's auth entries
    if (tx.operations.length === 1 && tx.operations[0].type === 'invokeHostFunction') {
      const op = tx.operations[0];
      const validUntil = (await server.getLatestLedger()).sequence + 60;
      let signed = 0;
      const auth = await Promise.all((op.auth || []).map(async (e) => {
        if (credType(e) !== 'sorobanCredentialsSourceAccount' && credAddr(e) === this.C) { signed++; return signLatchAuthEntry(e, { account: this.C, verifier: this.verifier, passkey: this.passkey, validUntil }); }
        return e;
      }));
      if (signed) tx = await this.#reprepare(tx, op, auth);
      if (this.validation) { // re-check the fee after the wallet re-simulated
        const v = validateOption1Tx(tx, ctx());
        if (!v.ok) throw new SepError(-4, 'rejected by validateOption1Tx (after re-simulation)', v.reasons);
      }
    }
    // (b) channel G signs the envelope
    if (!channel) throw new SepError(-4, 'tx source ' + tx.source + ' is not one of our accounts; cannot sign envelope');
    tx.sign(channel.kp);
    return { signedTxXdr: tx.toXDR(), signerAddress: address || this.C };
  }

  /**
   * The dapp simulated in RECORDING mode, which never runs the smart account's __check_auth, so its footprint and
   * CPU budget miss the passkey verification. After signing, the wallet re-simulates in ENFORCING mode and rebuilds the
   * tx (same source, sequence, timebounds, memo, inclusion fee). Resources: simulated footprint, but it keeps any
   * larger budget the dapp declared (a wallet that tries not to second-guess the dapp).
   */
  async #reprepare(tx, op, auth) {
    const dappData = sorobanDataOf(tx);
    const dappResFee = dappData ? big(dappData.resourceFee) : 0n;
    const inclusion = BigInt(tx.fee) - dappResFee;
    const build = (sorobanData) => new TransactionBuilder(new S.Account(tx.source, (BigInt(tx.sequence) - 1n).toString()), {
      fee: inclusion.toString(), networkPassphrase: NET, memo: tx.memo, sorobanData,
      timebounds: { minTime: Number(tx.timeBounds?.minTime || 0), maxTime: Number(tx.timeBounds?.maxTime || 0) } })
      .addOperation(S.Operation.invokeHostFunction({ func: op.func, auth })).build();
    const sim = await server.simulateTransaction(build(dappData || undefined));
    if (S.rpc.Api.isSimulationError(sim)) throw new SepError(-4, 'enforcing simulation failed: ' + String(sim.error).split('\n')[0]);
    const need = sim.transactionData.build();
    let data = need;
    if (dappData) {
      const a = dappData.resources, b = need.resources;
      data = new S.SorobanDataBuilder(need)
        .setResources(Math.max(a.instructions, b.instructions), Math.max(a.diskReadBytes, b.diskReadBytes), Math.max(a.writeBytes, b.writeBytes))
        .setResourceFee((dappResFee > big(need.resourceFee) ? dappResFee : big(need.resourceFee)).toString()).build();
    }
    return build(data);
  }
}
