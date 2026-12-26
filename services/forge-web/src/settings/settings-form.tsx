import { billingCurrencies, forgeSettingsSchema, type ForgeSettings } from "@forge/contracts/settings";
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption } from "../dropdown.tsx";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import { settingsPath } from "../navigation/routes.ts";
import { useErrorState } from "../toasts/toasts.tsx";

const sectionFields = {
	costs: ["localCurrency", "monthlyPlanLocal"],
	agents: ["planningInstructions", "implementationInstructions", "reviewInstructions"],
	git: ["gitName", "gitEmail"],
	ci: ["ciProvider"],
} as const;

type SettingsSection = keyof typeof sectionFields;

const validationMessages: Record<SettingsSection, string> = {
	git: "Provide a valid Git name and email, or leave both blank.",
	costs: "Check the currency and monthly plan price.",
	agents: "Check the ticket agent instruction lengths.",
	ci: "Enter a GitHub repository as owner/repository.",
};

const currencyFlags: Partial<Record<ForgeSettings["localCurrency"], string>> = {
	AUD: "🇦🇺",
	USD: "🇺🇸",
	EUR: "🇪🇺",
	GBP: "🇬🇧",
	CAD: "🇨🇦",
	NZD: "🇳🇿",
	JPY: "🇯🇵",
	CHF: "🇨🇭",
	CNY: "🇨🇳",
	HKD: "🇭🇰",
	SGD: "🇸🇬",
	INR: "🇮🇳",
	BRL: "🇧🇷",
	MXN: "🇲🇽",
	ZAR: "🇿🇦",
	KRW: "🇰🇷",
	SEK: "🇸🇪",
	NOK: "🇳🇴",
	DKK: "🇩🇰",
	PLN: "🇵🇱",
	CZK: "🇨🇿",
	HUF: "🇭🇺",
	RON: "🇷🇴",
	TRY: "🇹🇷",
	IDR: "🇮🇩",
	ILS: "🇮🇱",
	MYR: "🇲🇾",
	PHP: "🇵🇭",
	THB: "🇹🇭",
	ISK: "🇮🇸",
};

