import { costsSchema, type Costs } from "@forge/contracts";
import {
	modelProviderHealthListSchema,
	relayMetricsListSchema,
	type ModelProvider,
	type ModelProviderHealth,
	type RelayMetrics,
} from "@forge/contracts/model-providers";
import { ticketAgentMetricsSchema, type TicketAgentMetrics } from "@forge/contracts/tickets";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import ollamaIcon from "../assets/ollama.svg";
import { InterfaceIcon } from "../navigation/interface-icon.tsx";

type Result<T> = { value?: T; failed: boolean };

export function useSchedulerMetrics(api: IWorkspaceApi) {
	const [scheduler, setScheduler] = useState<Result<TicketAgentMetrics>>({ failed: false });
	useEffect(() => {
		let active = true;
		let request = 0;
		const read = () => {
			if (document.hidden) return;
			const current = ++request;
			void api.read("tickets/agent-metrics", ticketAgentMetricsSchema).then(
				(value) => {
					if (active && current === request) setScheduler({ value, failed: false });
				},
				() => {
					if (active && current === request) setScheduler((old) => ({ ...old, failed: true }));
				},
			);
		};
		read();
		const interval = window.setInterval(read, 10000);
		document.addEventListener("visibilitychange", read);
		return () => {
			active = false;
			window.clearInterval(interval);
			document.removeEventListener("visibilitychange", read);
		};
	}, [api]);
	return scheduler;
}

export function useProviderMetrics(api: IWorkspaceApi) {
	const [health, setHealth] = useState<Result<ModelProviderHealth[]>>({ failed: false });
	const [usage, setUsage] = useState<Result<Costs>>({ failed: false });
	const scheduler = useSchedulerMetrics(api);
	const [relay, setRelay] = useState<Result<RelayMetrics[]>>({ failed: false });
	useEffect(() => {
		let active = true;
		let relayRequest = 0;
		let healthRequest = 0;
		const readRelay = () => {
			const request = ++relayRequest;
			void api.read("model-providers/relay-metrics", relayMetricsListSchema).then(
				(value) => {
					if (active && request === relayRequest) setRelay({ value, failed: false });
				},
				() => {
					if (active && request === relayRequest) setRelay((old) => ({ ...old, failed: true }));
				},
			);
		};
		const readHealth = () => {
			const request = ++healthRequest;
			void api.read("model-providers/health", modelProviderHealthListSchema).then(
				(value) => {
					if (active && request === healthRequest) setHealth({ value, failed: false });
				},
				() => {
					if (active && request === healthRequest) setHealth((old) => ({ ...old, failed: true }));
				},
			);
		};
		const readProviderStatus = () => {
			readHealth();
			readRelay();
		};
		const readUsage = () =>
			void api.read("costs?range=-7d", costsSchema).then(
				(value) => {
					if (active) setUsage({ value, failed: false });
				},
				() => {
					if (active) setUsage((old) => ({ ...old, failed: true }));
				},
			);
		readUsage();
		readProviderStatus();
		const visibility = () => {
			if (!document.hidden) readProviderStatus();
		};
		const relayInterval = window.setInterval(() => {
			if (!document.hidden) readProviderStatus();
		}, 15000);
		document.addEventListener("visibilitychange", visibility);
		return () => {
			active = false;
			window.clearInterval(relayInterval);
			document.removeEventListener("visibilitychange", visibility);
		};
	}, [api]);
	return { health, usage, scheduler, relay };
}

const stateLabel = <T,>(result: Result<T>) =>
	result.failed ? (result.value ? "Stale" : "Unavailable") : result.value ? "" : "Loading…";

const compactNumber = new Intl.NumberFormat("en-AU", { notation: "compact", maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat("en-AU", { style: "percent" });
const formatTokens = (count: number) => compactNumber.format(count).toLowerCase();
const relativeTime = new Intl.RelativeTimeFormat("en");
const gibibyte = 1024 ** 3;

const formatMetricsAge = (receivedAt: string) => {
	const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(receivedAt)) / 60_000));
	if (minutes < 1) return "Just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return relativeTime.format(-hours, "hour");
	return relativeTime.format(-Math.floor(hours / 24), "day");
};

