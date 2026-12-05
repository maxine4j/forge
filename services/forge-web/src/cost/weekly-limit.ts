import type { Costs } from "@forge/contracts";

export const currentWeeklyWindow = (limits: Costs["limits"]) => {
	const weekly = limits?.windows.filter((window) => window.minutes === 10080) ?? [];
	return weekly.length === 1 ? weekly.at(0) : weekly.find((window) => window.bucketId === "codex");
};

export const weeklyRemaining = (usedPercent: number) => Math.max(0, 100 - usedPercent);
