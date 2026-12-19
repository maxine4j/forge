import { projectsSchema, type Project } from "@forge/contracts";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption } from "../dropdown.tsx";
import { useErrorState } from "../toasts/toasts.tsx";

export const ProjectSelection = ({
	api,
	value,
	change,
	disabled = false,
	required = false,
}: {
	api: IWorkspaceApi;
	value: string | null;
	change: (id: string) => void;
	disabled?: boolean;
	required?: boolean;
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
			{required ? "Project *" : "Project"}
			<Dropdown
				aria-label='Project'
				value={value ?? ""}
				disabled={disabled || !projects?.length}
				onChange={change}
				trigger={
					projects?.some((project) => project.id === value)
						? undefined
						: projects?.length === 0
							? "No projects available"
							: "Select a project"
				}
			>
				{projects?.map((project) => (
					<DropdownOption key={project.id} value={project.id}>
						{project.name}
					</DropdownOption>
				))}
			</Dropdown>
			{error && (
				<button type='button' onClick={() => retry(revision + 1)}>
					Retry loading projects
				</button>
			)}
		</label>
	);
};
