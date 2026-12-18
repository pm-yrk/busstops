import type { ObjectStore, StoredObject } from "./artifacts.js";

/**
 * Cloudflare R2 object store over the REST API.
 *
 * The REST API is used rather than the S3-compatible endpoint so that a scoped API token is
 * enough — no long-lived access key pair has to exist anywhere. Inside a Worker the native R2
 * binding is used instead; this implementation is for scheduled jobs running in CI.
 */

export interface R2StoreConfig {
  accountId: string;
  bucket: string;
  apiToken: string;
  fetchImpl?: typeof fetch;
  /** Requests are bounded so a hung call cannot consume the job's runtime budget. */
  timeoutMs?: number;
  enforceAccountWriteBudget?: boolean;
  /** How many times to wait out a 429 or a 5xx before giving up on a request. */
  maxRateLimitRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** What one listing page asks for, and how many pages a single listing may take. */
const LIST_PAGE_SIZE = 1000;
const MAX_LIST_PAGES = 100;

/** Leave headroom for concurrent publishes and the delay in Cloudflare's storage metrics. */
export const R2_OPTIONAL_PUBLISH_LIMIT_BYTES = 9_500_000_000;
export const R2_TIMETABLE_PUBLISH_LIMIT_BYTES = 9_000_000_000;
export const R2_TIMETABLE_CLASS_A_SOFT_LIMIT = 700_000;
const CLASS_A_ACTIONS = new Set([
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
]);
const NEW_OBJECT_METADATA_RESERVE_BYTES = 512;

class R2PutBudgetExceeded extends Error {}

export class R2ObjectStore implements ObjectStore {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  private writeBudget:
    | { remainingBytes: number; remainingPuts?: number; accountedSizes: Map<string, number> }
    | undefined;

  private defaultBudgetCheck?: Promise<void>;

  constructor(private readonly config: R2StoreConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.maxRateLimitRetries = config.maxRateLimitRetries ?? 6;
    this.sleep = config.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  private objectUrl(key: string): string {
    const encoded = key.split("/").map(encodeURIComponent).join("/");
    return (
      `https://api.cloudflare.com/client/v4/accounts/${this.config.accountId}` +
      `/r2/buckets/${encodeURIComponent(this.config.bucket)}/objects/${encoded}`
    );
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    /*
     * Cloudflare rate-limits its REST API per account, and a national publish writes thousands of
     * objects. Being told to slow down is an expected part of that conversation, not a failure:
     * without this a run gives up on hundreds of shards and publishes nothing.
     *
     * Retry-After is honoured when given, because guessing an interval the other side has already
     * told you is both rude and slower.
     */
    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response: Response;
      try {
        if (init.method === "PUT" && this.writeBudget?.remainingPuts !== undefined) {
          if (this.writeBudget.remainingPuts <= 0) {
            throw new R2PutBudgetExceeded("R2 operation budget exhausted before upload");
          }
          this.writeBudget.remainingPuts -= 1;
        }
        response = await this.fetchImpl(url, {
          ...init,
          signal: controller.signal,
          headers: {
            ...(init.headers ?? {}),
            Authorization: `Bearer ${this.config.apiToken}`,
          },
        });
      } catch (error) {
        if (error instanceof R2PutBudgetExceeded) throw error;
        /*
         * A request that times out or drops throws rather than answering, so it went past the
         * status handling below entirely and was final on the first attempt — while a 503 was
         * patiently retried. A publish of 3,618 objects lost ten of them that way, each to
         * "This operation was aborted" on a small object, half an hour into a run.
         *
         * A timeout is the most transient failure there is, so it is retried on the same terms
         * as a 429. The last attempt rethrows, because a request that never answered has no
         * status to report and the caller needs the reason.
         */
        clearTimeout(timer);
        if (attempt > this.maxRateLimitRetries) throw error;
        await this.sleep(Math.min(30_000, 500 * 2 ** attempt));
        continue;
      } finally {
        clearTimeout(timer);
      }

      /*
       * 429 is the API asking for less; 500 to 504 are it being briefly unable to answer, and 520
       * to 527 are Cloudflare's own edge saying the same about itself. All of them are transient
       * and all of them are expected when a national build writes thousands of objects — a run
       * that treats any as final throws away three quarters of an hour of work over a moment of
       * load. A national publish lost 376 shards, and then its own rollback, to a run of 503s.
       * Every other status, including 413 and 404, is answered honestly and at once, because
       * retrying those would only be slower.
       *
       * 500 was missing from this set and should not have been. The walking-transfer publisher
       * reads every stop tile in the country in one pass and died on
       * `R2 get failed for data/network/stops-tile/217_-10/...: 500` — one tile of about four
       * hundred, after hundreds of identical reads had succeeded. Skipping the tile instead would
       * have published transfers with a city's stops missing from them, which is worse than
       * failing, so the read has to be retried rather than tolerated.
       */
      const transient =
        response.status === 429 ||
        (response.status >= 500 && response.status <= 504) ||
        (response.status >= 520 && response.status <= 527);
      if (!transient || attempt > this.maxRateLimitRetries) return response;

      const retryAfter = Number(response.headers.get("retry-after"));
      const waitMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(30_000, 500 * 2 ** attempt);
      await this.sleep(waitMs);
    }
  }

