import fs from "node:fs/promises";
import path from "node:path";
import {
  buildCleanAssetFilename,
  detectImageExtension,
  discoverAssets,
} from "./assets.js";
import { CacheManager } from "./cache.js";
import {
  AssetTypesFilter,
  CacheCheckItemResult,
  CacheMetadata,
  CachedNodeEnvelope,
  CheckCacheInput,
  DesignVerificationStatus,
  DiscoveredAsset,
  FigmaFileImagesApiResponse,
  FigmaFileMetaApiResponse,
  FigmaNode,
  FigmaNodesApiResponse,
  FigmaRenderImagesApiResponse,
  ResolvedAssetResult,
  ResolvedNodeResult,
} from "./types.js";
import { extractViewportEntries } from "./url-parser.js";

export class FigmaApiError extends Error {
  public readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "FigmaApiError";
    this.statusCode = statusCode;
  }
}

export interface FigmaClientOptions {
  cacheManager?: CacheManager;
  token?: string;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

export class FigmaClient {
  private readonly cache: CacheManager;
  private readonly customToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;

  constructor(options: FigmaClientOptions = {}) {
    this.cache = options.cacheManager ?? new CacheManager();
    this.customToken = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 2000;
    this.maxDelayMs = options.maxDelayMs ?? 60000;
    this.sleepImpl =
      options.sleepImpl ??
      ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private getToken(): string {
    const token = this.customToken ?? process.env.FIGMA_TOKEN;
    if (!token || !token.trim()) {
      throw new FigmaApiError(
        "The FIGMA_TOKEN environment variable is not set. Please set FIGMA_TOKEN to fetch data from the Figma API."
      );
    }
    return token.trim();
  }

  public getCacheManager(): CacheManager {
    return this.cache;
  }

  public async listCached(fileKey?: string): Promise<CachedNodeEnvelope[]> {
    return this.cache.list(fileKey);
  }

  public async cleanCache(options?: {
    fileKey?: string;
    force?: boolean;
    now?: number;
  }) {
    return this.cache.cleanCache(options);
  }

  /**
   * Resolves a single Figma node by (fileKey, nodeId).
   * Delegates to resolveNodes().
   */
  public async resolveNode(
    fileKey: string,
    nodeId: string,
    refresh = false,
    metadata?: CacheMetadata
  ): Promise<ResolvedNodeResult> {
    const [result] = await this.resolveNodes(
      [{ fileKey, nodeId, metadata }],
      refresh
    );
    return result;
  }

  /**
   * Resolves one or more Figma nodes with cache-first lookup and per-fileKey API batching.
   * - Checks local disk cache first (direct + subtree) unless refresh === true.
   * - Batches all cache-miss (or refreshed) nodeIds belonging to the same fileKey into
   *   a SINGLE GET /v1/files/:fileKey/nodes?ids=id1,id2,... request.
   */
  public async resolveNodes(
    requests: Array<{
      fileKey: string;
      nodeId: string;
      metadata?: CacheMetadata;
    }>,
    refresh = false
  ): Promise<ResolvedNodeResult[]> {
    if (requests.length === 0) {
      return [];
    }

    const results: Array<ResolvedNodeResult | undefined> = new Array(
      requests.length
    );
    const missingByFile = new Map<
      string,
      Array<{ index: number; nodeId: string; metadata?: CacheMetadata }>
    >();

    // In-call cache for /meta so multiple cached nodes from the same file trigger at most 1 /meta check
    const metaCache = new Map<
      string,
      {
        name?: string;
        lastModified?: string;
        version?: string;
        lastTouchedBy?: string;
      } | null
    >();

    for (let i = 0; i < requests.length; i++) {
      const { fileKey, nodeId, metadata } = requests[i];

      if (!refresh) {
        const cached = await this.cache.get(fileKey, nodeId);
        if (cached) {
          if (cached.source === "cache-direct") {
            console.error(
              `[figma-cache-design-mcp] Cache HIT (direct): node "${nodeId}" found in disk cache (${fileKey})`
            );
          } else {
            console.error(
              `[figma-cache-design-mcp] Cache HIT (subtree): node "${nodeId}" extracted from cached parent "${cached.parentNodeId}" (${fileKey})`
            );
          }

          // Passive 24h freshness verification (at most 1 /meta per fileKey)
          if (this.cache.needsVerification(cached)) {
            try {
              let remoteMeta = metaCache.get(fileKey);
              if (remoteMeta === undefined) {
                remoteMeta = await this.fetchFileMeta(fileKey);
                metaCache.set(fileKey, remoteMeta);
              }
              if (remoteMeta) {
                const checkedAt = new Date().toISOString();
                const verification = this.evaluateFreshness(
                  cached,
                  remoteMeta,
                  checkedAt
                );
                cached.verification = verification;

                if (!verification.isOutdated) {
                  const targetEnvNodeId = cached.envelopeNodeId ?? nodeId;
                  await this.cache.updateVerificationTimestamp(
                    fileKey,
                    targetEnvNodeId,
                    checkedAt
                  );
                  cached.lastVerifiedAt = checkedAt;
                  console.error(
                    `[figma-cache-design-mcp] Cache freshness verified (up-to-date) for file "${fileKey}".`
                  );
                } else {
                  console.error(
                    `[figma-cache-design-mcp] WARNING: Cached design for node "${nodeId}" (${fileKey}) is OUTDATED (Figma lastModified: ${verification.remoteLastModified ?? "unknown"}, cached: ${verification.cachedLastModified ?? cached.fetchedAt}). Returning cached design with warning; awaiting user confirmation to refresh.`
                  );
                }
              }
            } catch (err) {
              metaCache.set(fileKey, null);
              const msg = err instanceof Error ? err.message : String(err);
              console.error(
                `[figma-cache-design-mcp] Skipping background freshness verification for "${fileKey}": ${msg}`
              );
            }
          }

          results[i] = cached;
          continue;
        }

        const existingCachedNodes = await this.cache.getCachedNodeIds(fileKey);
        if (existingCachedNodes.length > 0) {
          console.error(
            `[figma-cache-design-mcp] Cache MISS: node "${nodeId}" was NOT found inside locally cached nodes [${existingCachedNodes.join(
              ", "
            )}] for file "${fileKey}". Queuing for Figma API request...`
          );
        } else {
          console.error(
            `[figma-cache-design-mcp] Cache MISS: no local cache found for file "${fileKey}". Queuing node "${nodeId}" for Figma API request...`
          );
        }
      } else {
        console.error(
          `[figma-cache-design-mcp] Refresh forced (refresh=true): bypassing cache and queuing Figma API request for node "${nodeId}" (${fileKey})...`
        );
      }

      let bucket = missingByFile.get(fileKey);
      if (!bucket) {
        bucket = [];
        missingByFile.set(fileKey, bucket);
      }
      bucket.push({ index: i, nodeId, metadata });
    }

    // Batch fetch missing nodes: 1 Figma API call per unique fileKey
    for (const [fileKey, items] of missingByFile.entries()) {
      const uniqueNodeIds = Array.from(new Set(items.map((it) => it.nodeId)));
      const idsParam = uniqueNodeIds.join(",");

      if (uniqueNodeIds.length > 1) {
        console.error(
          `[figma-cache-design-mcp] Batching ${uniqueNodeIds.length} nodes [${uniqueNodeIds.join(
            ", "
          )}] for file "${fileKey}" into a SINGLE Figma API request...`
        );
      }

      const url = `https://api.figma.com/v1/files/${encodeURIComponent(
        fileKey
      )}/nodes?ids=${encodeURIComponent(idsParam)}`;

      const contextLabel =
        uniqueNodeIds.length === 1
          ? `node "${uniqueNodeIds[0]}"`
          : `${uniqueNodeIds.length} batched nodes [${uniqueNodeIds.join(", ")}]`;

      const data = await this.fetchFigmaJson<FigmaNodesApiResponse>(
        url,
        fileKey,
        contextLabel
      );

      const remoteVersion = data.version ?? data.Version;

      // Cache each unique node once and populate results
      const savedByNodeId = new Map<string, ResolvedNodeResult>();

      for (const item of items) {
        const existingResult = savedByNodeId.get(item.nodeId);
        if (existingResult) {
          results[item.index] = existingResult;
          continue;
        }

        const nodeEntry =
          data.nodes?.[item.nodeId] ??
          data.nodes?.[decodeURIComponent(item.nodeId)] ??
          (uniqueNodeIds.length === 1
            ? Object.values(data.nodes ?? {})[0]
            : undefined);

        if (!nodeEntry || !nodeEntry.document) {
          throw new FigmaApiError(
            `Node "${item.nodeId}" was not found in file "${fileKey}". Please check the node-id parameter in the URL.`
          );
        }

        const envelope = await this.cache.set(
          fileKey,
          nodeEntry.document.id || item.nodeId,
          nodeEntry.document,
          data.name,
          {
            ...item.metadata,
            ...(data.lastModified ? { lastModified: data.lastModified } : {}),
            ...(remoteVersion ? { version: remoteVersion } : {}),
          }
        );

        console.error(
          `[figma-cache-design-mcp] Successfully fetched and cached node "${nodeEntry.document.id || item.nodeId}" ("${
            nodeEntry.document.name
          }", type: ${nodeEntry.document.type}) to disk.`
        );

        const resolved: ResolvedNodeResult = {
          document: nodeEntry.document,
          source: "figma-api",
          envelopeNodeId: envelope.nodeId,
          fetchedAt: envelope.fetchedAt,
          ...(envelope.lastVerifiedAt
            ? { lastVerifiedAt: envelope.lastVerifiedAt }
            : {}),
          ...(envelope.lastModified
            ? { lastModified: envelope.lastModified }
            : {}),
          ...(envelope.version ? { version: envelope.version } : {}),
          ...(data.name ? { fileName: data.name } : {}),
        };

        savedByNodeId.set(item.nodeId, resolved);
        results[item.index] = resolved;
      }
    }

    return results as ResolvedNodeResult[];
  }

  /**
   * Fetches lightweight file metadata via GET /v1/files/:fileKey/meta (Tier 3 endpoint).
   */
  public async fetchFileMeta(fileKey: string): Promise<{
    name?: string;
    lastModified?: string;
    version?: string;
    lastTouchedBy?: string;
  }> {
    const url = `https://api.figma.com/v1/files/${encodeURIComponent(
      fileKey
    )}/meta`;
    const resp = await this.fetchFigmaJson<FigmaFileMetaApiResponse>(
      url,
      fileKey,
      "file metadata"
    );

    const lastModified =
      resp.file?.last_touched_at ??
      resp.file?.lastModified ??
      resp.last_touched_at ??
      resp.lastModified;
    const version = resp.file?.version ?? resp.version;
    const name = resp.file?.name ?? resp.name;
    const lastTouchedBy = resp.file?.last_touched_by?.handle;

    return {
      ...(name ? { name } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(version ? { version } : {}),
      ...(lastTouchedBy ? { lastTouchedBy } : {}),
    };
  }

  /**
   * Compares cached timestamps/version with remote file metadata to determine if the cached design is outdated.
   */
  public evaluateFreshness(
    cached: {
      fetchedAt: string;
      lastModified?: string;
      version?: string;
    },
    remote: {
      lastModified?: string;
      version?: string;
      lastTouchedBy?: string;
    },
    checkedAt = new Date().toISOString()
  ): DesignVerificationStatus {
    let isOutdated = false;

    if (cached.lastModified && remote.lastModified) {
      const cachedTime = new Date(cached.lastModified).getTime();
      const remoteTime = new Date(remote.lastModified).getTime();
      if (!isNaN(cachedTime) && !isNaN(remoteTime)) {
        isOutdated = remoteTime > cachedTime;
      } else {
        isOutdated = remote.lastModified !== cached.lastModified;
      }
    } else if (cached.version && remote.version) {
      isOutdated = remote.version !== cached.version;
    } else if (remote.lastModified) {
      const fetchedTime = new Date(cached.fetchedAt).getTime();
      const remoteTime = new Date(remote.lastModified).getTime();
      if (!isNaN(fetchedTime) && !isNaN(remoteTime)) {
        isOutdated = remoteTime > fetchedTime;
      }
    }

    return {
      checkedAt,
      isOutdated,
      cachedFetchedAt: cached.fetchedAt,
      ...(cached.lastModified
        ? { cachedLastModified: cached.lastModified }
        : {}),
      ...(remote.lastModified
        ? { remoteLastModified: remote.lastModified }
        : {}),
      ...(cached.version ? { cachedVersion: cached.version } : {}),
      ...(remote.version ? { remoteVersion: remote.version } : {}),
      ...(remote.lastTouchedBy
        ? { lastTouchedBy: remote.lastTouchedBy }
        : {}),
    };
  }

  /**
   * Explicitly checks whether cached designs (by links, fileKey, or all cached designs)
   * are up-to-date or outdated compared to Figma via lightweight /v1/files/:fileKey/meta calls.
   * Never overwrites or updates the cached design automatically.
   */
  public async checkCache(
    input: CheckCacheInput = {}
  ): Promise<CacheCheckItemResult[]> {
    const hasLinks = Boolean(
      (input.desktop && input.desktop.trim()) ||
        (input.mobile && input.mobile.trim()) ||
        (input.url && input.url.trim()) ||
        (input.urls && input.urls.some((u) => u && u.trim()))
    );

    interface TargetCheckItem {
      fileKey: string;
      nodeId: string;
      nodeName: string;
      nodeType: string;
      envelopeNodeId?: string;
      fileName?: string;
      originalUrl?: string;
      label?: "desktop" | "mobile" | "default";
      fetchedAt?: string;
      lastVerifiedAt?: string;
      lastModified?: string;
      version?: string;
      notCached?: boolean;
    }

    const targets: TargetCheckItem[] = [];

    if (hasLinks) {
      const entries = extractViewportEntries(input);
      for (const entry of entries) {
        const cached = await this.cache.get(
          entry.parsed.fileKey,
          entry.parsed.nodeId
        );
        if (!cached) {
          targets.push({
            fileKey: entry.parsed.fileKey,
            nodeId: entry.parsed.nodeId,
            nodeName: "Not in cache",
            nodeType: "UNKNOWN",
            originalUrl: entry.rawUrl,
            label: entry.label,
            notCached: true,
          });
        } else {
          targets.push({
            fileKey: entry.parsed.fileKey,
            nodeId: cached.document.id,
            nodeName: cached.document.name,
            nodeType: cached.document.type,
            envelopeNodeId: cached.envelopeNodeId ?? cached.document.id,
            fileName: cached.fileName,
            originalUrl: entry.rawUrl,
            label: entry.label,
            fetchedAt: cached.fetchedAt,
            lastVerifiedAt: cached.lastVerifiedAt,
            lastModified: cached.lastModified,
            version: cached.version,
          });
        }
      }
    } else {
      const envelopes = await this.cache.list(input.fileKey);
      for (const env of envelopes) {
        targets.push({
          fileKey: env.fileKey,
          nodeId: env.nodeId,
          nodeName: env.document.name,
          nodeType: env.document.type,
          envelopeNodeId: env.nodeId,
          fileName: env.fileName,
          originalUrl: env.originalUrl,
          label: env.label,
          fetchedAt: env.fetchedAt,
          lastVerifiedAt: env.lastVerifiedAt,
          lastModified: env.lastModified,
          version: env.version,
        });
      }
    }

    // Fetch /meta once per unique fileKey among cached items
    const uniqueFileKeys = Array.from(
      new Set(targets.filter((t) => !t.notCached).map((t) => t.fileKey))
    );

    const metaByFile = new Map<
      string,
      {
        meta?: {
          name?: string;
          lastModified?: string;
          version?: string;
          lastTouchedBy?: string;
        };
        error?: string;
      }
    >();

    for (const fk of uniqueFileKeys) {
      try {
        const meta = await this.fetchFileMeta(fk);
        metaByFile.set(fk, { meta });
      } catch (err) {
        metaByFile.set(fk, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const checkedAt = new Date().toISOString();
    const results: CacheCheckItemResult[] = [];

    for (const target of targets) {
      if (target.notCached || !target.fetchedAt) {
        results.push({
          fileKey: target.fileKey,
          nodeId: target.nodeId,
          nodeName: target.nodeName,
          nodeType: target.nodeType,
          ...(target.originalUrl ? { originalUrl: target.originalUrl } : {}),
          ...(target.label ? { label: target.label } : {}),
          status: "not-cached",
        });
        continue;
      }

      const metaEntry = metaByFile.get(target.fileKey);
      if (!metaEntry || metaEntry.error || !metaEntry.meta) {
        results.push({
          fileKey: target.fileKey,
          nodeId: target.nodeId,
          nodeName: target.nodeName,
          nodeType: target.nodeType,
          ...(target.fileName ? { fileName: target.fileName } : {}),
          ...(target.originalUrl ? { originalUrl: target.originalUrl } : {}),
          ...(target.label ? { label: target.label } : {}),
          status: "error",
          fetchedAt: target.fetchedAt,
          ...(target.lastVerifiedAt
            ? { lastVerifiedAt: target.lastVerifiedAt }
            : {}),
          ...(target.lastModified
            ? { cachedLastModified: target.lastModified }
            : {}),
          ...(target.version ? { cachedVersion: target.version } : {}),
          error: metaEntry?.error ?? "Unknown metadata check error",
        });
        continue;
      }

      const verification = this.evaluateFreshness(
        {
          fetchedAt: target.fetchedAt,
          lastModified: target.lastModified,
          version: target.version,
        },
        metaEntry.meta,
        checkedAt
      );

      if (!verification.isOutdated && target.envelopeNodeId) {
        await this.cache.updateVerificationTimestamp(
          target.fileKey,
          target.envelopeNodeId,
          checkedAt
        );
      }

      results.push({
        fileKey: target.fileKey,
        nodeId: target.nodeId,
        nodeName: target.nodeName,
        nodeType: target.nodeType,
        ...(target.fileName || metaEntry.meta.name
          ? { fileName: target.fileName ?? metaEntry.meta.name }
          : {}),
        ...(target.originalUrl ? { originalUrl: target.originalUrl } : {}),
        ...(target.label ? { label: target.label } : {}),
        status: verification.isOutdated ? "outdated" : "up-to-date",
        fetchedAt: target.fetchedAt,
        lastVerifiedAt: verification.isOutdated
          ? target.lastVerifiedAt
          : checkedAt,
        ...(verification.cachedLastModified
          ? { cachedLastModified: verification.cachedLastModified }
          : {}),
        ...(verification.remoteLastModified
          ? { remoteLastModified: verification.remoteLastModified }
          : {}),
        ...(verification.cachedVersion
          ? { cachedVersion: verification.cachedVersion }
          : {}),
        ...(verification.remoteVersion
          ? { remoteVersion: verification.remoteVersion }
          : {}),
        ...(verification.lastTouchedBy
          ? { lastTouchedBy: verification.lastTouchedBy }
          : {}),
      });
    }

    return results;
  }

  private formatSecondsHuman(seconds: number): string {
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) {
      const m = Math.floor(seconds / 60);
      const s = seconds % 60;
      return s > 0 ? `${m}m ${s}s` : `${m}m`;
    }
    if (seconds < 86400) {
      const h = (seconds / 3600).toFixed(1).replace(/\.0$/, "");
      return `${h}h`;
    }
    const d = (seconds / 86400).toFixed(1).replace(/\.0$/, "");
    return `${d}d`;
  }

  /**
   * Executes a GET request against the Figma REST API with automatic 429 retry/backoff
   * and detailed rate-limit diagnostics.
   */
  private async fetchFigmaJson<T>(
    url: string,
    fileKey: string,
    contextLabel: string
  ): Promise<T> {
    const token = this.getToken();

    let response: Response | undefined;
    let attempts = 0;

    while (attempts <= this.maxRetries) {
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: {
            "X-Figma-Token": token,
            Accept: "application/json",
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FigmaApiError(
          `Network error while requesting Figma API: ${msg}`
        );
      }

      if (response.status === 429) {
        const retryAfterHeader = response.headers.get("retry-after");
        const rateLimitType = response.headers.get("x-figma-rate-limit-type");
        const planTier = response.headers.get("x-figma-plan-tier");
        const parsedSeconds = retryAfterHeader
          ? parseInt(retryAfterHeader, 10)
          : NaN;

        // If Figma tells us to wait longer than maxDelayMs (e.g. hours/days on View/Starter seat),
        // fail immediately instead of wasting minutes on doomed retries.
        if (
          !isNaN(parsedSeconds) &&
          parsedSeconds * 1000 > this.maxDelayMs
        ) {
          console.error(
            `[figma-cache-design-mcp] Figma API rate limit (429) hit for ${contextLabel} in file "${fileKey}" with long Retry-After (${parsedSeconds}s / ~${this.formatSecondsHuman(
              parsedSeconds
            )}, type: ${rateLimitType ?? "unknown"}, plan: ${planTier ?? "unknown"}). Skipping retries.`
          );
          break;
        }

        if (attempts < this.maxRetries) {
          let delayMs = Math.min(
            this.baseDelayMs * Math.pow(2, attempts) +
              Math.floor(Math.random() * 300),
            this.maxDelayMs
          );

          if (!isNaN(parsedSeconds) && parsedSeconds > 0) {
            delayMs = Math.min(parsedSeconds * 1000, this.maxDelayMs);
          }

          console.error(
            `[figma-cache-design-mcp] Figma API rate limit (429) hit for ${contextLabel} in file "${fileKey}" (type: ${
              rateLimitType ?? "unknown"
            }, plan: ${planTier ?? "unknown"}). Retrying in ${(
              delayMs / 1000
            ).toFixed(1)}s (attempt ${attempts + 1}/${this.maxRetries})...`
          );

          await this.sleepImpl(delayMs);
          attempts++;
          continue;
        }
      }

      break;
    }

    if (!response || !response.ok) {
      const status = response?.status ?? 500;
      const retryAfter = response?.headers.get("retry-after");
      const rateLimitType = response?.headers.get("x-figma-rate-limit-type");
      const planTier = response?.headers.get("x-figma-plan-tier");
      const upgradeLink = response?.headers.get("x-figma-upgrade-link");

      let errorDetail = "";
      try {
        const errBody = (await response?.json()) as {
          err?: string;
          message?: string;
        };
        errorDetail = errBody?.err || errBody?.message || "";
      } catch {
        // ignore JSON parse failure on error body
      }

      if (status === 401 || status === 403) {
        throw new FigmaApiError(
          `Figma API access denied (${status}): verify FIGMA_TOKEN and permissions for file "${fileKey}". ${errorDetail}`.trim(),
          status
        );
      }
      if (status === 404) {
        throw new FigmaApiError(
          `File or branch "${fileKey}" not found in Figma (404). ${errorDetail}`.trim(),
          404
        );
      }
      if (status === 429) {
        const diagParts: string[] = [];
        if (retryAfter) {
          const secs = parseInt(retryAfter, 10);
          diagParts.push(
            !isNaN(secs) && secs > 0
              ? `Retry-After: ${secs}s (~${this.formatSecondsHuman(secs)})`
              : `Retry-After: ${retryAfter}`
          );
        }
        if (rateLimitType) {
          const typeHint =
            rateLimitType.toLowerCase() === "low"
              ? " (View/Collab/Starter seat — very strict monthly quota on /nodes)"
              : "";
          diagParts.push(`Rate-Limit-Type: ${rateLimitType}${typeHint}`);
        }
        if (planTier) {
          diagParts.push(`Plan-Tier: ${planTier}`);
        }
        if (upgradeLink) {
          diagParts.push(`Upgrade-Link: ${upgradeLink}`);
        }

        const diagStr =
          diagParts.length > 0 ? ` [${diagParts.join(" | ")}]` : "";
        const retrySummary =
          attempts > 0 ? ` after ${attempts} retries` : "";
        const tip =
          rateLimitType?.toLowerCase() === "low"
            ? "Tip: Your Figma token has a 'low' (View/Collab/Starter) seat limit. Use a Full/Dev seat token, or pass only specific frame URLs (batched in 1 request) instead of huge pages."
            : "Tip: Pass specific frame URLs together (batched into 1 request) or cache the page once with cache_design to avoid live API calls.";

        throw new FigmaApiError(
          `Figma API rate limit exceeded (429 Too Many Requests)${retrySummary}.${diagStr} ${tip} ${errorDetail}`.trim(),
          429
        );
      }

      throw new FigmaApiError(
        `Figma API error (${status} ${response?.statusText ?? ""}): ${errorDetail}`.trim(),
        status
      );
    }

    return (await response.json()) as T;
  }

  /**
   * Downloads a binary file from an S3/CDN URL (does not consume Figma API rate limits).
   */
  private async downloadBinary(
    downloadUrl: string
  ): Promise<{ buffer: Buffer; contentType: string | null }> {
    const res = await this.fetchImpl(downloadUrl, { method: "GET" });
    if (!res.ok) {
      throw new FigmaApiError(
        `Failed to download asset from CDN (${res.status} ${res.statusText})`,
        res.status
      );
    }
    const arrayBuffer = await res.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType: res.headers.get("content-type"),
    };
  }

  /**
   * Runs async tasks with bounded concurrency.
   */
  private async runWithConcurrency<T>(
    items: T[],
    concurrency: number,
    worker: (item: T) => Promise<void>
  ): Promise<void> {
    let index = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, items.length) },
      async () => {
        while (index < items.length) {
          const current = items[index++];
          await worker(current);
        }
      }
    );
    await Promise.all(workers);
  }

