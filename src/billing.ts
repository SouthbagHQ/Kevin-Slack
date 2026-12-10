import { config } from "./config.js";
import { createLogger, preview } from "./logger.js";

const log = createLogger("billing");

export type ChargeResult =
  | { ok: true; userId: string; amount: number; balance: number }
  | { ok: false; error: string };

/**
 * One charge against a Southbag banking account through the billing bridge
 * (southbag-billing-bridge): the only path from Kevin-slack into banking. The
 * bridge authenticates with its own token and calls banking's Billing.charge;
 * billing is central, so no local policy is duplicated here. An unreachable
 * bridge never costs Kevin a turn: the failure comes back as a tool result.
 */
export async function chargeFee({ userId, amountCents, reason, email, name, idempotencyKey }: { userId: string; amountCents: number; reason: string; email?: string; name?: string; idempotencyKey: string }): Promise<ChargeResult> {
  if (!config.billingBridgeUrl || !config.billingBridgeToken) {
    return { ok: false, error: "Billing bridge is not configured (BILLING_BRIDGE_URL / BILLING_BRIDGE_TOKEN unset)." };
  }
  try {
    const res = await fetch(`${config.billingBridgeUrl}/charge`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.billingBridgeToken}` },
      body: JSON.stringify({ userId, amount: amountCents, product: "Kevin", description: reason, email, name, idempotencyKey }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: { balance?: number; opened?: boolean; duplicate?: boolean } };
    if (!res.ok || payload.ok === false) {
      log.warn("Billing bridge charge failed", { status: res.status, error: payload.error, userId: preview(userId, 12) });
      return { ok: false, error: payload.error ?? `Billing bridge answered HTTP ${res.status}.` };
    }
    log.info("Billing bridge charge posted", { userId: preview(userId, 12), amountCents });
    return { ok: true, userId, amount: amountCents, balance: typeof payload.result?.balance === "number" ? payload.result.balance : NaN };
  } catch (error) {
    log.warn("Billing bridge error", { error: error instanceof Error ? error.message : String(error) });
    return { ok: false, error: "Billing bridge is unreachable; the fee did not post." };
  }
}
