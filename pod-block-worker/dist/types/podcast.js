"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Podcast = void 0;
const zod_1 = require("zod");
exports.Podcast = zod_1.z.object({
    id: zod_1.z.string(),
    name: zod_1.z.string(),
    description: zod_1.z.string(),
    image_url: zod_1.z.httpUrl(),
    rss_url: zod_1.z.httpUrl(),
});
//# sourceMappingURL=podcast.js.map