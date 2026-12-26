import { assertSafeOutboundUrl } from "../security/ssrf.js";
import type { MediaMetadata } from "../types.js";
import type { FetchLike } from "./tmdb.js";

export interface NicheMetadataProvider {
  readonly enabled: boolean;
  search(query: string): Promise<MediaMetadata[]>;
}

export interface PluggableNicheProviderOptions {
  enabled: boolean;
  endpointUrl?: string;
  allowedHosts?: string[];
  fetchImpl?: FetchLike;
}

/**
 * Pluggable metadata provider for niche/adult catalogs where no authoritative public API exists.
 * Strictly disabled by default; when explicitly enabled by the user, enforces HTTPS domain isolation
 * and marks all returned items as `requiresManualConfirmation: true`.
 */
export class PluggableNicheProvider implements NicheMetadataProvider {
  public readonly enabled: boolean;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: PluggableNicheProviderOptions) {
    this.enabled = Boolean(options.enabled && options.endpointUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async search(query: string): Promise<MediaMetadata[]> {
    if (!this.enabled || !this.options.endpointUrl) {
      return [];
    }

    const target = new URL(this.options.endpointUrl);
    target.searchParams.set("q", query);

    const allowedHosts = this.options.allowedHosts ?? [target.hostname];
    assertSafeOutboundUrl(target.toString(), {
      allowedExactHosts: allowedHosts,
      allowedHostSuffixes: []
    });

    const res = await this.fetchImpl(target.toString(), {
      method: "GET",
      headers: { Accept: "application/json" }
    });
    if (!res.ok) {
      throw new Error(`Niche metadata provider failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      items?: Array<{ id: string; title: string; aliases?: string[]; year?: number; overview?: string }>;
    };

    return (data.items ?? []).slice(0, 5).map((item) => ({
      provider: "niche",
      externalId: `niche:${item.id}`,
      mediaType: "niche",
      title: item.title,
      originalTitle: item.title,
      aliases: Array.from(new Set([item.title, ...(item.aliases ?? [])])),
      year: item.year,
      overview: item.overview ?? "",
      requiresManualConfirmation: true
    }));
  }
}
