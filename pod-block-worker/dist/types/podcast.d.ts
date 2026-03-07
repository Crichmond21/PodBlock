import { z } from 'zod';
export declare const Podcast: z.ZodObject<{
    id: z.ZodString;
    name: z.ZodString;
    description: z.ZodString;
    image_url: z.ZodURL;
    rss_url: z.ZodURL;
}, z.core.$strip>;
//# sourceMappingURL=podcast.d.ts.map