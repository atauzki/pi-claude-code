import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const MAX_SPILL_BYTES = 128_000;
// These strings and the four UTF-16 units per token mirror Pi's codemode truncateOutput.
const WARNING =
	/^Warning: truncated output \(original token count: ([1-9]\d*)\)\nTotal output lines: ([1-9]\d*)\n\n/;
const CHARS_PER_TOKEN = 4;

/** Read the full text when Pi's archived truncation block matches the spill file. */
export function readCodemodeSpill(raw: string, path: unknown): string | undefined {
	if (typeof path !== "string") return undefined;
	const filename = basename(path);
	if (!/^pi-codemode-[0-9a-f]{16}\.txt$/.test(filename) || path !== join(tmpdir(), filename)) {
		return undefined;
	}

	const footer = `\n\n[Full output: ${path} (read with offset/limit)]`;
	// A matching preview cannot retain more UTF-16 units than the file has bytes. Leave room for
	// the warning and omission marker before examining the archived text.
	if (raw.length > MAX_SPILL_BYTES + footer.length + 128 || !raw.endsWith(footer)) return undefined;
	const warning = WARNING.exec(raw);
	if (!warning) return undefined;
	const preview = raw.slice(warning[0].length, -footer.length);
	const originalTokens = Number(warning[1]);

	try {
		const entry = lstatSync(path, { bigint: true });
		if (!entry.isFile() || entry.size <= 0n || entry.size > BigInt(MAX_SPILL_BYTES))
			return undefined;
		// NONBLOCK also protects the open if a regular file is replaced by a FIFO after lstat.
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		const fd = openSync(path, flags);
		let bytes: Buffer;
		try {
			const file = fstatSync(fd, { bigint: true });
			if (
				!file.isFile() ||
				file.dev !== entry.dev ||
				file.ino !== entry.ino ||
				file.size !== entry.size
			) {
				return undefined;
			}
			bytes = Buffer.alloc(Number(file.size));
			let offset = 0;
			while (offset < bytes.length) {
				const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
				if (count === 0) return undefined;
				offset += count;
			}
			const end = fstatSync(fd, { bigint: true });
			if (end.size !== file.size || end.mtimeNs !== file.mtimeNs || end.ctimeNs !== file.ctimeNs) {
				return undefined;
			}
		} finally {
			closeSync(fd);
		}

		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		if (
			Math.ceil(text.length / CHARS_PER_TOKEN) !== originalTokens ||
			text.split("\n").length !== Number(warning[2])
		) {
			return undefined;
		}

		// The integer token budget is the difference between the two displayed token counts.
		// Use a lookahead because the output itself may contain an overlapping marker.
		for (const marker of preview.matchAll(/(?=(…([1-9]\d*) tokens truncated…))/g)) {
			const half = ((originalTokens - Number(marker[2])) * CHARS_PER_TOKEN) / 2;
			if (half <= 0) continue; // A zero-token preview has no retained text to verify.
			const headLength = marker.index;
			const tailLength = preview.length - headLength - marker[1].length;
			// Pi can retain one fewer unit at each edge to avoid cutting a surrogate pair.
			const head = half - Number(splitsSurrogatePair(text, half));
			const tail = half - Number(splitsSurrogatePair(text, text.length - half));
			if (headLength !== head || tailLength !== tail) continue;
			if (
				text.startsWith(preview.slice(0, headLength)) &&
				text.endsWith(preview.slice(-tailLength))
			) {
				return text;
			}
		}
	} catch {
		// History can outlive its temporary file or be replayed on another machine.
	}
	return undefined;
}

function splitsSurrogatePair(text: string, cut: number): boolean {
	const before = text.charCodeAt(cut - 1);
	const after = text.charCodeAt(cut);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}
