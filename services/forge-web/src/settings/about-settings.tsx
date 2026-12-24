import { aboutSettingsSchema, type AboutSettings } from "@forge/contracts/settings";
import { useEffect, useState } from "react";

import { ResourcePoller } from "../api/resource-poller.ts";
import type { IWorkspaceApi } from "../api/workspace-api.ts";

type Build = Pick<AboutSettings["backend"], "commitSha" | "packageVersion">;
declare const __FORGE_FRONTEND_BUILD__: Build;

function Commit({ sha, reference }: { sha: string | null; reference?: string | null }) {
	const differs = Boolean(sha && reference && sha !== reference);
	return (
		<span className={differs ? "about-build-mismatch" : undefined}>
			<code>{sha ?? "Unknown"}</code>
			{differs && <> · Differs from backend</>}
		</span>
	);
}

function Identity({ build, reference }: { build: Build; reference?: string | null }) {
	return (
		<dl>
			<dt>Package version</dt>
			<dd>{build.packageVersion ?? "Unknown"}</dd>
			<dt>Commit SHA</dt>
			<dd>
				<Commit sha={build.commitSha} reference={reference} />
			</dd>
		</dl>
	);
}

export function AboutSettingsPanel({ api }: { api: IWorkspaceApi }) {
	const [about, setAbout] = useState<AboutSettings | "unavailable" | null>(null);
	useEffect(() => {
		const poller = new ResourcePoller(
			(signal) => api.read("settings/about", aboutSettingsSchema, "GET", undefined, signal),
			setAbout,
			() => setAbout("unavailable"),
			{ interval: 30_000 },
		);
		poller.refresh();
		return () => poller.stop();
	}, [api]);
	const data = about === "unavailable" ? null : about;
	const reference = data?.backend.commitSha;
	return (
		<div className='forge-settings forge-settings-wide about-settings'>
			<section aria-labelledby='about-frontend'>
				<h3 id='about-frontend'>Forge frontend</h3>
				<Identity build={__FORGE_FRONTEND_BUILD__} reference={reference} />
			</section>
			{about === null && <p role='status'>Loading backend and relay build information…</p>}
			{about === "unavailable" && <p role='status'>Backend and relay build information unavailable.</p>}
			{data && (
				<>
					<section aria-labelledby='about-backend'>
						<h3 id='about-backend'>Forge backend</h3>
						<Identity build={data.backend} />
						<p>
							Pinned Codex CLI version <code>{data.backend.codexCliVersion ?? "Unknown"}</code>
						</p>
					</section>
					<section aria-labelledby='about-relay'>
						<h3 id='about-relay'>Ollama relay</h3>
						{data.relay.status === "unconfigured" && <p>Relay is unconfigured.</p>}
						{data.relay.status === "unavailable" && <p>Relay is unavailable.</p>}
						{data.relay.status === "connected" && (
							<>
								<Identity
									build={data.relay.build ?? { commitSha: null, packageVersion: null }}
									reference={reference}
								/>
								<h4>Connected clients</h4>
								{data.relay.clients.length === 0 ? (
									<p>No connected clients.</p>
								) : (
									<dl>
										{data.relay.clients.map(({ workerId, commitSha }) => (
											<div key={workerId}>
												<dt>{workerId}</dt>
												<dd>
													<Commit sha={commitSha} reference={reference} />
												</dd>
											</div>
										))}
									</dl>
								)}
							</>
						)}
					</section>
				</>
			)}
		</div>
	);
}
