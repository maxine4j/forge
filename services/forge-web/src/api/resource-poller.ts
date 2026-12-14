/** One in-flight read/action, next poll scheduled only after completion. */
export class ResourcePoller<T> {
	private readonly controller = new AbortController();
	private timer: ReturnType<typeof setTimeout> | undefined;
	private queue: Promise<void> = Promise.resolve();
	private reading = false;
	private invalidated = false;
	private readFailures = 0;
	constructor(
		private readonly read: (signal: AbortSignal) => Promise<T>,
		private readonly changed: (value: T) => void,
		private readonly failed: (message: string) => void,
		private readonly options: {
			interval?: number | false | (() => number | false);
			retryInterval?: number;
			notifyAfterReadFailures?: number;
		} = {},
	) {}
	refresh(): void {
		if (this.controller.signal.aborted) return;
		if (this.reading) {
			this.invalidated = true;
			return;
		}
		this.reading = true;
		void this.enqueue(
			async (signal) => {
				const value = await this.read(signal);
				this.readFailures = 0;
				return value;
			},
			(message) => {
				const threshold = this.options.notifyAfterReadFailures;
				if (threshold === undefined || ++this.readFailures === threshold) this.failed(message);
			},
		).finally(() => {
			this.reading = false;
			if (this.invalidated) {
				this.invalidated = false;
				this.refresh();
			}
		});
	}
	mutate(operation: (signal: AbortSignal) => Promise<T | void>): Promise<void> {
		return this.enqueue(operation, this.failed);
	}
	stop(): void {
		this.controller.abort();
		clearTimeout(this.timer);
	}
	private enqueue(
		operation: (signal: AbortSignal) => Promise<T | void>,
		failed: (message: string) => void,
	): Promise<void> {
		clearTimeout(this.timer);
		this.queue = this.queue.then(async () => {
			clearTimeout(this.timer);
			if (this.controller.signal.aborted) return;
			let retry = false;
			try {
				const value = await operation(this.controller.signal);
				if (!this.controller.signal.aborted && value !== undefined) this.changed(value);
			} catch (error) {
				retry = true;
				if (!this.controller.signal.aborted)
					failed(error instanceof Error ? error.message : "Request failed. Try again.");
			} finally {
				const interval =
					typeof this.options.interval === "function"
						? this.options.interval()
						: (this.options.interval ?? 4000);
				const delay = retry ? (this.options.retryInterval ?? interval) : interval;
				if (!this.controller.signal.aborted && delay !== false)
					this.timer = setTimeout(() => this.refresh(), delay);
			}
		});
		return this.queue;
	}
}
