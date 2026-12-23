import {
    assertSafeExternalUrl,
    isPrivateOrReservedIp,
} from "../utils/urlValidator";
import { computeDeterministicEpisodeId } from "../utils/episodeId";

describe("urlValidator (SSRF protection)", () => {
    it("flags private, loopback, link-local IMDS, and CGNAT IPs", () => {
        expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
        expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
        expect(isPrivateOrReservedIp("172.16.5.10")).toBe(true);
        expect(isPrivateOrReservedIp("192.168.1.1")).toBe(true);
        expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
        expect(isPrivateOrReservedIp("100.64.0.1")).toBe(true);
        expect(isPrivateOrReservedIp("::1")).toBe(true);
        expect(isPrivateOrReservedIp("fe80::1")).toBe(true);
        expect(isPrivateOrReservedIp("::ffff:169.254.169.254")).toBe(true);

        expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
        expect(isPrivateOrReservedIp("151.101.1.1")).toBe(false);
    });

    it("rejects non-http/https schemes, credentials, and non-standard ports", async () => {
        await expect(assertSafeExternalUrl("file:///etc/passwd")).rejects.toThrow(
            /Unsupported URL scheme/
        );
        await expect(
            assertSafeExternalUrl("https://user:pass@example.com/a.mp3")
        ).rejects.toThrow(/embedded credentials/);
        await expect(
            assertSafeExternalUrl("https://example.com:8443/a.mp3")
        ).rejects.toThrow(/Unsupported port/);
    });

    it("blocks hostnames resolving to AWS IMDS or private IPs", async () => {
        await expect(
            assertSafeExternalUrl("https://evil.example.com/a.mp3", async () => [
                { address: "169.254.169.254", family: 4 },
            ])
        ).rejects.toThrow(/private\/reserved IP/);
    });

    it("allows public hostnames resolving to public IPs", async () => {
        const url = await assertSafeExternalUrl(
            "https://cdn.example.com/ep.mp3",
            async () => [{ address: "151.101.1.69", family: 4 }]
        );
        expect(url.hostname).toBe("cdn.example.com");
    });
});

describe("computeDeterministicEpisodeId", () => {
    it("produces stable 32-char hex IDs regardless of raw GUID format", () => {
        const id1 = computeDeterministicEpisodeId(
            "pi:12345",
            "https://megaphone.fm/episodes/abc-123"
        );
        const id2 = computeDeterministicEpisodeId(
            "pi:12345",
            "  https://megaphone.fm/episodes/abc-123 "
        );
        const id3 = computeDeterministicEpisodeId(
            "pi:99999",
            "https://megaphone.fm/episodes/abc-123"
        );

        expect(id1).toMatch(/^[0-9a-f]{32}$/);
        expect(id1).toBe(id2);
        expect(id1).not.toBe(id3);
    });
});
