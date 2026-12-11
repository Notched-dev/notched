import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import type { StatementSigner, StatementVerifier } from "./envelope.js";
import type { SignatureV2 } from "./types.js";

/**
 * Ed25519 over a signature statement, with Node's own crypto (no dependency). One implementation behind the
 * StatementSigner / StatementVerifier interfaces; others (a hardware key, a hosted signer) can replace it.
 * Holding a key here says nothing about who should be trusted: a key the user holds proves only that the user signed.
 */
export function ed25519Signer(issuer: SignatureV2["issuer"], keyId: string, privateKey: KeyObject): StatementSigner {
  if (privateKey.asymmetricKeyType !== "ed25519" || privateKey.type !== "private") throw new Error("ed25519Signer needs an Ed25519 private key.");
  return { issuer, keyId, algorithm: "ed25519", sign: async (statement) => sign(null, statement, privateKey) };
}

/**
 * Verifies Ed25519 signatures whose key ID is in `publicKeys` (PEM text or key objects). A key ID it does not know is
 * not-checked, never valid. Published keys should never be removed, or receipts signed with them stop verifying.
 */
export function ed25519Verifier(publicKeys: Record<string, string | KeyObject>): StatementVerifier {
  const keys = new Map(Object.entries(publicKeys).map(([id, key]) => [id, typeof key === "string" ? createPublicKey(key) : key]));
  return async (statement, signature) => {
    if (signature.algorithm !== "ed25519") return undefined;
    const key = keys.get(signature.keyId);
    if (!key) return undefined;
    try {
      const bytes = Buffer.from(signature.value, "base64");
      if (bytes.length !== 64 || bytes.toString("base64") !== signature.value) return false;
      return verify(null, statement, key, bytes);
    } catch {
      return false;
    }
  };
}
