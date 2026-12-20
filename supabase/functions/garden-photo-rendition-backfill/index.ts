import postgres from "npm:postgres@3.4.7";
import { createClient } from "npm:@supabase/supabase-js@2.115.0";
import {
  inspectPhotoFolder,
  PHOTO_RENDITION_SPECS,
  photoRenditionPath,
  selectBackfillPhotos,
} from "../_shared/photo-rendition-spec.mjs";
import {
  encodePhotoRendition,
  initializePhotoRenditionEncoder,
  validatePhotoRendition,
} from "../_shared/photo-rendition-image.ts";
import {
  BACKFILL_MEDIA_SCOPES,
  canaryAfterBaselineMatches,
  canaryBaselineMatches,
  confirmationSecretMatches,
  EXPECTED_PROJECT_REF,
  isPinnedDatabaseUrl,
  parseBackfillRequest,
  resumeBaselineIsSafe,
  sha256Json,
  VERIFIED_OWNER_ID,
} from "./backfill-contract.ts";

const BUCKET = "garden-originals";
const CONFIRMATION_ENV = "GARDEN_PHOTO_RENDITION_BACKFILL_CONFIRMATION";
const PHASE_ENV = "GARDEN_PHOTO_RENDITION_BACKFILL_PHASE";
const WEB_ORIGIN = "https://garden.getstreex.com";
const MAX_BATCH_SIZE = 3;
const MAX_MANIFEST_PHOTOS = 500;
const INVENTORY_CONCURRENCY = 8;
const BACKFILL_MEDIA_SCOPE_SET = new Set<string>(BACKFILL_MEDIA_SCOPES);

type PhotoManifestEntry = {
  id: string;
  owner_id: string;
  storage_path: string;
  upload_status: string;
  checksum_sha256: string | null;
  media_scope: string;
};

type StorageObject = {
  name: string;
  metadata: Record<string, unknown> | null;
};

type InventoryEntry = {
  photo: PhotoManifestEntry;
  status: string;
  missingKinds?: string[];
  invalidKinds?: string[];
  invalidReasons?: Record<string, string>;
  verifiedRenditions?: Record<
    string,
    { width: number; height: number; bytes: number }
  >;
};

type InventoryCounts = {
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

type SqlTag = {
  (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Record<string, unknown>[]>;
  begin<T>(callback: (transaction: SqlTag) => Promise<T>): Promise<T>;
  end(options?: { timeout?: number }): Promise<void>;
};

type GardenSupabaseClient = Pick<ReturnType<typeof createClient>, "storage">;

type DatabaseSnapshot = {
  manifest: PhotoManifestEntry[];
  statuses: Record<string, number>;
  storageObjects: StorageObject[];
  canonicalFingerprint: string;
};

type FreshInventory = {
  entries: InventoryEntry[];
  counts: InventoryCounts;
  canonicalFingerprint: string;
};

class BackfillFailure extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const corsHeaders = (origin: string | null) => ({
  "Access-Control-Allow-Headers":
    "apikey, content-type, x-client-info, x-garden-photo-backfill-confirmation",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  ...(origin === WEB_ORIGIN
    ? { "Access-Control-Allow-Origin": WEB_ORIGIN }
    : {}),
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  Vary: "Origin",
});

function json(body: unknown, status = 200, origin: string | null = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(origin),
  });
}

function projectIsExpected(url: string) {
  try {
    return new URL(url).hostname === `${EXPECTED_PROJECT_REF}.supabase.co`;
  } catch {
    return false;
  }
}

function parentPath(path: string) {
  return path.slice(0, path.lastIndexOf("/"));
}

function basename(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  operation: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await operation(items[index]!);
      }
    }),
  );
  return results;
}

async function sha256Hex(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer,
  );
  return Array.from(
    new Uint8Array(digest),
    (value) => value.toString(16).padStart(2, "0"),
  ).join("");
}