export function ProviderMetrics({
	providers,
	metrics,
	edit,
}: {
	providers: ModelProvider[];
	metrics: ReturnType<typeof useProviderMetrics>;
	edit: (provider: ModelProvider) => void;
}) {
	return (
		<div className='provider-metrics-grid'>
			{providers.map((provider) => {
				const health = metrics.health.value?.find((row) => row.providerId === provider.id);
				const healthLabel =
					health?.status === "healthy"
						? "Healthy"
						: health?.status === "unhealthy"
							? "Unhealthy"
							: health?.status === "usage-limits-reached"
								? "Usage limits reached"
								: undefined;
				const scheduler = metrics.scheduler.value?.providers.find((row) => row.providerId === provider.id);
				const usage = metrics.usage.value?.providers.find((row) => row.id === provider.id);
				const relay = metrics.relay.value?.find((row) => row.providerId === provider.id);
				const gpuMemory = relay?.gpuMemory;
				const mac = relay?.macos;
				const memory = mac?.memory;
				const memoryUsed = memory ? memory.total - memory.free : 0;
				const running = scheduler?.running ?? 0;
				const reserved = scheduler?.reserved ?? 0;
				return (
					<article className='account-card provider-metrics-card' key={provider.id}>
						<div>
							<div className='provider-metrics-heading'>
								<div className='provider-metrics-name'>
									{provider.kind === "ollama" ? (
										<img src={ollamaIcon} alt='Ollama' width='16' height='16' />
									) : (
										<span role='img' aria-label='OpenAI'>
											<InterfaceIcon name='cloud' />
										</span>
									)}
									<h3>{provider.name}</h3>
								</div>
								<span className='provider-metrics-health'>
									<span
										className={`provider-health-dot ${health?.status ?? "neutral"}`}
										aria-hidden='true'
									/>{" "}
									{healthLabel ?? (stateLabel(metrics.health) || "Unavailable")}
									{healthLabel && metrics.health.failed && " (Stale)"}
								</span>
							</div>
							{metrics.scheduler.value ? (
								<>
									<div className='provider-metrics-capacity'>
										<progress
											aria-label={`${provider.name} reserved capacity`}
											aria-describedby={`provider-capacity-${provider.id}`}
											value={Math.min(reserved, provider.maxConcurrentAgents)}
											max={provider.maxConcurrentAgents}
										/>
										<span id={`provider-capacity-${provider.id}`}>
											Running {running} / {provider.maxConcurrentAgents}
											{metrics.scheduler.failed && " (Stale)"}
										</span>
									</div>
								</>
							) : (
								<p>Running: {stateLabel(metrics.scheduler)}</p>
							)}
							{reserved !== running && <p>{reserved} slots reserved</p>}
							{(provider.contextWindow
								|| provider.supportedConcurrency
								|| provider.compactionThresholdTokens) && (
								<dl className='provider-metrics-stats'>
									{provider.contextWindow && (
										<>
											<dt>Context window</dt>
											<dd>{formatTokens(provider.contextWindow)}</dd>
										</>
									)}
									{provider.supportedConcurrency && (
										<>
											<dt>Worker concurrency</dt>
											<dd>{provider.supportedConcurrency.toLocaleString()}</dd>
										</>
									)}
									{provider.compactionThresholdTokens && (
										<>
											<dt>Compaction threshold</dt>
											<dd>{formatTokens(provider.compactionThresholdTokens)} tokens</dd>
										</>
									)}
								</dl>
							)}
						</div>
						<div>
							<h4 className='provider-metrics-period'>
								Last 7 days {metrics.usage.value && metrics.usage.failed && "(Stale)"}
							</h4>
							{!metrics.usage.value ? (
								<p>{stateLabel(metrics.usage)}</p>
							) : !usage ? (
								<p>Unavailable</p>
							) : usage.turns === 0 ? (
								<p>No recorded usage</p>
							) : (
								<dl className='provider-metrics-stats'>
									<dt>Turns</dt>
									<dd>{usage.turns.toLocaleString()}</dd>
									<dt>Input</dt>
									<dd>
										{formatTokens(usage.input)}
										{usage.input > 0 && ` (${percent.format(usage.cached / usage.input)} cached)`}
									</dd>
									<dt>Output</dt>
									<dd>{formatTokens(usage.output)}</dd>
								</dl>
							)}
							{relay && (
								<div className='provider-metrics-live'>
									{mac && <h4>macOS</h4>}
									<dl className='provider-metrics-stats'>
										{mac && (
											<>
												<dt>GPU usage</dt>
												<dd>
													{mac.gpuUtilization == null ? (
														"Unavailable"
													) : (
														<>
															<span>{mac.gpuUtilization}%</span>
															<progress
																aria-label='GPU usage'
																value={mac.gpuUtilization}
																max={100}
															/>
														</>
													)}
												</dd>
											</>
										)}
										{relay.gpuDataSource && (
											<>
												<dt>GPU data source</dt>
												<dd>
													{relay.gpuDataSource === "unavailable"
														? "Unavailable"
														: relay.gpuDataSource}
												</dd>
											</>
										)}
										{mac && (
											<>
												<dt>System memory</dt>
												<dd>
													{memory && memory.total > 0 ? (
														<>
															<span>
																{(memoryUsed / gibibyte).toFixed(1)} /{" "}
																{(memory.total / gibibyte).toFixed(1)} GiB
															</span>
															<progress
																aria-label='System memory usage'
																value={memoryUsed}
																max={memory.total}
															/>
														</>
													) : (
														"Unavailable"
													)}
												</dd>
											</>
										)}
										{gpuMemory && (
											<>
												<dt>GPU memory</dt>
												<dd>
													<span>
														{(gpuMemory.used / gibibyte).toFixed(1)} /{" "}
														{(gpuMemory.total / gibibyte).toFixed(1)} GiB
													</span>
													<progress
														aria-label='GPU memory usage'
														value={gpuMemory.used}
														max={gpuMemory.total}
													/>
												</dd>
											</>
										)}
										{mac && (
											<>
												<dt>Chip</dt>
												<dd>{mac.chipName ?? "Unavailable"}</dd>
												<dt>Device model</dt>
												<dd>{mac.deviceModel ?? "Unavailable"}</dd>
												{mac.batteryPercent != null && (
													<>
														<dt>Battery</dt>
														<dd>{mac.batteryPercent}%</dd>
													</>
												)}
												<dt>Power source</dt>
												<dd>{mac.powerSource ?? "Unavailable"}</dd>
												<dt>Power</dt>
												<dd>
													{mac.powerWatts == null ? "Unavailable" : `${mac.powerWatts} W`}
												</dd>
												<dt>macOS version</dt>
												<dd>{mac.macosVersion ?? "Unavailable"}</dd>
												<dt>Ollama version</dt>
												<dd>{mac.ollamaVersion ?? "Unavailable"}</dd>
											</>
										)}
										<dt>Relay metrics</dt>
										<dd>
											{metrics.relay.failed ? "stale" : relay.freshness}
											{relay.receivedAt && (
												<>
													{" "}
													·{" "}
													<time dateTime={relay.receivedAt} title={relay.receivedAt}>
														{formatMetricsAge(relay.receivedAt)}
													</time>
												</>
											)}
										</dd>
										{relay.clientCommit && (
											<>
												<dt>Worker client commit</dt>
												<dd>
													<code title={relay.clientCommit}>
														{relay.clientCommit.slice(0, 12)}
													</code>
												</dd>
											</>
										)}
									</dl>
								</div>
							)}
						</div>
						<div className='provider-metrics-actions'>
							<button type='button' aria-label={`Edit ${provider.name}`} onClick={() => edit(provider)}>
								Edit
							</button>
						</div>
					</article>
				);
			})}
		</div>
	);
}
