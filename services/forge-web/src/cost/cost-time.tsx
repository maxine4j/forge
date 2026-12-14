const relative = new Intl.RelativeTimeFormat("en", { numeric: "always" });

export function CostTime({ value, now }: { value: string; now: number }) {
	const delta = Date.parse(value) - now;
	const minutes = Math.abs(delta) / 60_000;
	const direction = Math.sign(delta);
	const label =
		minutes < 1
			? "just now"
			: minutes < 60
				? relative.format(direction * Math.floor(minutes), "minute")
				: minutes < 1440
					? relative.format(direction * Math.floor(minutes / 60), "hour")
					: relative.format(direction * Math.floor(minutes / 1440), "day");
	return (
		<time dateTime={value} title={value}>
			{label}
		</time>
	);
}
