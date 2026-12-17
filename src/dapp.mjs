// Mock dapp that follows ONLY the SEP-43 #1928 option-1 flow.
import { S, NET, server, NATIVE, addr, i128, submit } from './net.mjs';
const TB = S.TransactionBuilder;

export class Dapp {
  constructor(name, wallet) { this.name = name; this.wallet = wallet; }
  /** step 1: getAddress -> { address (C), sourceAccount (G) } */
  async connect() { const r = await this.wallet.getAddress({ sessionId: this.name }); this.address = r.address; this.source = r.sourceAccount; return r; }
  /** steps 2-4: fetch the SOURCE account, build with it as tx source, simulate (recording mode) */
  async build(op, { timeoutSec = 20, fee = S.BASE_FEE, prepare = true } = {}) {
    const acct = await server.getAccount(this.source ?? this.address);
    const tx = new TB(acct, { fee, networkPassphrase: NET }).addOperation(op).setTimeout(timeoutSec).build();
    return prepare ? server.prepareTransaction(tx) : tx;
  }
  /** contract call that uses the C as the token owner */
  transferFromC(to, stroops) { return new S.Contract(NATIVE).call('transfer', addr(this.address), addr(to), i128(stroops)); }
  /** step 5: wallet.signTransaction */
  sign(tx) { return this.wallet.signTransaction(tx.toXDR(), { networkPassphrase: NET, address: this.address, sessionId: this.name }); }
  /** step 6: dapp submits */
  submit(signedTxXdr) { return submit(TB.fromXDR(signedTxXdr, NET)); }
}