  /**
   * Extracts, caches, and optionally copies assets (raster images & SVG icons)
   * from one or more resolved FigmaNode trees with minimal Figma API calls:
   * - 0 API calls for assets already in local disk cache.
   * - 1 API call per fileKey for all missing raster images (/v1/files/:fileKey/images).
   * - 1 batched API call per 50 missing SVG icons (/v1/images/:fileKey?format=svg).
   */
  public async fetchAssetsForNodes(
    items: Array<{ fileKey: string; document: FigmaNode }>,
    options: {
      types?: AssetTypesFilter;
      outputDir?: string;
      refresh?: boolean;
    } = {}
  ): Promise<ResolvedAssetResult[]> {
    const types = options.types ?? "all";
    const refresh = Boolean(options.refresh);

    // Group deduplicated discovered assets by fileKey
    const byFileKey = new Map<string, Map<string, DiscoveredAsset>>();
    for (const item of items) {
      const found = discoverAssets(item.document, types);
      let fileMap = byFileKey.get(item.fileKey);
      if (!fileMap) {
        fileMap = new Map();
        byFileKey.set(item.fileKey, fileMap);
      }
      for (const asset of found) {
        if (!fileMap.has(asset.dedupeKey)) {
          fileMap.set(asset.dedupeKey, asset);
        }
      }
    }

    const results: ResolvedAssetResult[] = [];

    for (const [fileKey, assetMap] of byFileKey.entries()) {
      const allAssets = Array.from(assetMap.values());
      const missingImages: DiscoveredAsset[] = [];
      const missingSvgs: DiscoveredAsset[] = [];

      // 1. Check local disk cache first
      for (const asset of allAssets) {
        const cacheKey =
          asset.kind === "image"
            ? asset.imageRef!
            : asset.componentId
              ? `comp_${asset.componentId}`
              : asset.nodeId;

        if (!refresh) {
          const cached = await this.cache.getCachedAsset(
            fileKey,
            asset.kind,
            cacheKey
          );
          if (cached) {
            results.push({
              asset,
              fileKey,
              cachePath: cached.path,
              source: "cache",
              sizeBytes: cached.sizeBytes,
              extension: cached.extension,
            });
            continue;
          }
        }

        if (asset.kind === "image") {
          missingImages.push(asset);
        } else {
          missingSvgs.push(asset);
        }
      }

      // 2. Fetch missing raster images (1 Figma API call for the entire fileKey)
      if (missingImages.length > 0) {
        console.error(
          `[figma-cache-design-mcp] Fetching raster image URLs for ${missingImages.length} uncached image(s) in file "${fileKey}" (1 API call)...`
        );
        const imagesUrl = `https://api.figma.com/v1/files/${encodeURIComponent(
          fileKey
        )}/images`;
        const resp = await this.fetchFigmaJson<FigmaFileImagesApiResponse>(
          imagesUrl,
          fileKey,
          "file images"
        );
        const refMap = resp.meta?.images ?? {};

        await this.runWithConcurrency(missingImages, 6, async (asset) => {
          const ref = asset.imageRef!;
          const s3Url = refMap[ref];
          if (!s3Url) {
            results.push({
              asset,
              fileKey,
              cachePath: "",
              source: "figma-api",
              sizeBytes: 0,
              extension: "png",
              error: `Image ref "${ref}" not found in Figma file images response`,
            });
            return;
          }

          try {
            const { buffer, contentType } = await this.downloadBinary(s3Url);
            const ext = detectImageExtension(buffer, contentType, s3Url);
            const saved = await this.cache.saveCachedAsset(
              fileKey,
              "image",
              ref,
              buffer,
              ext
            );
            results.push({
              asset,
              fileKey,
              cachePath: saved.path,
              source: "figma-api",
              sizeBytes: saved.sizeBytes,
              extension: saved.extension,
            });
          } catch (err) {
            results.push({
              asset,
              fileKey,
              cachePath: "",
              source: "figma-api",
              sizeBytes: 0,
              extension: "png",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
      }

      // 3. Fetch missing SVG icons (1 batched Figma API call per 50 icons)
      if (missingSvgs.length > 0) {
        const CHUNK_SIZE = 50;
        for (let i = 0; i < missingSvgs.length; i += CHUNK_SIZE) {
          const chunk = missingSvgs.slice(i, i + CHUNK_SIZE);
          const idsParam = chunk.map((a) => a.nodeId).join(",");
          console.error(
            `[figma-cache-design-mcp] Rendering ${chunk.length} uncached SVG icon(s) in file "${fileKey}" (1 batched API call)...`
          );
          const renderUrl = `https://api.figma.com/v1/images/${encodeURIComponent(
            fileKey
          )}?ids=${encodeURIComponent(idsParam)}&format=svg`;
          const resp = await this.fetchFigmaJson<FigmaRenderImagesApiResponse>(
            renderUrl,
            fileKey,
            `SVG batch (${chunk.length} icons)`
          );
          const urlMap = resp.images ?? {};

          await this.runWithConcurrency(chunk, 6, async (asset) => {
            const s3Url = urlMap[asset.nodeId];
            if (!s3Url) {
              results.push({
                asset,
                fileKey,
                cachePath: "",
                source: "figma-api",
                sizeBytes: 0,
                extension: "svg",
                error: `Figma did not return an SVG URL for node "${asset.nodeId}"`,
              });
              return;
            }

            try {
              const { buffer } = await this.downloadBinary(s3Url);
              const cacheKey = asset.componentId
                ? `comp_${asset.componentId}`
                : asset.nodeId;
              const saved = await this.cache.saveCachedAsset(
                fileKey,
                "svg",
                cacheKey,
                buffer,
                "svg"
              );
              results.push({
                asset,
                fileKey,
                cachePath: saved.path,
                source: "figma-api",
                sizeBytes: saved.sizeBytes,
                extension: "svg",
              });
            } catch (err) {
              results.push({
                asset,
                fileKey,
                cachePath: "",
                source: "figma-api",
                sizeBytes: 0,
                extension: "svg",
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
        }
      }
    }

    // 4. Optionally copy assets into user's outputDir with clean filenames
    if (options.outputDir && options.outputDir.trim()) {
      const projectRoot =
        process.env.FIGMA_PROJECT_ROOT?.trim() ||
        process.env.PROJECT_ROOT?.trim() ||
        process.env.WORKSPACE_FOLDER?.trim() ||
        process.cwd();
      const rawOut = options.outputDir.trim();
      const resolvedOutDir = path.isAbsolute(rawOut)
        ? path.normalize(rawOut)
        : path.resolve(projectRoot, rawOut);

      await fs.mkdir(resolvedOutDir, { recursive: true });
      const usedNames = new Set<string>();

      for (const item of results) {
        if (item.error || !item.cachePath) continue;
        const filename = buildCleanAssetFilename(
          item.asset.name,
          item.asset.nodeId,
          item.extension,
          usedNames
        );
        const destPath = path.join(resolvedOutDir, filename);
        await fs.copyFile(item.cachePath, destPath);
        item.outputPath = destPath;
      }
    }

    return results;
  }
}
