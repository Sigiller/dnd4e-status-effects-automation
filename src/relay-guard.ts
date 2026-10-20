/**
 * Dedupe dnd4e's player → GM socket relays across GM clients.
 *
 * dnd4e relays effect application ("applyTokenEffect"), effect ending ("endTokenEffects") and ongoing damage
 * ("autoDoTs") from players to the GM over its "system.dnd4e" socket channel, and every connected GM client handles
 * each message. With two GM clients (two GM users, or one GM user in two windows) every relayed effect is created
 * twice and ongoing damage lands twice. Two layers:
 * 1. Only the active GM handles those operations, which dedupes different GM users.
 * 2. A relayed effect creation carries an _id chosen by the sender and is created with keepId, so the server rejects
 *    a second creation of the same effect, which dedupes two clients of the same GM user. (Ongoing damage relayed to
 *    two clients of one GM user is not deduped; keep one GM window open.)
 */
import { MODULE_ID } from "./constants.js";
import { gameSocket } from "./socket.js";

const CHANNEL = "system.dnd4e";

/** dnd4e socket operations that only a GM should perform, and that mutate the world. */
export const RELAYED_GM_OPERATIONS: ReadonlySet<string> = new Set(["applyTokenEffect", "endTokenEffects", "autoDoTs"]);

export interface RelayMessage {
  operation?: unknown;
  effectData?: unknown;
  [key: string]: unknown;
}

export function isRelayMessage(value: unknown): value is RelayMessage {
  return typeof value === "object" && value !== null;
}

/** Whether this client should handle a dnd4e socket message: GM-only operations go to the active GM only. */
export function shouldHandleRelay(message: RelayMessage, isActiveGM: boolean): boolean {
  if (typeof message.operation !== "string" || !RELAYED_GM_OPERATIONS.has(message.operation)) return true;
  return isActiveGM;
}

/** Give a relayed effect creation a fixed _id, so every GM client that handles it creates the same document. */
export function stampEffectId(message: RelayMessage, id: string): RelayMessage {
  if (message.operation !== "applyTokenEffect" || !isRelayMessage(message.effectData)) return message;
  if (typeof message.effectData._id === "string") return message;
  return { ...message, effectData: { ...message.effectData, _id: id } };
}

const DUPLICATE_ID = "already exists within the parent collection";

/** Whether a creation error means another GM client already created the same effect. */
export function isDuplicateCreation(error: unknown): boolean {
  return error instanceof Error && error.message.includes(DUPLICATE_ID);
}

/** Sender side: stamp outgoing effect applications with an id. */
function wrapEmit(): void {
  const target = gameSocket();
  const emit = target.emit.bind(target);
  target.emit = (event, ...args) => {
    if (event === CHANNEL && isRelayMessage(args[0])) args[0] = stampEffectId(args[0], foundry.utils.randomID());
    return emit(event, ...args);
  };
}

/** Receiver side: route the GM-only operations to the active GM only. Must run after the system registered its listener. */
function filterListeners(): void {
  const target = gameSocket();
  // listeners() returns the live array; copy it before off()/on() change it.
  for (const listener of [...target.listeners(CHANNEL)]) {
    target.off(CHANNEL, listener);
    target.on(CHANNEL, (...args) => {
      const message = args[0];
      if (isRelayMessage(message) && !shouldHandleRelay(message, Boolean(game.users?.activeGM?.isSelf))) return;
      listener(...args);
    });
  }
}

/** Actor4e#newActiveEffectSocket (the applyTokenEffect handler) as a `this`-typed property. */
interface EffectSocketHost {
  newActiveEffectSocket: (this: Actor.Implementation, effectData: Record<string, unknown>) => Promise<unknown>;
}

/** Receiver side: create stamped effects with their id, and treat a duplicate as already handled elsewhere. */
function wrapEffectCreation(): void {
  const prototype = CONFIG.Actor.documentClass.prototype as unknown as EffectSocketHost;
  const original = prototype.newActiveEffectSocket;
  prototype.newActiveEffectSocket = async function (this: Actor.Implementation, effectData) {
    if (typeof effectData._id !== "string") return original.call(this, effectData);
    try {
      return await this.createEmbeddedDocuments("ActiveEffect", [effectData as never], { keepId: true });
    } catch (error) {
      if (isDuplicateCreation(error)) {
        console.debug(`${MODULE_ID} | Relayed effect ${effectData._id} was already created by another GM client`);
        return [];
      }
      throw error;
    }
  };
}

/** Install the relay guard. Call during init; the listener filter waits for the system's ready hook. */
export function registerRelayGuard(): void {
  wrapEmit();
  wrapEffectCreation();
  Hooks.once("ready", filterListeners);
}
