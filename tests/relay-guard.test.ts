import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDuplicateCreation, shouldHandleRelay, stampEffectId } from "../src/relay-guard.js";

describe("shouldHandleRelay", () => {
  it("routes GM-only relays to the active GM only", () => {
    for (const operation of ["applyTokenEffect", "endTokenEffects", "autoDoTs"]) {
      assert.equal(shouldHandleRelay({ operation }, true), true, operation);
      assert.equal(shouldHandleRelay({ operation }, false), false, operation);
    }
  });

  it("leaves targeted and refresh relays to every client", () => {
    for (const operation of ["promptEoTSaves", "refreshSaveEffects", "refreshDayEndEffects", "shareItem", undefined]) {
      assert.equal(shouldHandleRelay({ operation }, false), true, String(operation));
    }
  });
});

describe("stampEffectId", () => {
  it("adds an id to an effect application", () => {
    const stamped = stampEffectId({ operation: "applyTokenEffect", effectData: { name: "Dazed" } }, "abc");
    assert.deepEqual(stamped, { operation: "applyTokenEffect", effectData: { name: "Dazed", _id: "abc" } });
  });

  it("keeps an id the sender already chose", () => {
    const message = { operation: "applyTokenEffect", effectData: { name: "Dazed", _id: "keep" } };
    assert.equal(stampEffectId(message, "abc"), message);
  });

  it("leaves other operations and malformed data alone", () => {
    const other = { operation: "autoDoTs", actorID: "x" };
    assert.equal(stampEffectId(other, "abc"), other);
    const broken = { operation: "applyTokenEffect", effectData: "nope" };
    assert.equal(stampEffectId(broken, "abc"), broken);
  });
});

describe("isDuplicateCreation", () => {
  it("recognises the server's duplicate-id rejection", () => {
    assert.equal(
      isDuplicateCreation(new Error("The _id [7jECd9pWvJYLeWol] already exists within the parent collection: Actor [x] effects")),
      true
    );
    assert.equal(isDuplicateCreation(new Error("You do not have permission")), false);
    assert.equal(isDuplicateCreation("already exists within the parent collection"), false);
  });
});
