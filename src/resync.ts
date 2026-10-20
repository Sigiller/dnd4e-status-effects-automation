/**
 * Re-synchronise status effects after a connection drop.
 *
 * Core reloads the page only when a reconnect took 5 s or longer; after a shorter drop the client reconnects
 * silently and never learns about document changes broadcast during the gap, so players keep showing statuses the
 * GM removed (or miss ones the GM added) until they reload. After every reconnect this module fetches the viewed
 * scene's effect data from the server, diffs it against the local copy and replays the missed changes through the
 * same socket handler a live broadcast goes through, so tokens, sheets and the HUD refresh exactly as they would
 * have. Scenes viewed later are resynced when the canvas draws them.
 *
 * Covered: effects on linked actors, base actors and unlinked tokens of a scene. Not covered: effects embedded in
 * items, and other changes lost in the gap (hit points, positions, chat); most of those self-heal on their next
 * change.
 */
import { MODULE_ID } from "./constants.js";
import { formatMessage } from "./i18n.js";
import { receiveSocketEvent, gameSocket } from "./socket.js";
import {
  actorEffectSources,
  deltaEffectSources,
  fetchEmbeddedSources,
  normalizeEffectSource,
  type EffectSource,
  type TokenSource,
} from "./types/foundry.js";

export interface EffectDiff {
  create: EffectSource[];
  update: EffectSource[];
  delete: string[];
}

/** Structural equality of plain JSON-like data (document sources carry no class instances). */
export function sameSource(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameSource(item, b[i]));
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => key in right && sameSource(left[key], right[key]));
}

/**
 * The creates, updates and deletes that turn `local` (this client's effect sources of one collection) into `fresh`
 * (the server's). Updates carry the whole fresh source; the receiving handler reduces it to the actual change.
 * For an unlinked token the sources are the ActorDelta's own entries, where a tombstone hides an inherited effect
 * and `baseIds` are the base actor's effect ids. Two rare restore cases can't be expressed as a replay and are
 * left alone: a tombstone that disappeared, and an override that reverted to the inherited version.
 */
export function diffEffects(local: EffectSource[], fresh: EffectSource[], baseIds: ReadonlySet<string> = new Set()): EffectDiff {
  const diff: EffectDiff = { create: [], update: [], delete: [] };
  const localById = new Map(local.map((source) => [source._id, source]));
  const freshIds = new Set(fresh.map((source) => source._id));
  for (const source of fresh) {
    const current = localById.get(source._id);
    if (source._tombstone) {
      if (!current?._tombstone) diff.delete.push(source._id);
    } else if (!current || current._tombstone) {
      diff.create.push(source);
    } else if (!sameSource(current, source)) {
      diff.update.push(source);
    }
  }
  for (const source of local) {
    if (freshIds.has(source._id) || source._tombstone || baseIds.has(source._id)) continue;
    diff.delete.push(source._id);
  }
  return diff;
}

export interface ReplayResponse {
  type: "ActiveEffect";
  action: "create" | "update" | "delete";
  broadcast: true;
  sideEffect: false;
  operation: Record<string, unknown>;
  result: unknown[];
  userId: string;
  timestamp: number;
}

export interface CollectionSnapshot {
  /** Uuid of the Actor or ActorDelta owning the effects. */
  parentUuid: string;
  local: EffectSource[];
  fresh: EffectSource[];
  baseIds?: ReadonlySet<string>;
}

/** Which user a replayed change is attributed to; never this client's own user (see replayUserId). */
export type ReplayUser = (source?: EffectSource) => string;

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item)) ?? [];
    group.push(item);
    groups.set(key(item), group);
  }
  return groups;
}

/**
 * Socket responses that replay the changes a client missed, in the shape the server broadcasts them (one
 * "modifyDocument" response per action and attributed user). Animations are off: these are catch-ups, not events.
 */
export function planResync(snapshots: CollectionSnapshot[], userFor: ReplayUser, now = Date.now()): ReplayResponse[] {
  const responses: ReplayResponse[] = [];
  const common = { documentName: "ActiveEffect", modifiedTime: now, render: true, animate: false };
  const response = (
    action: ReplayResponse["action"],
    userId: string,
    operation: Record<string, unknown>,
    result: unknown[]
  ): ReplayResponse => ({ type: "ActiveEffect", action, broadcast: true, sideEffect: false, operation, result, userId, timestamp: now });
  for (const { parentUuid, local, fresh, baseIds } of snapshots) {
    const diff = diffEffects(local, fresh, baseIds);
    if (diff.delete.length) {
      responses.push(response("delete", userFor(), { ...common, action: "delete", parentUuid, ids: diff.delete, deleteAll: false }, diff.delete));
    }
    for (const [userId, updates] of groupBy(diff.update, userFor)) {
      responses.push(response("update", userId, { ...common, action: "update", parentUuid, updates, diff: true, recursive: true }, updates));
    }
    for (const [userId, data] of groupBy(diff.create, userFor)) {
      responses.push(response("create", userId, { ...common, action: "create", parentUuid, data, renderSheet: false }, data));
    }
  }
  return responses;
}

