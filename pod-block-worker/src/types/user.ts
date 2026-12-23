import { z } from "zod";

export const UserRoleSchema = z.enum(["admin", "user"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserStatusSchema = z.enum(["approved", "revoked"]);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export const UserProfileSchema = z.object({
    user_id: z.string().min(1),
    email: z.string().email(),
    role: UserRoleSchema.default("user"),
    status: UserStatusSchema.default("approved"),
    invited_by: z.string().min(1).optional(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
});

export type UserProfile = z.infer<typeof UserProfileSchema>;

export const SavedPodcastSourceSchema = z.enum(["podcastindex", "itunes", "rss"]);

export const SavedPodcastSchema = z.object({
    user_id: z.string().min(1),
    podcast_id: z.string().min(1),
    title: z.string().min(1),
    author: z.string().optional(),
    description: z.string().optional(),
    image_url: z.url(),
    rss_url: z.url(),
    source: SavedPodcastSourceSchema.default("rss"),
    saved_at: z.string().datetime(),
});

export type SavedPodcast = z.infer<typeof SavedPodcastSchema>;
