import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { canonicalizeJson } from "@notched/contracts";
import { ENVELOPE_V2_SPEC, RECEIPT_FORMAT, RECEIPT_V2_VERSION, SIGNATURE_STATEMENT_TYPE } from "./spec.js";
import { checkSpec, isPlainObject, validateReceiptV2, type SpecCheck } from "./validate.js";
import type { ReceiptEnvelopeV2, ReceiptV2, SignatureV2 } from "./types.js";

/** SHA-256 of the RFC 8785 canonical receipt content, `sha256:<hex>`. The one digest everything else names. */
export function receiptDigestV2(receipt: ReceiptV2): string {
  return `sha256:${createHash("sha256").update(canonicalizeJson(receipt), "utf8").digest("hex")}`;
}

/**
 * Wraps receipt content written by this code. A writer only writes what it fully understands: the current minor,
 * strictly valid, and no extension marked critical that it does not know. The envelope starts with no signatures.
 */
export function createReceiptEnvelopeV2(receipt: ReceiptV2, knownExtensions: readonly string[] = []): ReceiptEnvelopeV2 {
  if (receipt.schemaVersion !== RECEIPT_V2_VERSION) throw new Error(`This code writes receipt ${RECEIPT_V2_VERSION}, not ${receipt.schemaVersion}.`);
  const validation = validateReceiptV2(receipt, knownExtensions);
  const problems = [...validation.errors, ...validation.notUnderstood.filter((item) => !item.startsWith("receipt.extensions.")).map((item) => `${item} is not part of this receipt format.`), ...validation.criticalNotUnderstood.map((name) => `Critical extension '${name}' is not one this writer knows.`)];
  if (problems.length > 0) throw new Error(`Invalid receipt: ${problems.join(" ")}`);
  const content = JSON.parse(canonicalizeJson(receipt)) as ReceiptV2;
  return { format: RECEIPT_FORMAT, receipt: content, integrity: { algorithm: "sha256", canonicalization: "RFC8785", digest: receiptDigestV2(content) }, signatures: [] };
}

/**
 * The exact bytes a signature covers: a small statement naming the receipt's content digest and the signature's own
 * metadata, canonicalized. Signing the statement rather than the receipt lets several issuers sign one receipt
 * independently, and covers who signed, with which key, and when they say they signed.
 */
export function signatureStatement(digest: string, signature: Omit<SignatureV2, "value">): Uint8Array {
  return new TextEncoder().encode(canonicalizeJson({
    type: SIGNATURE_STATEMENT_TYPE,
    receiptDigest: digest,
    issuer: { kind: signature.issuer.kind, id: signature.issuer.id },
    keyId: signature.keyId,
    algorithm: signature.algorithm,
    signedAt: signature.signedAt,
  }));
}

export interface StatementSigner {
  issuer: SignatureV2["issuer"];
  keyId: string;
  algorithm: SignatureV2["algorithm"];
  sign(statement: Uint8Array): Promise<Uint8Array>;
}

/** Adds one signature. The receipt content and its digest do not change, so existing signatures stay valid. */
export async function signReceiptV2(envelope: ReceiptEnvelopeV2, signer: StatementSigner, now: Date = new Date()): Promise<ReceiptEnvelopeV2> {
  const digest = receiptDigestV2(envelope.receipt);
  if (digest !== envelope.integrity.digest) throw new Error("Refusing to sign: the receipt content does not match its digest.");
  const meta = { issuer: signer.issuer, keyId: signer.keyId, algorithm: signer.algorithm, signedAt: now.toISOString() };
  const value = Buffer.from(await signer.sign(signatureStatement(digest, meta))).toString("base64");
  return { ...envelope, signatures: [...envelope.signatures, { ...meta, value }] };
}

/** Checks one signature. Returns undefined when this verifier has no key for it (the result is then "not-checked"). */
export type StatementVerifier = (statement: Uint8Array, signature: SignatureV2) => Promise<boolean | undefined>;

export interface ReceiptV2Verification {
  /** Content matches the digest, the content follows the format as far as understood, and no signature is bad. */
  valid: boolean;
  schemaVersion?: string;
  integrity: "match" | "mismatch" | "not-checked";
  /** full: everything understood; partial: a newer minor or extensions it ignores; none: a critical extension it does not know. */
  understood: "full" | "partial" | "none";
  notUnderstood: string[];
  signatures: Array<{ issuer: SignatureV2["issuer"]; keyId: string; algorithm: string; signedAt: string; result: "valid" | "invalid" | "not-checked" }>;
  /** The Gate verdict this reader may show: the receipt's, or UNKNOWN when it cannot interpret the receipt. */
  verdictForReader: "PASS" | "FAIL" | "UNKNOWN";
  errors: string[];
  reason: string;
}

