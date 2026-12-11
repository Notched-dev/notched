/** Crypto boundary for future receipt attestations. Implementations remain replaceable. */
export interface ReceiptSigningPayload {
  schemaVersion: "1.0";
  canonicalization: "RFC8785";
  bytes: Uint8Array;
  sha256: string;
}

export interface ReceiptSignature {
  issuer: { kind: "notched" | "self-hosted" | "other"; id: string };
  algorithm: string;
  keyId: string;
  value: string;
}

export interface ReceiptSigner {
  sign(payload: ReceiptSigningPayload): Promise<ReceiptSignature>;
}

export interface ReceiptVerifier {
  verify(payload: ReceiptSigningPayload, signature: ReceiptSignature): Promise<boolean>;
}

export interface ProfilePackageVerifier {
  verifyPublisher(packageHash: string, publisherId: string, proof: string): Promise<boolean>;
}
