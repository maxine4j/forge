import { z } from "zod";

import { workflowPathSchema } from "../pipelines/index.ts";

export const projectBoardSettingsUpdateSchema = z.strictObject({
	requiredWorkflowPath: workflowPathSchema.nullable(),
});
export const projectBoardSettingsSchema = projectBoardSettingsUpdateSchema.extend({
	workflows: z.array(z.object({ path: workflowPathSchema, name: z.string() })),
	unavailableReason: z.string().nullable(),
});
export type ProjectBoardSettings = z.infer<typeof projectBoardSettingsSchema>;

export const boardSettingsSchema = z.strictObject({
	dispatch: z.enum(["running", "paused", "stopped"]),
	maxInProgressTickets: z.int().positive(),
	autoSyncMain: z.boolean(),
});
export type BoardSettings = z.infer<typeof boardSettingsSchema>;

export const defaultBoardSettings: Readonly<BoardSettings> = {
	dispatch: "running",
	maxInProgressTickets: 3,
	autoSyncMain: false,
};

export const boardSettingsUpdateSchema = boardSettingsSchema.partial().extend({
	dispatch: z.enum(["running", "paused"]).optional(),
});
export type BoardSettingsUpdate = z.infer<typeof boardSettingsUpdateSchema>;

export const boardStopSchema = z.strictObject({
	settings: boardSettingsSchema,
	requested: z.int().nonnegative(),
	recovered: z.int().nonnegative(),
	failed: z.int().nonnegative(),
});
export type BoardStop = z.infer<typeof boardStopSchema>;
