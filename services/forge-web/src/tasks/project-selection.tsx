import { projectsSchema, type Project } from "@forge/contracts";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { useErrorState } from "../toasts/toasts.tsx";

export const ProjectSelection = ({
	api,
	value,
	change,
	disabled = false,
}: {
	api: IWorkspaceApi;
	value: string | null;
	change: (id: string) => void;
	disabled?: boolean;
}) => {
	const [projects, setProjects] = useState<Project[]>();
	const [error, setError] = useErrorState();
	const [revision, retry] = useState(0);
	useEffect(() => {
		const abort = new AbortController();
		void api.read("projects", projectsSchema, "GET", undefined, abort.signal).then(
			(rows) => {
				if (!abort.signal.aborted) {
					setProjects(rows);
					setError("");
				}
			},
			() => {
				if (!abort.signal.aborted) setError("Could not load projects.");
			},
		);
		return () => abort.abort();
	}, [api, revision, setError]);
	return (
		<label>
			Project
			<select
				aria-label='Project'
				value={value ?? ""}
				disabled={disabled || !projects?.length}
				onChange={(event) => change(event.target.value)}
				required
			>
				<option value='' disabled>
					{projects?.length === 0 ? "No projects available" : "Select a project"}
				</option>
				{projects?.map((project) => (
					<option key={project.id} value={project.id}>
						{project.name}
					</option>
				))}
			</select>
			{error && (
				<button type='button' onClick={() => retry(revision + 1)}>
					Retry loading projects
				</button>
			)}
		</label>
	);
};
