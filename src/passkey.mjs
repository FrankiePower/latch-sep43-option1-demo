// Software WebAuthn authenticator for Latch's latch-smart-account + webauthn-verifier (testnet demo).
// The P-256 key is the CDP virtual-authenticator credential registered in the tw-escrow-proof passkey run,
// so the smart account P already trusts it. Encoding mirrors tw-escrow-proof/passkey/core.mjs (and latch-web).
import crypto from 'node:crypto';
import { S, NET } from './net.mjs';
const { xdr } = S;
const sym = (s) => xdr.ScVal.scvSymbol(s);
const bytes = (b) => xdr.ScVal.scvBytes(Buffer.from(b));
const u32 = (n) => xdr.ScVal.scvU32(n);
const smap = (pairs) => xdr.ScVal.scvMap(pairs.map(([k, v]) => new xdr.ScMapEntry({ key: typeof k === 'string' ? sym(k) : k, val: v })));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const toBig = (b) => BigInt('0x' + (Buffer.from(b).toString('hex') || '0'));
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
function derToCompactLowS(der) {
  let i = 0; const len = () => { let l = der[i++]; if (l & 0x80) { const n = l & 0x7f; l = 0; for (let k = 0; k < n; k++) l = (l << 8) | der[i++]; } return l; };
  i++; len(); i++; const rl = len(); const r = toBig(der.subarray(i, i + rl)); i += rl; i++; const sl = len(); let s = toBig(der.subarray(i, i + sl));
  if (s > N >> 1n) s = N - s;
  return Buffer.concat([to32(r), to32(s)]);
}
const countContexts = (inv) => 1 + (inv.subInvocations || []).reduce((n, s) => n + countContexts(s), 0);

export class SoftwarePasskey {
  constructor({ privateKeyPkcs8B64, rpId, origin, keyDataHex, signCount = 1 }) {
    this.key = crypto.createPrivateKey({ key: Buffer.from(privateKeyPkcs8B64, 'base64'), format: 'der', type: 'pkcs8' });
    Object.assign(this, { rpId, origin, keyDataHex, signCount });
  }
  /** navigator.credentials.get({ challenge }) equivalent: flags UP|UV (0x05), ES256 over authData || sha256(clientDataJSON). */
  assert(challenge) {
    this.signCount++;
    const cnt = Buffer.alloc(4); cnt.writeUInt32BE(this.signCount);
    const authenticatorData = Buffer.concat([sha256(this.rpId), Buffer.from([0x05]), cnt]);
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: b64u(challenge), origin: this.origin, crossOrigin: false }));
    const der = crypto.sign('sha256', Buffer.concat([authenticatorData, sha256(clientData)]), this.key);
    return { authenticatorData, clientData, signature: derToCompactLowS(der) };
  }
}

/** Sign a Soroban auth entry for the Latch smart account C with the passkey (context rule 0 = admin rule). */
export async function signLatchAuthEntry(entry, { account, verifier, passkey, validUntil, ruleId = 0 }) {
  const n = countContexts(entry.rootInvocation);
  return S.authorizeEntry(entry, async (_preimage, payload) => {
    const ids = xdr.ScVal.scvVec(Array.from({ length: n }, () => u32(ruleId)));
    const digest = sha256(Buffer.concat([Buffer.from(payload), Buffer.from(ids.toXDR())])); // OZ 0.7.3 auth digest
    const a = passkey.assert(digest);
    const sigData = smap([['authenticator_data', bytes(a.authenticatorData)], ['client_data', bytes(a.clientData)], ['signature', bytes(a.signature)]]).toXDR();
    const signer = xdr.ScVal.scvVec([sym('External'), new S.Address(verifier).toScVal(), bytes(Buffer.from(passkey.keyDataHex, 'hex'))]);
    return { signatureScVal: smap([['context_rule_ids', ids], ['signers', smap([[signer, bytes(sigData)]])]]), address: account };
  }, validUntil, NET);
}