/**
 * Verifies a receipt 2.x envelope. Never throws. What `valid` establishes: the content is the content that was
 * digested (and signed, for each valid signature). It does not establish that the work, the evidence, or any
 * evaluator was right, nor when anything happened (signedAt and the timestamps in the receipt are claims).
 */
export async function verifyReceiptV2(envelope: unknown, options: { verifySignature?: StatementVerifier; knownExtensions?: readonly string[] } = {}): Promise<ReceiptV2Verification> {
  const failed = (reason: string, errors: string[] = [reason], integrity: ReceiptV2Verification["integrity"] = "not-checked"): ReceiptV2Verification =>
    ({ valid: false, integrity, understood: "none", notUnderstood: [], signatures: [], verdictForReader: "UNKNOWN", errors, reason });
  try {
    if (!isPlainObject(envelope) || envelope.format !== RECEIPT_FORMAT) return failed(`Not a ${RECEIPT_FORMAT} envelope.`);
    const receipt = envelope.receipt;
    if (!isPlainObject(receipt)) return failed("The envelope has no receipt object.");
    const content = validateReceiptV2(receipt, options.knownExtensions ?? []);
    const shape: SpecCheck = { errors: [], notUnderstood: [] };
    checkSpec({ ...envelope, receipt: {} }, ENVELOPE_V2_SPEC, "envelope", content.newerMinor, shape);
    if (shape.errors.length > 0) return failed(`The envelope is malformed: ${shape.errors.join(" ")}`, shape.errors);

    const integrity = envelope.integrity as ReceiptEnvelopeV2["integrity"];
    const expected = Buffer.from(integrity.digest.slice("sha256:".length), "hex");
    const actual = createHash("sha256").update(canonicalizeJson(receipt), "utf8").digest();
    const matches = expected.length === actual.length && timingSafeEqual(expected, actual);

    const signatures: ReceiptV2Verification["signatures"] = [];
    for (const signature of envelope.signatures as SignatureV2[]) {
      let result: "valid" | "invalid" | "not-checked" = "not-checked";
      if (matches && options.verifySignature) {
        const answer = await options.verifySignature(signatureStatement(integrity.digest, signature), signature).catch(() => false);
        result = answer === undefined ? "not-checked" : answer ? "valid" : "invalid";
      } else if (!matches) result = "invalid";
      signatures.push({ issuer: signature.issuer, keyId: signature.keyId, algorithm: signature.algorithm, signedAt: signature.signedAt, result });
    }

    const notUnderstood = [...content.notUnderstood, ...shape.notUnderstood];
    const understood = content.criticalNotUnderstood.length > 0 ? "none" : notUnderstood.length > 0 ? "partial" : "full";
    const badSignatures = signatures.filter((item) => item.result === "invalid").length;
    const valid = matches && content.ok && badSignatures === 0;
    const verdict = (receipt.gate as { verdict?: unknown } | undefined)?.verdict;
    const verdictForReader = valid && understood !== "none" && (verdict === "PASS" || verdict === "FAIL") ? verdict : "UNKNOWN";
    const reason = !matches
      ? "The receipt content does not match its digest: it changed after it was written."
      : !content.ok
        ? `The receipt content does not follow the format: ${content.errors.join(" ")}`
        : badSignatures > 0
          ? `${badSignatures} signature(s) do not verify.`
          : [
            `Content matches its digest.`,
            signatures.length === 0 ? "No signatures: nobody vouches for who wrote it, and anyone able to edit the file could have recomputed the digest." : `${signatures.filter((item) => item.result === "valid").length} of ${signatures.length} signature(s) verified${signatures.some((item) => item.result === "not-checked") ? "; the rest could not be checked here (no key)" : ""}.`,
            understood === "none" ? `It needs extension(s) this reader does not know (${content.criticalNotUnderstood.join(", ")}), so its verdict reads as UNKNOWN here.` : understood === "partial" ? "Some parts are newer than this reader and were not interpreted." : "",
            "A valid receipt shows the content is unchanged; it does not show that the work or any judgment in it was right.",
          ].filter(Boolean).join(" ");
    return { valid, schemaVersion: String(receipt.schemaVersion), integrity: matches ? "match" : "mismatch", understood, notUnderstood, signatures, verdictForReader, errors: content.errors, reason };
  } catch (error) {
    return failed(`The receipt could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * A salted commitment to content a receipt must not hold (the prompt). The salt stays with the producer; revealing salt
 * and content later lets anyone check them against the receipt. Without the salt a short prompt cannot be guessed
 * from the receipt, which a plain hash would allow.
 */
export function commitmentValue(salt: Uint8Array, content: string): string {
  if (salt.length < 16) throw new Error("A commitment salt must be at least 16 bytes.");
  return `sha256:${createHmac("sha256", salt).update(content, "utf8").digest("hex")}`;
}
