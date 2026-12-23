import axios from "axios";
import {
    assertSafeExternalUrl,
    DEFAULT_MAX_REDIRECTS,
    isPrivateOrReservedIp,
    safeFetchText,
} from "../utils/urlValidator";
import { computeDeterministicEpisodeId } from "../utils/episodeId";

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock;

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

    it("follows >5 tracking redirect hops up to DEFAULT_MAX_REDIRECTS", async () => {
        expect(DEFAULT_MAX_REDIRECTS).toBe(15);
        let hop = 0;
        mockedAxios.mockImplementation(async () => {
            hop += 1;
            if (hop <= 8) {
                return {
                    status: 302,
                    headers: { location: `https://hop${hop}.example.com/ep.mp3` },
                    data: "",
                };
            }
            return {
                status: 200,
                headers: {},
                data: "<rss>ok</rss>",
            };
        });

        const text = await safeFetchText("https://start.example.com/ep.mp3", {
            dnsLookup: async () => [{ address: "151.101.1.69", family: 4 }],
        });
        expect(text).toBe("<rss>ok</rss>");
        expect(hop).toBe(9);
    });

    it("rejects redirect loops exceeding maxRedirects", async () => {
        mockedAxios.mockImplementation(async () => ({
            status: 302,
            headers: { location: "https://loop.example.com/ep.mp3" },
            data: "",
        }));

        await expect(
            safeFetchText("https://loop.example.com/ep.mp3", {
                maxRedirects: 2,
                dnsLookup: async () => [{ address: "151.101.1.69", family: 4 }],
            })
        ).rejects.toThrow(/Exceeded maximum redirects \(2\)/);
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
