import { createHash } from "crypto";

/**
 * Computes a deterministic, URL-safe episode ID from `(podcastId, rawGuidOrUrl)`
 * so the same episode is deduplicated globally across all users regardless of
 * whether the upstream RSS `<guid>` is a UUID, URL, or slug.
 */
export function computeDeterministicEpisodeId(
    podcastId: string,
    rawGuidOrUrl: string
): string {
    const normalizedPodcast = podcastId.trim();
    const normalizedGuid = rawGuidOrUrl.trim();
    if (!normalizedPodcast || !normalizedGuid) {
        throw new Error("podcastId and rawGuidOrUrl are required to compute episode ID");
    }

    return createHash("sha256")
        .update(`${normalizedPodcast}::${normalizedGuid}`)
        .digest("hex")
        .slice(0, 32);
}