/**
 * The user a replayed change is attributed to: whoever last modified the effect, else the active GM, else any other
 * user. Never this client's own user, so "originating client" side effects (dnd4e's dynamic automation, scrolling
 * text) don't run for a change this client merely caught up on.
 */
function replayUserId(source?: EffectSource): string {
  const self = game.user?.id ?? "";
  const users = game.users;
  const modifier = source?._stats?.lastModifiedBy;
  if (modifier && modifier !== self && users?.has(modifier)) return modifier;
  const gm = users?.activeGM;
  if (gm && gm.id !== self) return gm.id;
  const other = users?.find((user) => user.id !== self && user.isGM) ?? users?.find((user) => user.id !== self);
  return other?.id ?? self;
}

async function sceneSnapshots(scene: Scene.Implementation): Promise<CollectionSnapshot[]> {
  const sceneUuid = scene.uuid;
  if (!sceneUuid) return [];
  const tokens = scene.tokens.contents;
  const actors = game.actors;
  const actorIds = [...new Set(tokens.flatMap((token) => (token.actorId && actors?.has(token.actorId) ? [token.actorId] : [])))];
  const [freshTokens, ...freshActorEffects] = await Promise.all([
    fetchEmbeddedSources<TokenSource>("Token", sceneUuid),
    ...actorIds.map((actorId) => fetchEmbeddedSources<EffectSource>("ActiveEffect", `Actor.${actorId}`)),
  ]);
  const snapshots: CollectionSnapshot[] = [];
  // Base and linked actors first: their changes propagate to the tokens before the deltas are compared.
  actorIds.forEach((actorId, i) => {
    const actor = actors?.get(actorId);
    const fresh = freshActorEffects[i];
    if (actor?.uuid && fresh) {
      snapshots.push({ parentUuid: actor.uuid, local: actorEffectSources(actor), fresh: fresh.map(normalizeEffectSource) });
    }
  });
  for (const token of tokens) {
    const delta = token.delta;
    if (token.actorLink || !delta?.uuid || !token.actorId) continue;
    const fresh = freshTokens.find((source) => source._id === token.id);
    if (!fresh) continue;
    const base = actors?.get(token.actorId);
    snapshots.push({
      parentUuid: delta.uuid,
      local: deltaEffectSources(token),
      fresh: (fresh.delta?.effects ?? []).map(normalizeEffectSource),
      baseIds: new Set(base ? actorEffectSources(base).map((source) => source._id) : []),
    });
  }
  return snapshots;
}

const pending = new Map<string, Promise<void>>();
const syncedAt = new Map<string, number>();
let lastReconnect = 0;

function sceneKey(scene: Scene.Implementation): string {
  return scene.uuid ?? scene.name;
}

/** Fetch the scene's effect data and replay whatever this client missed. */
export async function resyncScene(scene: Scene.Implementation): Promise<void> {
  const key = sceneKey(scene);
  const running = pending.get(key);
  if (running) return running;
  const startedAt = Date.now();
  const task = (async () => {
    try {
      const responses = planResync(await sceneSnapshots(scene), replayUserId);
      const count = responses.reduce((total, { result }) => total + result.length, 0);
      syncedAt.set(key, startedAt);
      if (!count) {
        console.debug(`${MODULE_ID} | Status effects on ${scene.name} are in sync`);
        return;
      }
      console.debug(
        `${MODULE_ID} | Resync plan for ${scene.name}`,
        responses.map(({ action, operation, result }) => ({ action, parent: operation.parentUuid, result }))
      );
      receiveSocketEvent("modifyDocumentBatch", { results: responses });
      console.info(`${MODULE_ID} | Re-synced ${String(count)} status effect change(s) on ${scene.name}`);
      ui.notifications?.info(formatMessage("DSEA.Resync.Applied", { count }));
    } catch (error) {
      console.warn(`${MODULE_ID} | Status effect resync of ${scene.name} failed`, error);
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, task);
  return task;
}

/** Resync the viewed scene after every reconnect, and other scenes when they're viewed after one. */
export function registerResync(): void {
  Hooks.once("ready", () => {
    // The server emits "session" on every (re)connection; the initial one happened before ready.
    gameSocket().on("session", () => {
      lastReconnect = Date.now();
      const scene = canvas?.scene;
      if (scene) void resyncScene(scene);
    });
    Hooks.on("canvasReady", (drawn) => {
      const scene = drawn.scene;
      if (scene && (syncedAt.get(sceneKey(scene)) ?? 0) < lastReconnect) void resyncScene(scene);
    });
  });
}
