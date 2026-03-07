"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Episode = void 0;
var zod_1 = require("zod");
var transactionHandler_1 = require("../utils/transactionHandler");
exports.Episode = zod_1.z.object({
    title: zod_1.z.string(),
    description: zod_1.z.string(),
    date_published: zod_1.z.coerce.date(),
    mp3_rss_link: zod_1.z.url(),
    extraction_status: zod_1.z.enum(transactionHandler_1.transactionStatus).default(transactionHandler_1.transactionStatus.NotStarted),
    episode_guid: zod_1.z.guid(),
    podcast_id: zod_1.z.string(),
    path_to_s3: zod_1.z.string().optional()
});
//# sourceMappingURL=episode.js.map