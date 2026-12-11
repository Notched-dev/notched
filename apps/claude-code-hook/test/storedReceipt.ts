// What the hook writes to disk is receipt 2.0: these check a stored file the way a reader would, synchronously.
import assert from "node:assert/strict";
import { RECEIPT_FORMAT, receiptDigestV2, validateReceiptV2 } from "@notched/receipts";

/** A stored receipt is an unsigned, valid 2.0 envelope whose digest matches its content. */
export function assertStoredReceipt(envelope: any): void {
  assert.equal(envelope.format, RECEIPT_FORMAT);
  const validation = validateReceiptV2(envelope.receipt);
  assert.equal(validation.ok, true, validation.errors.join(" | "));
  assert.equal(envelope.integrity.digest, receiptDigestV2(envelope.receipt), "the digest covers the stored content");
  assert.deepEqual(envelope.signatures, [], "Notched's local writers do not sign");
  for (const item of envelope.receipt.limitations) assert.notEqual(item.code, "other", `a limitation sentence without a code: ${item.text}`);
}

/** The limitation sentences of a stored receipt. */
export function limitationTexts(envelope: any): string[] {
  return envelope.receipt.limitations.map((item: { text: string }) => item.text);
}
