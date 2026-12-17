const maxFiles = 100;
const maxPatchLines = 1000;
const maxPatchBytes = 256 * 1024;

export class DiffSectionBudget {
	private files = 0;
	private lines = 0;
	private bytes = 0;

	takeFile(): boolean {
		if (this.files === maxFiles) return false;
		this.files++;
		return true;
	}

	/** Keep whole lines, counting their UTF-8 bytes and any newline terminators. */
	takePatch(patch: string): { text: string; truncated: boolean } {
		let end = 0;
		while (end < patch.length && this.lines < maxPatchLines) {
			const newline = patch.indexOf("\n", end);
			const next = newline === -1 ? patch.length : newline + 1;
			const bytes = Buffer.byteLength(patch.slice(end, next));
			if (this.bytes + bytes > maxPatchBytes) break;
			this.lines++;
			this.bytes += bytes;
			end = next;
		}
		return { text: patch.slice(0, end), truncated: end < patch.length };
	}

	formatRawPatch(patch: string): string {
		// Raw consumers can split on LF without getting a 1001st empty segment.
		return this.lines === maxPatchLines && patch.endsWith("\n") ? patch.slice(0, -1) : patch;
	}
}
