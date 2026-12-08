import { describe, expect, it } from "vitest";

import { formatDuration } from "./agent-performance.tsx";

describe("formatDuration", () => {
	it("formats sub-second durations with two decimals", () => {
		expect(formatDuration(500)).toBe("0.50 s");
		expect(formatDuration(0)).toBe("0.00 s");
		expect(formatDuration(999)).toBe("1.00 s");
	});
	it("omits leading zero units and keeps two-decimal seconds", () => {
		expect(formatDuration(5_000)).toBe("5.00s");
		expect(formatDuration(494_400)).toBe("8m 14.40s");
		expect(formatDuration(93_784_500)).toBe("1d 2h 3m 4.50s");
		expect(formatDuration(90_061_234)).toBe("1d 1h 1m 1.23s");
	});
	it("reports unavailable durations", () => {
		expect(formatDuration(undefined)).toBe("Unavailable");
		expect(formatDuration(-1)).toBe("Unavailable");
		expect(formatDuration(Number.NaN)).toBe("Unavailable");
	});
});
