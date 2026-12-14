/**
 * Transfer state machine: DRAFT -> DISPATCHED -> RECEIVED.
 * Enforced server-side; any other transition is rejected.
 */
export type TransferStatusValue = "DRAFT" | "DISPATCHED" | "RECEIVED";

export const ALLOWED_TRANSITIONS: Record<TransferStatusValue, TransferStatusValue[]> = {
  DRAFT: ["DISPATCHED"],
  DISPATCHED: ["RECEIVED"],
  RECEIVED: [],
};

const ORDER: Record<TransferStatusValue, number> = { DRAFT: 0, DISPATCHED: 1, RECEIVED: 2 };

export interface TransitionCheck {
  ok: boolean;
  /** 400 = invalid/out-of-order transition, 409 = step already applied (duplicate). */
  status?: 400 | 409;
  error?: string;
}

export function checkTransition(from: TransferStatusValue, to: TransferStatusValue): TransitionCheck {
  if (ALLOWED_TRANSITIONS[from]?.includes(to)) {
    return { ok: true };
  }
  if (from === to || (ORDER[from] > ORDER[to] && to !== "DRAFT")) {
    return { ok: false, status: 409, error: `Transfer is already ${from}; cannot move to ${to} again` };
  }
  const required = (Object.keys(ALLOWED_TRANSITIONS) as TransferStatusValue[]).find((s) =>
    ALLOWED_TRANSITIONS[s].includes(to),
  );
  const hint = required ? `; transfer must be ${required} first` : "";
  return { ok: false, status: 400, error: `Invalid transfer status transition ${from} -> ${to}${hint}` };
}
