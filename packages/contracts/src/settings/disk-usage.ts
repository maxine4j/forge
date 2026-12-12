import { z } from "zod";

const entryKind = z.enum(["artifact", "worktree", "cache", "data"]);
const bytes = z.int().nonnegative();
const target = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.enum(["artifact", "worktree"]), id: z.uuid() }),
	z.strictObject({ kind: z.literal("cache"), id: z.string().min(1).max(80) }),
]);

export const diskEntrySchema = z.object({
	kind: entryKind,
	id: z.string(),
	label: z.string(),
	bytes: bytes.nullable(),
	status: z.enum(["in-use", "ready", "failed", "orphaned", "archived", "idle", "shared", "protected"]),
	canDelete: z.boolean(),
});
export const dockerDiskRowSchema = z.object({
	type: z.string(),
	total: z.int().nonnegative(),
	active: z.int().nonnegative(),
	size: z.string(),
	reclaimable: z.string(),
});
export const diskUsageSchema = z.object({
	filesystem: z.object({ total: bytes, available: bytes }).nullable(),
	entries: z.array(diskEntrySchema),
	docker: z.array(dockerDiskRowSchema).nullable(),
	pipelineBusy: z.boolean(),
	mountCheckAvailable: z.boolean(),
	dockerResetSupported: z.boolean().optional(),
});
export const diskCleanupSchema = z.discriminatedUnion("mode", [
	z.strictObject({ mode: z.literal("item"), target }),
	z.strictObject({ mode: z.enum(["unused", "orphaned"]) }),
]);
export const diskCleanupResultSchema = z.object({
	removed: z.int().nonnegative(),
	skipped: z.int().nonnegative(),
	failures: z.array(z.string()),
});

export type DiskEntry = z.infer<typeof diskEntrySchema>;
export type DiskUsage = z.infer<typeof diskUsageSchema>;
export type DockerDiskRow = z.infer<typeof dockerDiskRowSchema>;
export type DiskCleanup = z.infer<typeof diskCleanupSchema>;
export type DiskCleanupResult = z.infer<typeof diskCleanupResultSchema>;
