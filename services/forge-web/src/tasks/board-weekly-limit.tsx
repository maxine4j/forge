import { costsSchema } from "@forge/contracts";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { currentWeeklyWindow, weeklyRemaining } from "../cost/weekly-limit.ts";
import { CalculatingBar, SkeletonBar } from "../loading-skeleton.tsx";

const quotaSchema = costsSchema.pick({ limits: true });
const number = new Intl.NumberFormat("en-AU");
const resetTime = new Intl.DateTimeFormat("en-AU", { dateStyle: "medium", timeStyle: "short" });
const label = "OpenAI weekly limit";
const progressLabel = `${label} remaining`;

export const BoardWeeklyLimitSkeleton = () => (
	<div className='board-weekly-limit'>
		<div>
			<span>{label}</span>
			<span aria-hidden='true'>
				<SkeletonBar width='2ch' />% remaining
			</span>
		</div>
		<CalculatingBar label={progressLabel} />
	</div>
);

export function BoardWeeklyLimit({ api }: { api: IWorkspaceApi }) {
	const [current, setCurrent] = useState<ReturnType<typeof currentWeeklyWindow> | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		let pending = false;
		const read = async () => {
			if (document.hidden || pending) return;
			pending = true;
			try {
				const { limits } = await api.read("costs", quotaSchema, "GET", undefined, controller.signal);
				if (!controller.signal.aborted) setCurrent(currentWeeklyWindow(limits));
			} catch {
				if (!controller.signal.aborted) setCurrent(undefined);
			} finally {
				pending = false;
			}
		};
		void read();
		const timer = window.setInterval(read, 300_000);
		document.addEventListener("visibilitychange", read);
		return () => {
			controller.abort();
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", read);
		};
	}, [api]);

	if (current === null) return <BoardWeeklyLimitSkeleton />;
	const remaining = current ? weeklyRemaining(current.usedPercent) : undefined;
	return (
		<div
			className='board-weekly-limit'
			title={current?.resetsAt ? `Resets ${resetTime.format(new Date(current.resetsAt))}` : undefined}
		>
			<div>
				<span>{label}</span>
				<span>{remaining === undefined ? "Unavailable" : `${number.format(remaining)}% remaining`}</span>
			</div>
			{remaining !== undefined && <progress max={100} value={remaining} aria-label={progressLabel} />}
		</div>
	);
}
