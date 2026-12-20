export const EXPECTED_PROJECT_REF = "sabulxbfdimoqnbgnmso";
export const VERIFIED_OWNER_ID = "361520ad-09bf-4901-a391-871eeb704e37";
export const REQUIRED_CONFIRMATION =
  "run_user_zero_historical_photo_rendition_backfill";

export const HISTORICAL_CANARY_BASELINE = Object.freeze({
  uploaded: 224,
  pending: 2,
  withOriginal: 224,
  complete: 113,
  eligible: 111,
  missingBoth: 111,
  partial: 0,
  missingOriginal: 0,
  malformed: 0,
  otherStatus: 0,
});

export const BACKFILL_MEDIA_SCOPES = Object.freeze([
  "home_hero",
  "garden_cover",
  "garden_general",
  "cycle_evidence",
]);

export type BackfillPhase = "canary" | "resume";

export type BackfillRequest = {
  action: string;
  cursor: string | null;
  limit: number;
};

export function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value);
}

export async function confirmationSecretMatches(
  configured: string,
  supplied: string,
) {
  if (configured.length < 32 || supplied.length !== configured.length) {
    return false;
  }
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(configured)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a[index]! ^ b[index]!;
  }
  return difference === 0;
}

export function parseBackfillRequest(
  value: unknown,
  phase: BackfillPhase,
): BackfillRequest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const allowedKeys = phase === "canary"
    ? new Set(["action", "limit"])
    : new Set(["action", "limit", "cursor"]);
  if (Object.keys(body).some((key) => !allowedKeys.has(key))) return null;
  if (body.action !== REQUIRED_CONFIRMATION) return null;

  const cursor = body.cursor === undefined || body.cursor === null
    ? null
    : body.cursor;
  if (phase === "canary") {
    if (body.limit !== 1 || cursor !== null) return null;
    return { action: REQUIRED_CONFIRMATION, cursor: null, limit: 1 };
  }

  const limit = body.limit === undefined ? 3 : body.limit;
  if (
    typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 ||
    limit > 3 || (cursor !== null && !isUuid(cursor))
  ) return null;
  return {
    action: REQUIRED_CONFIRMATION,
    cursor: typeof cursor === "string" ? cursor.toLowerCase() : null,
    limit,
  };
}

export type BackfillInventoryCounts = {
  uploaded: number;
  pending: number;
  withOriginal: number;
  complete: number;
  eligible: number;
  missingBoth: number;
  partial: number;
  missingOriginal: number;
  malformed: number;
  otherStatus: number;
};

export function canaryBaselineMatches(counts: BackfillInventoryCounts) {
  return Object.entries(HISTORICAL_CANARY_BASELINE).every(([key, value]) =>
    counts[key as keyof BackfillInventoryCounts] === value
  );
}

export function canaryAfterBaselineMatches(counts: BackfillInventoryCounts) {
  return counts.uploaded === 224 && counts.pending === 2 &&
    counts.withOriginal === 224 && counts.complete === 114 &&
    counts.eligible === 110 && counts.missingBoth === 110 &&
    counts.partial === 0 && counts.missingOriginal === 0 &&
    counts.malformed === 0 && counts.otherStatus === 0;
}

export function resumeBaselineIsSafe(counts: BackfillInventoryCounts) {
  return counts.uploaded === HISTORICAL_CANARY_BASELINE.uploaded &&
    counts.pending === HISTORICAL_CANARY_BASELINE.pending &&
    counts.withOriginal === counts.uploaded &&
    counts.missingOriginal === 0 && counts.malformed === 0 &&
    counts.otherStatus === 0 && counts.complete + counts.eligible ===
      counts.uploaded;
}

export async function sha256Json(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function isPinnedDatabaseUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    const refInUsername = decodeURIComponent(url.username).split(".")[1];
    return url.protocol === "postgres:" || url.protocol === "postgresql:"
      ? url.hostname === `db.${EXPECTED_PROJECT_REF}.supabase.co` ||
        refInUsername === EXPECTED_PROJECT_REF
      : false;
  } catch {
    return false;
  }
}
