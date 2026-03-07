import { z } from 'zod';

export const Podcast = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    image_url: z.httpUrl(),
    rss_url: z.httpUrl(),
})