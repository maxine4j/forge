import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { Terminal } from "terminal-kit";

import type { workerConfig } from "./config.ts";
import type { ResourceSnapshot } from "./worker-telemetry.ts";

type RelayStatus = "connecting" | "paired" | "retrying";
type Settings = Pick<
	ReturnType<typeof workerConfig>,
	"url" | "workerId" | "context" | "parallel" | "ollamaAddress" | "powerProbe"
>;
interface Output {
	columns: number;
	rows: number;
	on(event: "resize", listener: () => void): void;
	off(event: "resize", listener: () => void): void;
}

export const useWorkerDashboard = (plain: boolean, stdinTTY?: boolean, stdoutTTY?: boolean, term?: string): boolean =>
	!plain
	&& stdinTTY === true
	&& stdoutTTY === true
	&& /^(?:xterm|screen|tmux|rxvt|alacritty|kitty|foot|wezterm|contour|ghostty|konsole|st)(?:[-.]|$)/iu.test(
		term ?? "",
	);

const clip = (value: string, width: number): string => value.slice(0, width).replace(/[^ -~]/gu, " ");

const percent = (value: number | null | undefined): number | undefined =>
	value != null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;

const memoryPercent = (used: number | null | undefined, total: number | null | undefined): number | undefined =>
	used != null && total != null && total > 0 ? percent((100 * used) / total) : undefined;

const bar = (label: string, value: number | undefined, width: number): string => {
	const readout = value === undefined ? "unavailable" : `${Math.round(value)}%`;
	const size = Math.max(0, width - label.length - readout.length - 3);
	if (value === undefined || !size) return `${label} ${readout}`.slice(0, width);
	const fill = Math.round((size * value) / 100);
	return `${label} ${"█".repeat(fill)}${"░".repeat(size - fill)}  ${readout}`;
};

// Each column is one second. Draw the connector only between consecutive readings.
const trace = (samples: (number | undefined)[], width: number, height: number): string[] => {
	const visible = samples.slice(-width);
	const rows = Array.from({ length: height }, () => Array<string>(width).fill(" "));
	let previous: number | undefined;
	for (const [index, value] of visible.entries()) {
		const column = width - visible.length + index;
		const row = value === undefined ? undefined : Math.round((height - 1) * (1 - value / 100));
		if (row !== undefined) {
			if (previous !== undefined) {
				for (let y = Math.min(row, previous); y <= Math.max(row, previous); y++) {
					rows[y]![column] = row === previous ? "─" : "│";
				}
			}
			rows[row]![column] = "●";
		}
		previous = row;
	}
	return rows.map((row) => row.join(""));
};

export class WorkerDashboard {
	private readonly lifetime = new AbortController();
	private readonly gpu: (number | undefined)[] = [];
	private readonly memory: (number | undefined)[] = [];
	private readonly logs: string[] = [];
	private memoryLabel = "System RAM";
	private gpuSource = "unavailable";
	private relay: RelayStatus = "connecting";
	private inferring = false;
	private opened = false;

	constructor(
		private readonly terminal: Terminal,
		private readonly output: Output,
		private readonly settings: Settings,
		private readonly sleep: ISleep,
	) {}

	open(): void {
		this.opened = true;
		this.terminal.alternateScreenBuffer(true);
		this.terminal.hideCursor(true);
		this.output.on("resize", this.render);
		this.render();
	}

	close(): void {
		this.lifetime.abort();
		if (!this.opened) return;
		this.opened = false;
		this.output.off("resize", this.render);
		this.terminal.hideCursor(false);
		this.terminal.alternateScreenBuffer(false);
	}

	readonly destination = {
		write: (entry: string): void => {
			const { time, level, msg, status } = JSON.parse(entry) as {
				time?: string;
				level: number;
				msg?: string;
				status?: number;
			};
			const severity = level >= 50 ? "ERROR" : level >= 40 ? "WARN" : "INFO";
			const line = `${time?.slice(11, 19) ?? ""} ${severity} ${msg ?? ""}${status ? ` (HTTP ${status})` : ""}`;
			this.logs.push(clip(line, 512));
			if (this.logs.length > 200) this.logs.shift();
			this.render();
		},
	};

