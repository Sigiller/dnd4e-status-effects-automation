/**
 * Typed cast points for raw core document data this module reads over the socket or from `_source`.
 */

/** An ActiveEffect source as stored in an Actor's or an ActorDelta's `effects` array; a delta's may hold tombstones. */
export interface EffectSource {
  _id: string;
  _tombstone?: boolean;
  _stats?: { lastModifiedBy?: string | null };
  [key: string]: unknown;
}

/** The part of a Token source this module reads: the ActorDelta's own effects. */
export interface TokenSource {
  _id: string;
  delta?: { effects?: EffectSource[] } | null;
}

/** The ActorDelta's own effect sources of an unlinked token (overrides, additions and tombstones). */
export function deltaEffectSources(token: TokenDocument.Implementation): EffectSource[] {
  return (token.delta?.effects._source as unknown as EffectSource[] | undefined) ?? [];
}

export function actorEffectSources(actor: Actor.Implementation): EffectSource[] {
  return actor.effects._source as unknown as EffectSource[];
}

/**
 * An effect source as this client would store it. The server keeps `system` raw (the system's data model only
 * exists on the client), so server data must pass through the client model before it compares equal to `_source`.
 */
export function normalizeEffectSource(source: EffectSource): EffectSource {
  if (source._tombstone) return source;
  return ActiveEffect.implementation.fromSource(source as never).toObject() as unknown as EffectSource;
}

interface GetResponse {
  result?: unknown;
}

/** Fetch the current source data of an embedded collection from the server (a "get" database request). */
export async function fetchEmbeddedSources<T>(documentName: string, parentUuid: string): Promise<T[]> {
  const socketInterface = foundry.helpers.SocketInterface as unknown as {
    dispatch: (event: string, request: object) => Promise<GetResponse>;
  };
  const response = await socketInterface.dispatch("modifyDocument", {
    type: documentName,
    action: "get",
    operation: { parentUuid, query: {} },
  });
  return Array.isArray(response.result) ? (response.result as T[]) : [];
}
