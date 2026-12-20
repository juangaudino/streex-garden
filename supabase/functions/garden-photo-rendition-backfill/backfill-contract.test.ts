import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  canaryAfterBaselineMatches,
  canaryBaselineMatches,
  confirmationSecretMatches,
  HISTORICAL_CANARY_BASELINE,
  isPinnedDatabaseUrl,
  parseBackfillRequest,
  REQUIRED_CONFIRMATION,
  resumeBaselineIsSafe,
  VERIFIED_OWNER_ID,
} from "./backfill-contract.ts";

describe("temporary admin backfill authorization and phase contract", () => {
  it("requires the configured high-entropy confirmation secret", async () => {
    const secret = "test-only-high-entropy-confirmation-secret-value";
    await expect(confirmationSecretMatches(secret, secret)).resolves.toBe(true);
    await expect(confirmationSecretMatches(secret, secret + "x"))
      .resolves.toBe(false);
    await expect(confirmationSecretMatches("short", "short"))
      .resolves.toBe(false);
  });

  it("pins the canary phase to exactly one photo with no cursor or caller scope", () => {
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 1,
    }, "canary")).toEqual({
      action: REQUIRED_CONFIRMATION,
      cursor: null,
      limit: 1,
    });
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 1,
      cursor: "b4c972fd-b19a-4b80-a5a2-9c0e6fbe647f",
    }, "canary")).toBeNull();
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 2,
    }, "canary")).toBeNull();
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 1,
      owner_id: VERIFIED_OWNER_ID,
    }, "canary")).toBeNull();
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 1,
      phase: "resume",
    }, "canary")).toBeNull();
  });

  it("allows serial resume batches no larger than three and validates cursors", () => {
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 3,
      cursor: "b4c972fd-b19a-4b80-a5a2-9c0e6fbe647f",
    }, "resume")).toEqual({
      action: REQUIRED_CONFIRMATION,
      cursor: "b4c972fd-b19a-4b80-a5a2-9c0e6fbe647f",
      limit: 3,
    });
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 4,
    }, "resume")).toBeNull();
    expect(parseBackfillRequest({
      action: REQUIRED_CONFIRMATION,
      limit: 3,
      cursor: "not-a-photo-id",
    }, "resume")).toBeNull();
  });

  it("requires the exact fresh canary cross-check and inventory conservation on resume", () => {
    expect(canaryBaselineMatches(HISTORICAL_CANARY_BASELINE)).toBe(true);
    expect(canaryAfterBaselineMatches({
      ...HISTORICAL_CANARY_BASELINE,
      complete: 114,
      eligible: 110,
      missingBoth: 110,
    })).toBe(true);
    expect(canaryBaselineMatches({
      ...HISTORICAL_CANARY_BASELINE,
      malformed: 1,
    })).toBe(false);
    expect(resumeBaselineIsSafe({
      ...HISTORICAL_CANARY_BASELINE,
      complete: 117,
      eligible: 107,
    })).toBe(true);
    expect(resumeBaselineIsSafe({
      ...HISTORICAL_CANARY_BASELINE,
      uploaded: 225,
      complete: 114,
      eligible: 111,
    })).toBe(false);
  });

  it("accepts only a database URL pinned by the expected project host or pooler username", () => {
    expect(isPinnedDatabaseUrl(
      "postgresql://postgres:secret@db.sabulxbfdimoqnbgnmso.supabase.co:5432/postgres",
    )).toBe(true);
    expect(isPinnedDatabaseUrl(
      "postgres://postgres.sabulxbfdimoqnbgnmso:secret@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
    )).toBe(true);
    expect(isPinnedDatabaseUrl(
      "postgres://postgres:secret@db.other-project.supabase.co:5432/postgres",
    )).toBe(false);
  });

  it("validates the confirmation before any database or privileged client is created", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const config = readFileSync(
      new URL("../../config.toml", import.meta.url),
      "utf8",
    );
    const handler = source.slice(source.indexOf("Deno.serve("));
    const gate = handler.indexOf("confirmationSecretMatches(");
    const client = handler.indexOf("createClient(supabaseUrl, serviceRoleKey");
    const database = handler.indexOf("postgres(databaseUrl");
    const manifest = handler.indexOf("loadFreshInventory(db, adminClient)");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(client);
    expect(gate).toBeLessThan(database);
    expect(gate).toBeLessThan(manifest);
    expect(source).not.toContain("auth.getUser");
    expect(config).toContain(
      "[functions.garden-photo-rendition-backfill]\nverify_jwt = false",
    );
    expect(source).toContain(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
    );
    expect(source).toContain("where owner_id = ${VERIFIED_OWNER_ID}::uuid");
    expect(source).toContain("upload(path, bytes, {");
    expect(source).toContain("upsert: false");
    expect(source).not.toMatch(
      /\b(?:insert|update|delete)\s+into\s+garden\.(?:photos|events)/i,
    );
  });
});
