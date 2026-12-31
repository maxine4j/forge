import type { AgentItem, AgentViewMetadata } from "@forge/contracts/agents";
import { expect, type Locator, type Page } from "@playwright/test";

const headers = ["Result", "Command", "Pipe", "Guide", "Ticket", "Reference", "Destination", "Safety"];
const cells = [
	"**Passed**",
	"`TASK-3`",
	"left \\| right",
	"[Docs](/settings)",
	"TASK-2",
	"[TASK-4](/settings)",
	"[Unsafe link](javascript:alert%281%29)",
	"<input> ![Blocked image](/blocked.png)",
];
const malformed = "| Mismatched header | Extra column |\n| --- |\n| Stays as text |";
const fenced = "| Fenced header |\n| --- |\n| Fenced example |";
const incompleteText = "Verification results\n\n| Result | Command |";
const longDescription = "A longer description with enough words to wrap across several lines in the chat panel.";
const longIdentifier = "verylongunbrokenidentifier".repeat(4);
const completedText = [
	"Verification results",
	`| ${headers.join(" | ")} |\n| ${headers.map(() => "---").join(" | ")} |\n| ${cells.join(" | ")} |`,
	`| Item | Description |\n| --- | --- |\n| Example | ${longDescription} |`,
	`| Name | Identifier | State |\n| --- | --- | --- |\n| Example | \`${longIdentifier}\` | Ready |`,
	"https://example.test/plain",
	`\`\`\`markdown\n${fenced}\n\`\`\``,
	malformed,
].join("\n\n");

export async function serveChatTableUpdates(page: Page, metadata: AgentViewMetadata, otherItems: AgentItem[] = []) {
	const id = metadata.thread.id;
	const cursor = (revision: number) => `1:${id}:1:${revision}`;
	const incomplete: AgentItem = { id: "table-reply", role: "assistant", text: incompleteText, status: "running" };
	const complete: AgentItem = { ...incomplete, text: completedText, status: "completed", finalAnswer: true };
	const settled: AgentViewMetadata = { ...metadata, thread: { ...metadata.thread, status: "idle" } };
	let finished = false;
	let reopened = false;
	await page.route(`**/api/agents/${id}/events`, (route) => route.abort());
	await page.route(
		(url) => url.pathname === `/api/agents/${id}/updates`,
		(route) => {
			const base = new URL(route.request().url()).searchParams.get("cursor");
			if (base === null) {
				return route.fulfill({
					json: {
						kind: "snapshot",
						cursor: cursor(reopened ? 1 : 0),
						view: {
							...(reopened ? settled : metadata),
							items: [reopened ? complete : incomplete, ...otherItems],
						},
					},
				});
			}
			const completing = finished && base === cursor(0);
			return route.fulfill({
				json: {
					kind: "delta",
					base,
					cursor: completing ? cursor(1) : base,
					metadata: finished ? settled : metadata,
					removed: [],
					upserts: completing ? [{ index: 0, item: complete }] : [],
				},
			});
		},
	);
	return {
		complete: async (transcript: Locator) => {
			await expect(transcript.getByText("| Result | Command |", { exact: true })).toBeVisible({
				timeout: 15_000,
			});
			await expect(transcript.getByText("Verification results", { exact: true })).toBeVisible();
			await expect(transcript.getByRole("table").filter({ hasText: "Command" })).toHaveCount(0);
			finished = true;
			await expect(transcript.getByRole("columnheader", { name: "Command", exact: true })).toBeVisible({
				timeout: 15_000,
			});
		},
		reload: async () => {
			reopened = true;
			await page.reload();
		},
	};
}

export async function expectChatTable(page: Page, chat: Locator, { wideTableScrolls = true } = {}) {
	const transcript = chat.getByLabel("Conversation history", { exact: true });
	const reply = transcript.getByRole("article", { name: "Codex" }).filter({ hasText: "Verification results" });
	const regions = reply.getByRole("region", { name: "Markdown table" });
	const region = regions.filter({ has: page.getByRole("columnheader", { name: "Command", exact: true }) });
	const table = region.getByRole("table");
	await expect(reply.getByRole("table")).toHaveCount(3);
	await expect(table.locator("thead > tr > th")).toHaveText(headers);
	await expect(table.locator("tbody > tr > td")).toHaveText([
		"Passed",
		"TASK-3",
		"left | right",
		"Docs",
		"TASK-2",
		"TASK-4",
		"Unsafe link",
		"",
	]);
	await expect(table.locator("td > strong")).toHaveText("Passed");
	await expect(table.locator("td > code")).toHaveText("TASK-3");
	await expect(table.getByRole("link", { name: "Docs" })).toHaveAttribute("href", "/settings");
	await expect(table.getByRole("link", { name: "TASK-2" })).toHaveAttribute("href", /[?&]ticket=TASK-2&tab=details/);
	await expect(table.getByRole("link", { name: "TASK-4" })).toHaveAttribute("href", "/settings");
	await expect(reply.locator("a")).toHaveText(["Docs", "TASK-2", "TASK-4", "Unsafe link"]);
	await expect(table.getByText("Unsafe link")).toHaveAttribute("href", "");
	await expect(reply.getByText("https://example.test/plain", { exact: true })).toBeVisible();
	await expect(reply.locator("pre > code")).toHaveText(fenced, { useInnerText: true });
	await expect(reply.getByText(malformed)).toBeVisible();
	await expect(reply.locator("input, img")).toHaveCount(0);

	for (const content of [longDescription, longIdentifier]) {
		const cell = reply.getByRole("cell", { name: content, exact: true });
		const wrappingRegion = regions.filter({ has: page.getByRole("cell", { name: content, exact: true }) });
		expect(await wrappingRegion.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
		expect(
			await cell.evaluate((element) => {
				const range = document.createRange();
				range.selectNodeContents(element.querySelector("code") ?? element);
				return range.getClientRects().length;
			}),
		).toBeGreaterThan(1);
	}

	await expect(region).toHaveAttribute("tabindex", "0");
	await region.focus();
	await expect(region).toBeFocused();
	const overflow = await region.evaluate((element) => element.scrollWidth - element.clientWidth);
	if (wideTableScrolls) {
		expect(overflow).toBeGreaterThan(0);
		await region.press("ArrowRight");
		await expect.poll(() => region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
	} else {
		expect(overflow).toBe(0);
	}
	expect(await transcript.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
	expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(
		0,
	);
	const composer = chat.getByRole("textbox", { name: "Message", exact: true });
	await expect(composer).toBeInViewport();
	await composer.focus();
	await expect(composer).toBeFocused();
	await composer.fill("Draft after the table");
	await expect(composer).toHaveValue("Draft after the table");
}