	readonly setInference = (active: boolean): void => {
		this.inferring = active;
		this.render();
	};

	setRelay(status: RelayStatus): void {
		this.relay = status;
		this.render();
	}

	watch(collect: () => Promise<ResourceSnapshot>): void {
		const { signal } = this.lifetime;
		void (async () => {
			let pending = false;
			let latest: ResourceSnapshot | undefined;
			while (!signal.aborted) {
				if (!pending) {
					pending = true;
					void collect()
						.then(
							(sample) => {
								latest = sample;
							},
							() => {},
						)
						.finally(() => {
							pending = false;
						});
				}
				await this.sleep(1_000, signal).catch(() => {});
				if (signal.aborted) return;
				this.record(latest);
				latest = undefined;
			}
		})();
	}

	record(sample?: ResourceSnapshot): void {
		const gpu = sample?.gpus[0];
		const gpuMemory = memoryPercent(gpu?.memoryUsed, gpu?.memoryTotal);
		const memoryLabel = gpuMemory === undefined ? "System RAM" : "GPU memory";
		if (sample && memoryLabel !== this.memoryLabel) {
			this.memory.length = 0;
			this.memoryLabel = memoryLabel;
		}
		this.gpuSource = sample?.gpuDataSource ?? "unavailable";
		this.gpu.push(percent(gpu?.utilization));
		const host = sample?.hostMemory;
		this.memory.push(gpuMemory ?? (host ? memoryPercent(host.total - host.free, host.total) : undefined));
		if (this.gpu.length > 120) this.gpu.shift();
		if (this.memory.length > 120) this.memory.shift();
		this.render();
	}

	private readonly render = (): void => {
		if (!this.opened) return;
		const { columns, rows } = this.output;
		if (columns < 1 || rows < 1) return;
		const wide = columns >= 80 && rows >= 24;
		const width = columns - 1;
		const plotWidth = wide ? width - 29 : width;
		const upperRows = wide ? Math.floor(rows / 2) : Math.min(rows - 1, 6);
		const { url, workerId, context, parallel, ollamaAddress, powerProbe } = this.settings;
		const details = [
			`Relay: ${this.relay}`,
			`Inference: ${this.inferring ? "active" : "idle"}`,
			`Worker: ${workerId}`,
			`Origin: https://${url.host}`,
			`Context: ${context}`,
			`Parallelism: ${parallel}`,
			`Ollama: ${ollamaAddress}`,
			`Power probe: ${powerProbe ? "on" : "off"}`,
			`GPU source: ${this.gpuSource}`,
		];
		const bars = [bar("GPU", this.gpu.at(-1), plotWidth), bar(this.memoryLabel, this.memory.at(-1), plotWidth)];
		this.terminal.clear();
		const write = (column: number, row: number, text: string) => this.terminal.moveTo(column, row, "%s", text);
		if (wide) {
			const traceHeight = Math.floor((upperRows - 4) / 2);
			const plots = [
				...bars,
				"GPU utilization · 1s/column",
				...trace(this.gpu, plotWidth, traceHeight),
				`${this.memoryLabel} · 1s/column`,
				...trace(this.memory, plotWidth, traceHeight),
			];
			plots.forEach((line, index) => write(1, index + 1, line));
			details.forEach((line, index) => write(plotWidth + 2, index + 1, clip(line, 28)));
		} else {
			const compact = [details[0]!, details[1]!, ...bars, details[2]!, details[8]!];
			compact.slice(0, upperRows).forEach((line, index) => write(1, index + 1, line.slice(0, width)));
		}
		write(1, upperRows + 1, "Logs".slice(0, width));
		const logRows = rows - upperRows - 1;
		if (logRows > 0) {
			this.logs.slice(-logRows).forEach((line, index) => write(1, upperRows + 2 + index, line.slice(0, width)));
		}
	};
}