  async get(key: string): Promise<string | null> {
    const response = await this.request(this.objectUrl(key), { method: "GET" });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`R2 get failed for ${key}: ${response.status}`);
    }
    return response.text();
  }

  /**
   * The body as a stream. Same request, without `text()` collecting it into one string.
   *
   * Here for the jobs that scan a published object looking for a few rows, and so that the
   * streaming readers can be exercised against the real store rather than only against a fixture.
   */
  async getStream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    const response = await this.request(this.objectUrl(key), { method: "GET" });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`R2 get failed for ${key}: ${response.status}`);
    }
    if (response.body === null) {
      throw new Error(`R2 get for ${key} returned no body`);
    }
    return response.body;
  }

  /**
   * The body as bytes, for an artifact that is not text.
   *
   * The pattern-trips shards are published columnar and binary because parsing eight megabytes of
   * JSON was the largest item in a journey request's CPU. `get` would decode those bytes as UTF-8
   * and hand back a string that is neither the object nor an error, so the byte path is separate.
   */
  async getBytes(key: string): Promise<Uint8Array | null> {
    const response = await this.request(this.objectUrl(key), { method: "GET" });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`R2 get failed for ${key}: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  private async ensureWriteBudget(): Promise<void> {
    if (!this.config.enforceAccountWriteBudget || this.writeBudget) return;
    this.defaultBudgetCheck ??= (async () => {
      const [storageBytes, classARequests] = await Promise.all([
        this.accountStorageBytes(),
        this.recentClassARequests(),
      ]);
      const remainingBytes = R2_TIMETABLE_PUBLISH_LIMIT_BYTES - storageBytes;
      const remainingPuts = R2_TIMETABLE_CLASS_A_SOFT_LIMIT - classARequests;
      if (remainingBytes <= 0 || remainingPuts <= 0) {
        throw new Error("R2 account is above the publisher's storage or Class A safety threshold");
      }
      this.limitWriteGrowth(remainingBytes, [], remainingPuts);
    })();
    await this.defaultBudgetCheck;
  }

  limitWriteGrowth(
    remainingBytes: number,
    existing: readonly StoredObject[],
    remainingPuts?: number,
  ): void {
    if (!Number.isSafeInteger(remainingBytes) || remainingBytes < 0 || this.writeBudget) {
      throw new Error("Cannot initialise the R2 write budget");
    }
    this.writeBudget = {
      remainingBytes,
      ...(remainingPuts === undefined ? {} : { remainingPuts }),
      accountedSizes: new Map(existing.map(({ key, sizeBytes }) => [key, sizeBytes])),
    };
  }

  private reserveWrite(key: string, sizeBytes: number): void {
    const budget = this.writeBudget;
    if (!budget) return;
    const existing = budget.accountedSizes.get(key);
    const growth =
      existing === undefined
        ? sizeBytes + NEW_OBJECT_METADATA_RESERVE_BYTES
        : Math.max(0, sizeBytes - existing);
    if (growth > budget.remainingBytes) {
      throw new Error(`R2 write budget exhausted before uploading ${key}`);
    }
    // Reserve synchronously before the request. Failed uploads may have reached R2.
    budget.remainingBytes -= growth;
    budget.accountedSizes.set(key, sizeBytes);
  }

  async putBytes(key: string, value: Uint8Array): Promise<void> {
    await this.ensureWriteBudget();
    this.reserveWrite(key, value.byteLength);
    const response = await this.request(this.objectUrl(key), {
      method: "PUT",
      /* A copy of the view's own bytes: a `Uint8Array` over a larger buffer would otherwise be
       * sent in full, and the shard encoder hands back views. */
      body: value.slice().buffer as ArrayBuffer,
      headers: { "Content-Type": "application/octet-stream" },
    });
    if (!response.ok) {
      throw new Error(`R2 put failed for ${key}: ${response.status}`);
    }
  }

  async put(key: string, value: string): Promise<void> {
    await this.ensureWriteBudget();
    if (this.writeBudget) this.reserveWrite(key, Buffer.byteLength(value));
    const response = await this.request(this.objectUrl(key), {
      method: "PUT",
      body: value,
      headers: { "Content-Type": "application/json" },
    });
    if (!response.ok) {
      throw new Error(`R2 put failed for ${key}: ${response.status}`);
    }
  }

  async delete(key: string): Promise<void> {
    const response = await this.request(this.objectUrl(key), { method: "DELETE" });
    if (!response.ok && response.status !== 404) {
      throw new Error(`R2 delete failed for ${key}: ${response.status}`);
    }
  }

  /** Account-wide current storage, including metadata and multipart uploads. */
  async accountStorageBytes(): Promise<number> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${this.config.accountId}/r2/metrics`;
    const response = await this.request(url, { method: "GET" });
    if (!response.ok) throw new Error(`R2 account metrics failed: ${response.status}`);
    type Size = { payloadSize: number; metadataSize: number };
    type StorageClass = { published?: Size; uploaded?: Size };
    const body = (await response.json()) as {
      success?: boolean;
      result?: { standard?: StorageClass; infrequentAccess?: StorageClass };
    };
    if (!body.success || !body.result?.standard) {
      throw new Error("R2 account metrics did not report Standard storage");
    }
    const sizes = [body.result.standard, body.result.infrequentAccess]
      .flatMap((storageClass) => [storageClass?.published, storageClass?.uploaded])
      .filter((size): size is Size => size !== undefined)
      .flatMap((size) => [size.payloadSize, size.metadataSize]);
    if (sizes.length === 0 || sizes.some((size) => !Number.isSafeInteger(size) || size < 0)) {
      throw new Error("R2 account metrics reported invalid storage sizes");
    }
    return sizes.reduce((total, size) => total + size, 0);
  }

  /** Use a trailing 31 days so a change of billing date cannot reset our allowance early. */
  async recentClassARequests(now: Date = new Date()): Promise<number> {
    const start = new Date(now.getTime() - 31 * 86_400_000);
    const query = `
      query R2Usage($account: string!, $start: Time!, $end: Time!) {
        viewer { accounts(filter: { accountTag: $account }) {
          r2OperationsAdaptiveGroups(limit: 100, filter: {datetime_geq: $start, datetime_leq: $end}) {
            sum { requests }
            dimensions { actionType }
          }
        } }
      }`;
    const response = await this.request("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        variables: {
          account: this.config.accountId,
          start: start.toISOString(),
          end: now.toISOString(),
        },
      }),
    });
    if (!response.ok) throw new Error(`R2 operation metrics failed: ${response.status}`);
    const body = (await response.json()) as {
      errors?: unknown[];
      data?: {
        viewer?: {
          accounts?: Array<{
            r2OperationsAdaptiveGroups?: Array<{
              dimensions?: { actionType?: string };
              sum?: { requests?: number };
            }>;
          }>;
        };
      };
    };
    const rows = body.data?.viewer?.accounts?.[0]?.r2OperationsAdaptiveGroups;
    if (body.errors?.length || !Array.isArray(rows) || rows.length >= 100) {
      throw new Error("R2 account operation metrics are unavailable or incomplete");
    }
    let requests = 0;
    for (const row of rows) {
      const count = row.sum?.requests;
      const action = row.dimensions?.actionType;
      if (
        typeof action !== "string" ||
        typeof count !== "number" ||
        !Number.isFinite(count) ||
        count < 0
      ) {
        throw new Error("R2 account operation metrics are invalid");
      }
      if (CLASS_A_ACTIONS.has(action)) requests += Math.ceil(count);
    }
    return requests;
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listDetailed(prefix)).map((object) => object.key);
  }

  /**
   * Every object under a prefix, following the cursor to the end.
   *
   * It used to ask for one page of a thousand and return it as though it were the answer. A
   * national publish writes several thousand objects, so the retention job — the one whose entire
   * purpose is to see the whole bucket and keep it inside the free tier — was pruning and
   * reporting a storage inventory from the first thousand keys and calling it the inventory. That
   * is the failure this codebase keeps finding in different clothes: a truncated answer that is
   * indistinguishable from a complete one.
   *
   * The page count is bounded so a cursor the API never stops issuing cannot spin forever, and
   * hitting that bound throws rather than returning a short list, because a caller that asked for
   * everything must not be handed some of it quietly.
   */
  async listDetailed(prefix: string): Promise<StoredObject[]> {
    const objects: StoredObject[] = [];
    let cursor: string | undefined;

    for (let page = 1; ; page += 1) {
      if (page > MAX_LIST_PAGES) {
        throw new Error(
          `R2 list for ${prefix} did not end after ${String(MAX_LIST_PAGES)} pages ` +
            `(${String(objects.length)} objects so far)`,
        );
      }

      const url = new URL(
        `https://api.cloudflare.com/client/v4/accounts/${this.config.accountId}` +
          `/r2/buckets/${encodeURIComponent(this.config.bucket)}/objects`,
      );
      url.searchParams.set("prefix", prefix);
      url.searchParams.set("per_page", String(LIST_PAGE_SIZE));
      if (cursor !== undefined) url.searchParams.set("cursor", cursor);

      const response = await this.request(url.toString(), { method: "GET" });
      if (!response.ok) {
        throw new Error(`R2 list failed for ${prefix}: ${response.status}`);
      }
      const body = (await response.json()) as {
        result?: Array<{ key?: string; size?: number; uploaded?: string }>;
        result_info?: { cursor?: string; is_truncated?: boolean };
      };

      for (const object of body.result ?? []) {
        if (typeof object.key !== "string") continue;
        objects.push({
          key: object.key,
          sizeBytes: typeof object.size === "number" ? object.size : 0,
          uploadedAt: object.uploaded ?? new Date(0).toISOString(),
        });
      }

      /*
       * Cloudflare signals more by returning a cursor. `is_truncated` is honoured where it is
       * given, but a non-empty cursor is treated as authoritative on its own: an empty cursor is
       * the end, and continuing on one would repeat the last page forever.
       */
      const next = body.result_info?.cursor;
      if (body.result_info?.is_truncated === false) break;
      if (next === undefined || next.length === 0) break;
      cursor = next;
    }

    return objects.sort((a, b) => a.key.localeCompare(b.key));
  }
}

/**
 * Builds an R2 store from the environment, or explains precisely what is missing.
 * Returning a typed failure rather than throwing lets a scheduled job report a configuration
 * gap as a clear outcome instead of a stack trace.
 */
export function r2StoreFromEnv(
  env: Record<string, string | undefined>,
): { ok: true; store: R2ObjectStore } | { ok: false; missing: string[] } {
  const required = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "R2_BUCKET_ARTIFACTS"];
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    store: new R2ObjectStore({
      enforceAccountWriteBudget: true,
      accountId: env.CLOUDFLARE_ACCOUNT_ID!,
      apiToken: env.CLOUDFLARE_API_TOKEN!,
      bucket: env.R2_BUCKET_ARTIFACTS!,
    }),
  };
}
