import { z } from "zod";

export const pushEndpointSchema = z.string().min(1).max(2048);
export const pushSubscriptionKeysSchema = z.strictObject({
	p256dh: z.string().min(1).max(512),
	auth: z.string().min(1).max(512),
});
export const pushSubscriptionInputSchema = z.strictObject({
	endpoint: pushEndpointSchema,
	keys: pushSubscriptionKeysSchema,
});
export const pushStatusInputSchema = z.strictObject({ endpoint: pushEndpointSchema });
export const pushConfigResponseSchema = z.strictObject({ publicKey: z.string().nullable() });
export const pushStatusResponseSchema = z.strictObject({ enabled: z.boolean() });
export type PushSubscriptionInput = z.infer<typeof pushSubscriptionInputSchema>;
export type PushStatusInput = z.infer<typeof pushStatusInputSchema>;
export type PushConfigResponse = z.infer<typeof pushConfigResponseSchema>;
export type PushStatusResponse = z.infer<typeof pushStatusResponseSchema>;
