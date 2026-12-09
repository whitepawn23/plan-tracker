/** Signs a time-limited read of one plan for a Work panel that already received the snapshot. */
import { createHmac, timingSafeEqual } from "node:crypto";

const grantLifetimeMs = 8 * 60 * 60 * 1000;

function digest(secret: Buffer, planId: string, owner: string, expires: string) {
  return createHmac("sha256", secret).update(`work-panel:v1\0${planId}\0${owner}\0${expires}`).digest();
}

/** Called only after a context-scoped read of the plan. The owner never leaves the server. */
export function issuePanelReadGrant(secret: Buffer, planId: string, owner: string): string {
  const expires = String(Date.now() + grantLifetimeMs);
  return `${expires}.${digest(secret, planId, owner, expires).toString("hex")}`;
}

/** Checks a schema-validated grant against the plan's current owner without trusting request metadata. */
export function verifyPanelReadGrant(secret: Buffer, planId: string, owner: string, grant: string): boolean {
  const separator = grant.indexOf(".");
  const expires = grant.slice(0, separator);
  if (Number(expires) <= Date.now()) return false;
  const signature = Buffer.from(grant.slice(separator + 1), "hex");
  return timingSafeEqual(signature, digest(secret, planId, owner, expires));
}