export const ForgeSettingsForm = ({
	api,
	defaultsSaved,
	githubAccount,
	section,
}: {
	api: IWorkspaceApi;
	defaultsSaved: () => void;
	githubAccount?: string | undefined;
	section: SettingsSection | undefined;
}) => {
	const [settings, setSettings] = useState<ForgeSettings>();
	const [edits, setEdits] = useState<Partial<ForgeSettings>>({});
	const [loadAttempt, setLoadAttempt] = useState(0);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useErrorState();
	const [saved, setSaved] = useState<SettingsSection>();
	const needsSettings = !!section && !settings;

	useEffect(() => {
		if (!needsSettings) return;
		let active = true;
		void api.read("settings", forgeSettingsSchema).then(
			(settings) => {
				if (active) setSettings(settings);
			},
			() => {
				if (active) setError("Could not load Forge settings.");
			},
		);
		return () => {
			active = false;
		};
	}, [api, loadAttempt, needsSettings, setError]);

	if (!section) return null;
	const draft = settings && { ...settings, ...edits };

	const change = <Field extends keyof ForgeSettings>(field: Field, value: ForgeSettings[Field]) => {
		setEdits((current) => ({ ...current, [field]: value }));
		setError("");
		setSaved(undefined);
	};

	const save = async (event: FormEvent) => {
		event.preventDefault();
		if (saving || !draft) return;
		setSaved(undefined);
		const fields: readonly (keyof ForgeSettings)[] = sectionFields[section];
		const parsed = forgeSettingsSchema.safeParse({
			...settings,
			...Object.fromEntries(fields.map((field) => [field, draft[field]])),
		});
		if (!parsed.success) {
			setError(validationMessages[section]);
			return;
		}
		setError("");
		setSaving(true);
		try {
			setSettings(await api.read("settings", forgeSettingsSchema, "PUT", parsed.data));
			setEdits((current) => {
				const remaining = { ...current };
				for (const field of fields) delete remaining[field];
				return remaining;
			});
			defaultsSaved();
			setSaved(section);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "Could not save Forge settings.");
		} finally {
			setSaving(false);
		}
	};

	const actions = (
		<div className='forge-settings-actions'>
			<button className='primary' type='submit' disabled={saving}>
				{saving ? "Saving…" : "Save settings"}
			</button>
			{saved === section && <p role='status'>Settings saved.</p>}
		</div>
	);
	const fullWidth = section === "agents" || section === "git";
	return (
		<div className={fullWidth ? "forge-settings forge-settings-wide" : "forge-settings"}>
			{draft ? (
				<form onSubmit={(event) => void save(event)}>
					{section === "costs" && (
						<fieldset disabled={saving}>
							<legend>Cost tracking</legend>
							<div className='forge-settings-fields'>
								<label>
									Local currency
									<Dropdown
										aria-label='Local currency'
										className='forge-currency-select'
										value={draft.localCurrency}
										onChange={(value) => {
											const currency = billingCurrencies.find((currency) => currency === value);
											if (currency) change("localCurrency", currency);
										}}
									>
										{billingCurrencies.map((currency) => (
											<DropdownOption
												key={currency}
												value={currency}
												matchingLabel={currency}
												icon={currencyFlags[currency]}
											>
												{currency}
											</DropdownOption>
										))}
									</Dropdown>
								</label>
								<label>
									Monthly plan price
									<input
										type='number'
										min='0'
										step='any'
										required
										value={draft.monthlyPlanLocal}
										onChange={(event) => change("monthlyPlanLocal", event.target.valueAsNumber)}
									/>
								</label>
							</div>
							<p>Applies to future turns. Historical costs keep their saved prices and exchange rates.</p>
						</fieldset>
					)}
					{section === "agents" && (
						<fieldset disabled={saving}>
							<legend>Ticket agents</legend>
							<p>Instructions apply when a planning, implementation, or review conversation starts.</p>
							<label>
								Planning instructions
								<textarea
									maxLength={4000}
									value={draft.planningInstructions}
									onChange={(event) => change("planningInstructions", event.target.value)}
								/>
							</label>
							<label>
								Implementation instructions
								<textarea
									maxLength={4000}
									value={draft.implementationInstructions}
									onChange={(event) => change("implementationInstructions", event.target.value)}
								/>
							</label>
							<label>
								Review agent instructions
								<textarea
									maxLength={4000}
									value={draft.reviewInstructions}
									onChange={(event) => change("reviewInstructions", event.target.value)}
								/>
							</label>
							{actions}
						</fieldset>
					)}
					{section === "git" && (
						<fieldset disabled={saving}>
							<legend>Git identity</legend>
							<p>Applies to commits across the Forge container. Leave both fields blank to clear it.</p>
							<div className='forge-settings-fields'>
								<label>
									Git name
									<input
										maxLength={120}
										value={draft.gitName}
										onChange={(event) => change("gitName", event.target.value)}
									/>
								</label>
								<label>
									Git email
									<input
										inputMode='email'
										maxLength={254}
										value={draft.gitEmail}
										onChange={(event) => change("gitEmail", event.target.value)}
									/>
								</label>
							</div>
							{actions}
						</fieldset>
					)}
					{section === "ci" && (
						<fieldset disabled={saving}>
							<legend>CI provider</legend>
							<label>
								Provider
								<Dropdown
									aria-label='CI provider'
									value={draft.ciProvider.kind}
									onChange={(kind) =>
										change(
											"ciProvider",
											kind === "github-actions"
												? {
														kind,
														repository:
															settings?.ciProvider.kind === kind
																? settings.ciProvider.repository
																: "",
													}
												: { kind: "local-act" },
										)
									}
								>
									<DropdownOption value='local-act'>Local (act)</DropdownOption>
									<DropdownOption value='github-actions'>GitHub Actions</DropdownOption>
								</Dropdown>
							</label>
							{draft.ciProvider.kind === "github-actions" && (
								<>
									<p>
										GitHub Actions submissions check repository access. Remote execution is pending.
									</p>
									<label>
										GitHub repository
										<input
											placeholder='owner/repository'
											value={draft.ciProvider.repository}
											onChange={(event) =>
												change("ciProvider", {
													kind: "github-actions",
													repository: event.target.value,
												})
											}
										/>
									</label>
									<p>
										Use a private repository to keep pushed source private. A public repository
										makes pushed source public. The linked GitHub account needs permission to push
										and read GitHub Actions.
									</p>
									<p>
										{githubAccount
											? `Forge is linked to GitHub as ${githubAccount}.`
											: "Link a GitHub account to use GitHub Actions."}{" "}
										<Link to={`${settingsPath}?view=git`}>Manage GitHub account</Link>
									</p>
								</>
							)}
						</fieldset>
					)}
					{!fullWidth && actions}
				</form>
			) : (
				<>
					{error ? (
						<button
							type='button'
							onClick={() => {
								setError("");
								setLoadAttempt((value) => value + 1);
							}}
						>
							Retry loading settings
						</button>
					) : (
						<PanelSkeleton label='Loading settings' />
					)}
				</>
			)}
		</div>
	);
};