async function readDatabaseSnapshot(db: SqlTag): Promise<DatabaseSnapshot> {
  try {
    return await db.begin(async (transaction) => {
      await transaction`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;

      // This is the sole canonical manifest path: fixed owner, uploaded only,
      // and the same four media scopes used by garden_get_home_media.
      const manifestRows = await transaction`
        select id::text as id, owner_id::text as owner_id, storage_path,
               upload_status, checksum_sha256, media_scope
        from garden.photos
        where owner_id = ${VERIFIED_OWNER_ID}::uuid
          and upload_status = 'uploaded'
          and media_scope in (
            ${BACKFILL_MEDIA_SCOPES[0]}, ${BACKFILL_MEDIA_SCOPES[1]},
            ${BACKFILL_MEDIA_SCOPES[2]}, ${BACKFILL_MEDIA_SCOPES[3]}
          )
        order by id
      `;

      const statusRows = await transaction`
        select upload_status, count(*)::int as count
        from garden.photos
        where owner_id = ${VERIFIED_OWNER_ID}::uuid
          and media_scope in (
            ${BACKFILL_MEDIA_SCOPES[0]}, ${BACKFILL_MEDIA_SCOPES[1]},
            ${BACKFILL_MEDIA_SCOPES[2]}, ${BACKFILL_MEDIA_SCOPES[3]}
          )
        group by upload_status
      `;

      // Read only Storage objects linked to this exact uploaded manifest and
      // its two sibling rendition paths. Bytes are decoded before trust.
      const objectRows = await transaction`
        select o.name, o.metadata
        from garden.photos p
        join storage.objects o
          on o.bucket_id = ${BUCKET}
         and o.name in (
           p.storage_path,
           regexp_replace(p.storage_path, '/[^/]+$', '') || '/preview.jpg',
           regexp_replace(p.storage_path, '/[^/]+$', '') || '/display.jpg'
         )
        where p.owner_id = ${VERIFIED_OWNER_ID}::uuid
          and p.upload_status = 'uploaded'
          and p.media_scope in (
            ${BACKFILL_MEDIA_SCOPES[0]}, ${BACKFILL_MEDIA_SCOPES[1]},
            ${BACKFILL_MEDIA_SCOPES[2]}, ${BACKFILL_MEDIA_SCOPES[3]}
          )
      `;

      // Hash every canonical photo and event row for a before/after canary
      // check. Neither table is ever written by this function.
      const photoSnapshot = await transaction`
        select coalesce(jsonb_agg(to_jsonb(p) order by p.id), '[]'::jsonb) as rows
        from garden.photos p
        where p.owner_id = ${VERIFIED_OWNER_ID}::uuid
      `;
      const eventSnapshot = await transaction`
        select coalesce(jsonb_agg(to_jsonb(e) order by e.id), '[]'::jsonb) as rows
        from garden.events e
        where e.owner_id = ${VERIFIED_OWNER_ID}::uuid
      `;

      const statuses: Record<string, number> = {};
      for (const row of statusRows) {
        statuses[String(row.upload_status)] = Number(row.count);
      }
      const photos = photoSnapshot[0]?.rows ?? [];
      const events = eventSnapshot[0]?.rows ?? [];

      return {
        manifest: manifestRows as unknown as PhotoManifestEntry[],
        statuses,
        storageObjects: objectRows as unknown as StorageObject[],
        canonicalFingerprint: await sha256Json({ photos, events }),
      };
    });
  } catch {
    throw new BackfillFailure("read_only_database_inventory_unavailable");
  }
}

function folderObjects(
  photo: PhotoManifestEntry,
  storageObjectsByName: Map<string, StorageObject>,
) {
  const prefix = `${parentPath(photo.storage_path)}/`;
  const expectedNames = [
    basename(photo.storage_path),
    "preview.jpg",
    "display.jpg",
  ];
  return expectedNames.flatMap((name) => {
    const item = storageObjectsByName.get(prefix + name);
    return item ? [{ name, metadata: item.metadata }] : [];
  });
}

async function downloadStorageObject(
  adminClient: GardenSupabaseClient,
  path: string,
) {
  const { data, error } = await adminClient.storage.from(BUCKET).download(path);
  if (error || !data) return null;
  return new Uint8Array(await data.arrayBuffer());
}

async function inspectPhotoBytes(
  adminClient: GardenSupabaseClient,
  photo: PhotoManifestEntry,
  objects: Array<{ name: string; metadata: Record<string, unknown> | null }>,
): Promise<InventoryEntry> {
  const structural = inspectPhotoFolder(photo, objects);
  if (structural.status === "invalid_existing_rendition") {
    const byName = new Map(objects.map((object) => [object.name, object]));
    const invalidReasons: Record<string, string> = {};
    for (const kind of structural.invalidKinds ?? []) {
      const path = photoRenditionPath(
        photo.storage_path,
        kind as "preview" | "display",
      );
      const metadata = byName.get(basename(path))?.metadata;
      const mime = String(metadata?.mimetype ?? metadata?.contentType ?? "")
        .toLowerCase();
      const size = Number(metadata?.size ?? metadata?.contentLength);
      invalidReasons[kind] = mime !== "image/jpeg"
        ? "sidecar_mime_not_jpeg"
        : !Number.isFinite(size) || size < 1
        ? "sidecar_size_invalid"
        : "sidecar_metadata_invalid";
    }
    return { photo, ...structural, invalidReasons };
  }
  if (structural.status !== "complete" && structural.status !== "needs_work") {
    return { photo, ...structural };
  }

  const names = new Set(objects.map((object) => object.name));
  const verifiedRenditions: NonNullable<InventoryEntry["verifiedRenditions"]> =
    {};
  for (const spec of PHOTO_RENDITION_SPECS) {
    const path = photoRenditionPath(photo.storage_path, spec.kind);
    if (!names.has(basename(path))) continue;
    const bytes = await downloadStorageObject(adminClient, path);
    if (!bytes) {
      return {
        photo,
        status: "invalid_existing_rendition",
        invalidKinds: [spec.kind],
        invalidReasons: { [spec.kind]: "sidecar_download_failed" },
      };
    }
    try {
      const dimensions = validatePhotoRendition(
        bytes,
        spec.kind as "preview" | "display",
      );
      verifiedRenditions[spec.kind] = {
        ...dimensions,
        bytes: bytes.byteLength,
      };
    } catch (error) {
      const validationCode = (error: unknown) => {
        const message = error instanceof Error ? error.message : "";
        if (message.includes("maximum edge")) {
          return "sidecar_exceeds_maximum_edge";
        }
        if (message.includes("dimensions")) {
          return "sidecar_invalid_jpeg_dimensions";
        }
        return "sidecar_jpeg_decode_failed";
      };
      return {
        photo,
        status: "invalid_existing_rendition",
        invalidKinds: [spec.kind],
        invalidReasons: { [spec.kind]: validationCode(error) },
      };
    }
  }
  return { photo, ...structural, verifiedRenditions };
}

async function loadFreshInventory(
  db: SqlTag,
  adminClient: GardenSupabaseClient,
): Promise<FreshInventory> {
  const snapshot = await readDatabaseSnapshot(db);
  let selected: ReturnType<typeof selectBackfillPhotos>;
  try {
    selected = selectBackfillPhotos(snapshot.manifest, VERIFIED_OWNER_ID);
  } catch (error) {
    throw new BackfillFailure(
      error instanceof Error && error.message.includes("duplicate photo")
        ? "owner_manifest_duplicate_record"
        : "owner_manifest_scope_validation_failed",
    );
  }
  if (selected.photos.length > MAX_MANIFEST_PHOTOS) {
    throw new BackfillFailure("owner_photo_manifest_exceeds_safe_scan_limit");
  }
  if (
    selected.photos.some((photo) =>
      photo.owner_id !== VERIFIED_OWNER_ID ||
      photo.upload_status !== "uploaded" ||
      !BACKFILL_MEDIA_SCOPE_SET.has(photo.media_scope)
    )
  ) {
    throw new BackfillFailure("owner_manifest_scope_validation_failed");
  }
  if (selected.photos.length !== (snapshot.statuses.uploaded ?? 0)) {
    throw new BackfillFailure("uploaded_manifest_count_mismatch");
  }

  const storageObjectsByName = new Map(
    snapshot.storageObjects
      .filter((object) => typeof object.name === "string")
      .map((object) => [object.name, object]),
  );
  const entries = await mapWithConcurrency(
    selected.photos,
    INVENTORY_CONCURRENCY,
    async (photo) =>
      await inspectPhotoBytes(
        adminClient,
        photo,
        folderObjects(photo, storageObjectsByName),
      ),
  );

  const counts: InventoryCounts = {
    uploaded: selected.photos.length,
    pending: snapshot.statuses.pending ?? 0,
    withOriginal:
      entries.filter((entry) => entry.status !== "missing_original").length,
    complete: entries.filter((entry) => entry.status === "complete").length,
    eligible: entries.filter((entry) => entry.status === "needs_work").length,
    missingBoth:
      entries.filter((entry) =>
        entry.status === "needs_work" && entry.missingKinds?.length === 2
      ).length,
    partial:
      entries.filter((entry) =>
        entry.status === "needs_work" && entry.missingKinds?.length === 1
      ).length,
    missingOriginal:
      entries.filter((entry) => entry.status === "missing_original").length,
    malformed:
      entries.filter((entry) => entry.status === "invalid_existing_rendition")
        .length,
    otherStatus: Object.entries(snapshot.statuses)
      .filter(([status]) => status !== "uploaded" && status !== "pending")
      .reduce((total, [, count]) => total + count, 0),
  };
  return {
    entries: entries.sort((left, right) =>
      left.photo.id.localeCompare(right.photo.id)
    ),
    counts,
    canonicalFingerprint: snapshot.canonicalFingerprint,
  };
}

function inventoryResponse(counts: InventoryCounts) {
  return {
    uploaded_originals: counts.uploaded,
    pending_excluded: counts.pending,
    with_original: counts.withOriginal,
    with_both_valid_renditions: counts.complete,
    eligible_missing_renditions: counts.eligible,
    missing_both_sidecars: counts.missingBoth,
    partial_sidecar_pairs: counts.partial,
    missing_original: counts.missingOriginal,
    malformed_existing_renditions: counts.malformed,
    unexpected_upload_statuses: counts.otherStatus,
  };
}

function invalidInventoryDetail(entries: InventoryEntry[]) {
  return entries.flatMap((entry) => {
    if (
      entry.status !== "missing_original" &&
      entry.status !== "invalid_existing_rendition"
    ) return [];
    return [{
      photo_id: entry.photo.id,
      reason: entry.status,
      invalid_kinds: entry.invalidKinds ?? [],
      invalid_reasons: entry.invalidReasons ?? {},
    }];
  });
}

async function uploadIfMissing(
  adminClient: GardenSupabaseClient,
  photo: PhotoManifestEntry,
  kind: "preview" | "display",
  bytes: Uint8Array,
) {
  const path = photoRenditionPath(photo.storage_path, kind);
  const { error } = await adminClient.storage.from(BUCKET).upload(path, bytes, {
    contentType: "image/jpeg",
    cacheControl: "max-age=31536000, immutable",
    upsert: false,
  });
  if (!error) return;

  // A concurrent creator is accepted only after downloading and decoding the
  // object. Existing bytes are never overwritten, even when malformed.
  const current = await downloadStorageObject(adminClient, path);
  if (!current) throw new BackfillFailure(kind + "_upload_failed");
  try {
    validatePhotoRendition(current, kind);
  } catch {
    throw new BackfillFailure(
      kind + "_existing_rendition_invalid_not_overwritten",
    );
  }
}

async function processPhoto(
  adminClient: GardenSupabaseClient,
  photo: PhotoManifestEntry,
  inventory: InventoryEntry,
  onWrite: () => void,
) {
  if (inventory.status === "missing_original") {
    throw new BackfillFailure("original_missing");
  }
  if (inventory.status === "invalid_existing_rendition") {
    throw new BackfillFailure("existing_rendition_invalid_not_overwritten");
  }
  if (inventory.status !== "needs_work" || !inventory.missingKinds?.length) {
    throw new BackfillFailure("photo_not_eligible");
  }

  const original = await downloadStorageObject(adminClient, photo.storage_path);
  if (!original) throw new BackfillFailure("original_download_failed");
  if (!original.byteLength) throw new BackfillFailure("original_empty");
  const originalShaBefore = await sha256Hex(original);
  if (photo.checksum_sha256) {
    if (!/^[0-9a-f]{64}$/i.test(photo.checksum_sha256)) {
      throw new BackfillFailure("canonical_checksum_invalid");
    }
    if (
      originalShaBefore.toLowerCase() !== photo.checksum_sha256.toLowerCase()
    ) {
      throw new BackfillFailure("original_checksum_mismatch");
    }
  }

  await initializePhotoRenditionEncoder();
  const outputs = inventory.missingKinds.map((kind) => {
    try {
      return {
        kind: kind as "preview" | "display",
        ...encodePhotoRendition(original, kind as "preview" | "display"),
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes("pixel limit")) {
        throw new BackfillFailure("image_exceeds_safe_pixel_limit");
      }
      if (error instanceof Error && error.message.includes("specification")) {
        throw new BackfillFailure("rendition_spec_missing");
      }
      if (error instanceof Error && error.message.includes("validation")) {
        throw new BackfillFailure("rendition_validation_failed");
      }
      throw new BackfillFailure("image_decode_or_encode_failed");
    }
  });

  // Encode every missing sidecar before writing; upsert:false protects any
  // object that appeared after inventory. No canonical row or original path
  // is ever sent to a write API.
  for (const output of outputs) {
    onWrite();
    await uploadIfMissing(adminClient, photo, output.kind, output.bytes);
  }

  const verified: Array<
    { kind: string; width: number; height: number; bytes: number }
  > = [];
  for (const spec of PHOTO_RENDITION_SPECS) {
    const path = photoRenditionPath(photo.storage_path, spec.kind);
    const bytes = await downloadStorageObject(adminClient, path);
    if (!bytes) {
      throw new BackfillFailure("rendition_post_upload_download_failed");
    }
    let dimensions: { width: number; height: number };
    try {
      dimensions = validatePhotoRendition(
        bytes,
        spec.kind as "preview" | "display",
      );
    } catch {
      throw new BackfillFailure("rendition_post_upload_validation_failed");
    }
    verified.push({ kind: spec.kind, ...dimensions, bytes: bytes.byteLength });
  }

  const originalAfter = await downloadStorageObject(
    adminClient,
    photo.storage_path,
  );
  if (
    !originalAfter ||
    await sha256Hex(originalAfter) !== originalShaBefore
  ) {
    throw new BackfillFailure("original_sha256_changed");
  }

  return { renditions: verified, originalUnchanged: true };
}

function getConfiguredPhase(): "canary" | "resume" | null {
  const configured = Deno.env.get(PHASE_ENV) ?? "canary";
  return configured === "canary" || configured === "resume" ? configured : null;
}

Deno.serve(async (request) => {
  const origin = request.headers.get("Origin");
  if (origin && origin !== WEB_ORIGIN) {
    return json({ error: "origin_not_allowed" }, 403, origin);
  }
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, origin);
  }

  // The high-entropy confirmation secret is the authorization gate. Validate
  // it before reading project credentials, opening Postgres, querying either
  // manifest, or creating the service-role Storage client.
  const configuredConfirmation = Deno.env.get(CONFIRMATION_ENV) ?? "";
  const suppliedConfirmation =
    request.headers.get("x-garden-photo-backfill-confirmation") ?? "";
  if (
    !configuredConfirmation ||
    !(await confirmationSecretMatches(
      configuredConfirmation,
      suppliedConfirmation,
    ))
  ) {
    return json({ error: "administrative_confirmation_required" }, 403, origin);
  }

  const phase = getConfiguredPhase();
  if (!phase) return json({ error: "server_phase_invalid" }, 503, origin);

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return json({ error: "invalid_request_body" }, 400, origin);
  }
  const input = parseBackfillRequest(rawBody, phase);
  if (!input) {
    return json({ error: "request_does_not_match_server_phase" }, 400, origin);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const databaseUrl = Deno.env.get("SUPABASE_DB_URL") ?? "";
  if (
    !projectIsExpected(supabaseUrl) || !isPinnedDatabaseUrl(databaseUrl) ||
    !serviceRoleKey
  ) {
    return json(
      { error: "expected_project_or_server_configuration_unavailable" },
      503,
      origin,
    );
  }

  // Privileged clients are intentionally created only after the secret gate.
  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  }) as GardenSupabaseClient;
  const db = postgres(databaseUrl, {
    prepare: false,
    max: 1,
    connect_timeout: 10,
    idle_timeout: 2,
    ssl: "require",
  }) as unknown as SqlTag;
  let writesStarted = false;

  try {
    try {
      await initializePhotoRenditionEncoder();
    } catch {
      return json(
        { error: "image_decoder_initialization_failed" },
        503,
        origin,
      );
    }

    let before: FreshInventory;
    try {
      // Fresh read-only manifest, Storage inventory, and canonical snapshot
      // precede every write in both phases.
      before = await loadFreshInventory(db, adminClient);
    } catch (error) {
      return json(
        {
          error: error instanceof BackfillFailure
            ? error.code
            : "backfill_inventory_failed",
          writes_started: false,
        },
        503,
        origin,
      );
    }

    const baselineSafe = phase === "canary"
      ? canaryBaselineMatches(before.counts)
      : resumeBaselineIsSafe(before.counts);
    const attention = invalidInventoryDetail(before.entries);
    if (!baselineSafe || attention.length > 0) {
      return json(
        {
          error: phase === "canary"
            ? "canary_baseline_unexpected"
            : "resume_inventory_unexpected",
          inventory: inventoryResponse(before.counts),
          attention,
          writes_started: false,
        },
        409,
        origin,
      );
    }

    const candidates = before.entries.filter((entry) =>
      entry.status === "needs_work"
    );
    if (phase === "canary" && candidates.length === 0) {
      return json(
        {
          error: "canary_has_no_eligible_photo",
          inventory: inventoryResponse(before.counts),
          writes_started: false,
        },
        409,
        origin,
      );
    }

    if (phase === "resume" && input.cursor) {
      const cursorEntry = before.entries.find((entry) =>
        entry.photo.id.toLowerCase() === input.cursor
      );
      if (!cursorEntry || cursorEntry.status !== "complete") {
        return json(
          {
            error: "resume_cursor_not_a_completed_owner_photo",
            inventory: inventoryResponse(before.counts),
            writes_started: false,
          },
          409,
          origin,
        );
      }
      if (
        candidates.some((entry) =>
          entry.photo.id.localeCompare(input.cursor!) <= 0
        )
      ) {
        return json(
          {
            error: "unresolved_photos_exist_before_resume_cursor",
            inventory: inventoryResponse(before.counts),
            writes_started: false,
          },
          409,
          origin,
        );
      }
    }

    const eligibleAfterCursor = candidates.filter((entry) =>
      !input.cursor || entry.photo.id.localeCompare(input.cursor) > 0
    );
    const batch = phase === "canary"
      ? eligibleAfterCursor.slice(0, 1)
      : eligibleAfterCursor.slice(0, Math.min(input.limit, MAX_BATCH_SIZE));

    const completed: Array<{
      photo_id: string;
      renditions: Array<
        { kind: string; width: number; height: number; bytes: number }
      >;
      original_unchanged: boolean;
    }> = [];
    const failures: Array<{ photo_id: string; reason: string }> = [];
    let nextCursor = input.cursor;

    for (const entry of batch) {
      try {
        const result = await processPhoto(
          adminClient,
          entry.photo,
          entry,
          () => {
            writesStarted = true;
          },
        );

        // Compare immediately after each photo, before starting another write.
        const canonicalFingerprint = await readCanonicalFingerprint(db);
        if (canonicalFingerprint !== before.canonicalFingerprint) {
          throw new BackfillFailure("canonical_photo_or_event_data_changed");
        }
        completed.push({
          photo_id: entry.photo.id,
          renditions: result.renditions,
          original_unchanged: result.originalUnchanged,
        });
        nextCursor = entry.photo.id;
      } catch (error) {
        failures.push({
          photo_id: entry.photo.id,
          reason: error instanceof BackfillFailure
            ? error.code
            : "photo_processing_failed",
        });
        break;
      }
    }

    let after: FreshInventory;
    try {
      after = await loadFreshInventory(db, adminClient);
    } catch (error) {
      return json(
        {
          error: error instanceof BackfillFailure
            ? error.code
            : "post_batch_inventory_failed",
          writes_started: writesStarted,
          processed: completed.length,
          failures,
        },
        503,
        origin,
      );
    }

    if (after.canonicalFingerprint !== before.canonicalFingerprint) {
      return json(
        {
          error: "canonical_photo_or_event_data_changed",
          writes_started: writesStarted,
          processed: completed.length,
          inventory_before: inventoryResponse(before.counts),
          inventory_after: inventoryResponse(after.counts),
        },
        409,
        origin,
      );
    }

    const afterAttention = invalidInventoryDetail(after.entries);
    const afterBaselineSafe = phase === "canary"
      ? canaryAfterBaselineMatches(after.counts)
      : resumeBaselineIsSafe(after.counts);
    if (
      failures.length > 0 || !afterBaselineSafe || afterAttention.length > 0
    ) {
      return json(
        {
          error: failures.length > 0
            ? "photo_processing_failed"
            : "post_batch_inventory_unexpected",
          writes_started: writesStarted,
          processed: completed.length,
          failed: failures.length,
          failures,
          inventory_after: inventoryResponse(after.counts),
          attention: afterAttention,
        },
        failures.length > 0 ? 503 : 409,
        origin,
      );
    }

    const remainingAfterCursor = after.entries.some((entry) =>
      entry.status === "needs_work" &&
      (!nextCursor || entry.photo.id.localeCompare(nextCursor) > 0)
    );
    return json(
      {
        phase,
        project_ref: EXPECTED_PROJECT_REF,
        inventory_before: inventoryResponse(before.counts),
        inventory_after: inventoryResponse(after.counts),
        processed: completed.length,
        skipped_as_already_valid: before.counts.complete,
        newly_completed: completed.length,
        failed: failures.length,
        failures,
        remaining: after.counts.eligible,
        next_cursor: nextCursor,
        has_more_after_cursor: remainingAfterCursor,
        canary_verified: phase === "canary" && failures.length === 0 &&
          completed.length === 1 && after.counts.complete === 114 &&
          after.counts.eligible === 110,
        originals_unchanged: completed.every((photo) =>
          photo.original_unchanged
        ),
        canary_original_unchanged: phase === "canary" &&
          completed.length === 1 && completed[0]!.original_unchanged,
        canonical_photos_events_unchanged: true,
        completed_photos: completed,
        writes_started: writesStarted,
      },
      200,
      origin,
    );
  } catch (error) {
    return json(
      {
        error: error instanceof BackfillFailure
          ? error.code
          : "backfill_execution_failed",
        writes_started: writesStarted,
      },
      503,
      origin,
    );
  } finally {
    await db.end({ timeout: 5 }).catch(() => undefined);
  }
});

async function readCanonicalFingerprint(db: SqlTag) {
  try {
    return await db.begin(async (transaction) => {
      await transaction`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
      const photos = await transaction`
        select coalesce(jsonb_agg(to_jsonb(p) order by p.id), '[]'::jsonb) as rows
        from garden.photos p
        where p.owner_id = ${VERIFIED_OWNER_ID}::uuid
      `;
      const events = await transaction`
        select coalesce(jsonb_agg(to_jsonb(e) order by e.id), '[]'::jsonb) as rows
        from garden.events e
        where e.owner_id = ${VERIFIED_OWNER_ID}::uuid
      `;
      return await sha256Json({
        photos: photos[0]?.rows ?? [],
        events: events[0]?.rows ?? [],
      });
    });
  } catch {
    throw new BackfillFailure("canonical_photo_event_verification_unavailable");
  }
}
