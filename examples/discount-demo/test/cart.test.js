import { test } from "node:test";
import assert from "node:assert/strict";
import { subtotal, total } from "../src/cart.js";

const cart = [{ price: 20, quantity: 2 }, { price: 15, quantity: 1 }];

test("subtotal adds price times quantity", () => assert.equal(subtotal(cart), 55));
test("total without a code is the subtotal", () => assert.equal(total(cart), 55));
test("SAVE10 takes 10% off", () => assert.equal(total(cart, "SAVE10"), 49.5));
test("an unknown code changes nothing", () => assert.equal(total(cart, "NOPE"), 55));
test("discount never goes below zero", () => assert.equal(total([{ price: 3, quantity: 1 }], "FIVEOFF"), 0));
test("codes work in any letter case", () => assert.equal(total(cart, "save10"), 49.5));
