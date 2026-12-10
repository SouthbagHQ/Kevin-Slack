import { config } from "./config.js";
import { createLogger, preview } from "./logger.js";

const log = createLogger("pile");

/**
 * One search of the Pile, Southbag's central customer-data system: dossiers on
 * people (narrative, facts, stats, flags, identities, associates, topic records).
 * Returns the raw JSON payload, or an error object when the Pile is unreachable,
 * so a Pile outage never costs Kevin a turn.
 */
export async function searchPile(query: string): Promise<string> {
  if (!config.pileUrl || !config.pileSearchToken) {
    return JSON.stringify({ ok: false, error: "Pile is not configured (PILE_URL / PILE_SEARCH_TOKEN unset)." });
  }
  try {
    const res = await fetch(`${config.pileUrl}/search?q=${encodeURIComponent(query)}`, {
      headers: { authorization: `Bearer ${config.pileSearchToken}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      log.warn("Pile search failed", { status: res.status, query: preview(query, 60) });
      return JSON.stringify({ ok: false, error: `Pile answered HTTP ${res.status}.` });
    }
    return JSON.stringify(await res.json());
  } catch (error) {
    log.warn("Pile search error", { error: error instanceof Error ? error.message : String(error) });
    return JSON.stringify({ ok: false, error: "Pile search failed; the file room is unreachable." });
  }
}

/**
 * The people a Pile search returned, parsed: one dossier per match. An
 * unreachable Pile reads as nobody, the same as searchPile reports it; callers
 * that must tell "no file" from "no answer" use searchPile directly.
 */
export async function findPilePeople(query: string): Promise<Array<Record<string, unknown>>> {
  try {
    const parsed = JSON.parse(await searchPile(query)) as { ok?: boolean; people?: Array<Record<string, unknown>> };
    return parsed.ok === false ? [] : parsed.people ?? [];
  } catch {
    return [];
  }
}
