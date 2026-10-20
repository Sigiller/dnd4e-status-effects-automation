import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffEffects, planResync, sameSource, type CollectionSnapshot } from "../src/resync.js";
import type { EffectSource } from "../src/types/foundry.js";

const dazed = (extra: Record<string, unknown> = {}): EffectSource => ({ _id: "dazed1", name: "Dazed", changes: [{ key: "a", value: "1" }], ...extra });
const tombstone = (id: string): EffectSource => ({ _id: id, _tombstone: true });

describe("sameSource", () => {
  it("compares nested data structurally regardless of key order", () => {
    assert.equal(sameSource({ a: [1, { b: 2 }], c: null }, { c: null, a: [1, { b: 2 }] }), true);
    assert.equal(sameSource({ a: [1, 2] }, { a: [2, 1] }), false);
    assert.equal(sameSource({ a: 1 }, { a: 1, b: undefined }), false);
    assert.equal(sameSource(null, {}), false);
  });
});

describe("diffEffects", () => {
  it("is empty when local and server agree", () => {
    assert.deepEqual(diffEffects([dazed(), tombstone("x")], [tombstone("x"), dazed()]), { create: [], update: [], delete: [] });
  });

  it("deletes an effect the server no longer has", () => {
    assert.deepEqual(diffEffects([dazed()], []).delete, ["dazed1"]);
  });

  it("creates an effect the server has and this client lacks", () => {
    const fresh = dazed();
    assert.deepEqual(diffEffects([], [fresh]).create, [fresh]);
  });

  it("updates an effect whose source changed, with the whole fresh source", () => {
    const fresh = dazed({ changes: [{ key: "a", value: "2" }] });
    const diff = diffEffects([dazed()], [fresh]);
    assert.deepEqual(diff, { create: [], update: [fresh], delete: [] });
  });

  it("replays the deletion of an inherited effect as a tombstone", () => {
    // The base actor's effect is visible locally (no delta entry); the server tombstoned it.
    assert.deepEqual(diffEffects([], [tombstone("base1")], new Set(["base1"])).delete, ["base1"]);
    // Local override of the inherited effect, tombstoned on the server.
    assert.deepEqual(diffEffects([{ _id: "base1", name: "Override" }], [tombstone("base1")], new Set(["base1"])).delete, ["base1"]);
  });

  it("creates an override that replaced a local tombstone", () => {
    const fresh = { _id: "base1", name: "Override" };
    assert.deepEqual(diffEffects([tombstone("base1")], [fresh], new Set(["base1"])).create, [fresh]);
  });

  it("leaves the restore cases alone", () => {
    assert.deepEqual(diffEffects([tombstone("base1")], [], new Set(["base1"])), { create: [], update: [], delete: [] });
    assert.deepEqual(diffEffects([{ _id: "base1", name: "Override" }], [], new Set(["base1"])), { create: [], update: [], delete: [] });
  });
});

describe("planResync", () => {
  const userFor = (source?: EffectSource) => (typeof source?._stats?.lastModifiedBy === "string" ? source._stats.lastModifiedBy : "gm");

  it("builds one broadcast-shaped response per action and user, per parent", () => {
    const created = dazed({ _id: "new1", _stats: { lastModifiedBy: "p1" } });
    const createdByGm = dazed({ _id: "new2", _stats: { lastModifiedBy: "gm" } });
    const updated = dazed({ _stats: { lastModifiedBy: "p1" }, changes: [] });
    const snapshots: CollectionSnapshot[] = [
      { parentUuid: "Actor.a", local: [dazed({ _stats: { lastModifiedBy: "p1" } }), { _id: "gone" }], fresh: [updated, created, createdByGm] },
      { parentUuid: "Scene.s.Token.t.ActorDelta.t", local: [], fresh: [tombstone("base1")], baseIds: new Set(["base1"]) },
    ];
    const responses = planResync(snapshots, userFor, 123);
    assert.deepEqual(
      responses.map(({ type, action, userId, operation, result, timestamp, broadcast, sideEffect }) => ({
        type, action, userId, parent: operation.parentUuid, result, timestamp, broadcast, sideEffect,
      })),
      [
        { type: "ActiveEffect", action: "delete", userId: "gm", parent: "Actor.a", result: ["gone"], timestamp: 123, broadcast: true, sideEffect: false },
        { type: "ActiveEffect", action: "update", userId: "p1", parent: "Actor.a", result: [updated], timestamp: 123, broadcast: true, sideEffect: false },
        { type: "ActiveEffect", action: "create", userId: "p1", parent: "Actor.a", result: [created], timestamp: 123, broadcast: true, sideEffect: false },
        { type: "ActiveEffect", action: "create", userId: "gm", parent: "Actor.a", result: [createdByGm], timestamp: 123, broadcast: true, sideEffect: false },
        { type: "ActiveEffect", action: "delete", userId: "gm", parent: "Scene.s.Token.t.ActorDelta.t", result: ["base1"], timestamp: 123, broadcast: true, sideEffect: false },
      ]
    );
    const [del, upd, cre] = responses;
    assert.deepEqual(del?.operation, { documentName: "ActiveEffect", modifiedTime: 123, render: true, animate: false, action: "delete", parentUuid: "Actor.a", ids: ["gone"], deleteAll: false });
    assert.deepEqual(upd?.operation, { documentName: "ActiveEffect", modifiedTime: 123, render: true, animate: false, action: "update", parentUuid: "Actor.a", updates: [updated], diff: true, recursive: true });
    assert.deepEqual(cre?.operation, { documentName: "ActiveEffect", modifiedTime: 123, render: true, animate: false, action: "create", parentUuid: "Actor.a", data: [created], renderSheet: false });
  });

  it("returns nothing when every collection is in sync", () => {
    assert.deepEqual(planResync([{ parentUuid: "Actor.a", local: [dazed()], fresh: [dazed()] }], userFor), []);
  });
});
