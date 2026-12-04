import { useId, type Ref } from "react";

import { TicketTextPreview } from "./ticket-text-preview.tsx";

type InlineFieldProps<Element, Trigger = HTMLButtonElement> = {
	value: string;
	draft: string | undefined;
	editable: boolean;
	busy: boolean;
	trigger: Ref<Trigger>;
	input: Ref<Element>;
	change: (value: string) => void;
	save: () => void;
	discard: () => void;
};

const InlineFieldActions = ({ field, busy, discard }: { field: string; busy: boolean; discard: () => void }) => (
	<>
		<button type='submit' aria-label={`Save ${field}`} title={`Save ${field}`} disabled={busy}>
			✓
		</button>
		<button
			type='button'
			aria-label={`Discard ${field} changes`}
			title={`Discard ${field} changes`}
			disabled={busy}
			onClick={discard}
		>
			✕
		</button>
	</>
);

export const InlineTicketTitle = ({
	value,
	draft,
	editable,
	busy,
	trigger,
	input,
	change,
	save,
	discard,
	invalid,
}: InlineFieldProps<HTMLInputElement> & { invalid: boolean }) =>
	editable && draft !== undefined ? (
		<form
			className='ticket-title-editor'
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<input
				ref={input}
				aria-label='Title'
				aria-invalid={invalid || undefined}
				maxLength={120}
				value={draft}
				readOnly={busy}
				onChange={(event) => change(event.target.value)}
			/>
			<InlineFieldActions field='title' busy={busy} discard={discard} />
		</form>
	) : (
		<h3 className='ticket-title'>
			{editable ? (
				<button
					ref={trigger}
					type='button'
					aria-label={`Edit title: ${value}`}
					title='Edit title'
					disabled={busy}
					onClick={() => change(value)}
				>
					{value}
				</button>
			) : (
				value
			)}
		</h3>
	);

export const InlineTicketDescription = ({
	value,
	draft,
	editable,
	busy,
	trigger,
	input,
	change,
	save,
	discard,
	markdown,
}:
	| (InlineFieldProps<HTMLTextAreaElement, HTMLDivElement> & { markdown: true })
	| (InlineFieldProps<HTMLTextAreaElement> & { markdown?: false })) => {
	const label = useId();
	const editing = editable && draft !== undefined;
	return (
		<form
			className='ticket-description-editor'
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<fieldset className='ticket-detail-section'>
				<legend id={label}>Description</legend>
				{editing ? (
					<div className='ticket-description-edit'>
						<textarea
							ref={input}
							className='ticket-description-text'
							aria-labelledby={label}
							rows={1}
							maxLength={4000}
							value={draft}
							readOnly={busy}
							onChange={(event) => change(event.target.value)}
						/>
						<div className='ticket-description-actions'>
							<InlineFieldActions field='description' busy={busy} discard={discard} />
						</div>
					</div>
				) : markdown ? (
					<TicketTextPreview text={value || (editable ? "Add a description" : "No description")}>
						{(content) => (
							<div
								ref={editable ? trigger : undefined}
								className='ticket-plan-markdown'
								role={editable ? "group" : undefined}
								aria-label={editable ? "Edit description" : undefined}
								aria-keyshortcuts={editable ? "Enter Space" : undefined}
								tabIndex={editable && !busy ? 0 : undefined}
								onClick={(event) => {
									if (editable && !busy && !(event.target as Element).closest("a")) change(value);
								}}
								onKeyDown={(event) => {
									if (
										editable
										&& !busy
										&& event.target === event.currentTarget
										&& (event.key === "Enter" || event.key === " ")
									) {
										event.preventDefault();
										change(value);
									}
								}}
							>
								{content}
							</div>
						)}
					</TicketTextPreview>
				) : editable ? (
					<button
						ref={trigger}
						className='ticket-description-text'
						type='button'
						aria-label='Edit description'
						title='Edit description'
						disabled={busy}
						onClick={() => change(value)}
					>
						{value || "Add a description"}
					</button>
				) : (
					<p className='ticket-description-text'>{value || "No description"}</p>
				)}
			</fieldset>
		</form>
	);
};
