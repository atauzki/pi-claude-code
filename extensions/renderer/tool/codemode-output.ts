import { createHash } from "node:crypto";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { printedCalls } from "./codemode-script-order.ts";

export function codemodeOutputHash(text: string): string | undefined {
	const body = text.trimEnd();
	if (!body || body.length > 2_000_000) return undefined;
	return createHash("sha256").update(body).digest("base64url");
}

export const PREVIEW_CHARS = 16_384;
// Parse beyond the display limit so a long but complete JSON result still renders as text.
const PARSE_CHARS = 128_000;
const MAX_NESTING = 12;
const BASH_RESULT_KEYS = new Set([
	"output",
	"truncated",
	"exit_code",
	"wall_time_seconds",
	"full_output_path",
	"full_output_error",
]);

/** Fall back to the original item before formatting or hashing would rewrite a number. */
function parseOutputJson(raw: string): unknown {
	return JSON.parse(raw, (_key, value, context?: { source?: string }) => {
		if (typeof value === "number" && String(value) !== context?.source) {
			throw new RangeError("JSON number would change when rendered");
		}
		return value;
	});
}

export function formatBashOutput(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const fields = value as Record<string, unknown>;
	const { output, truncated, exit_code, wall_time_seconds, full_output_path, full_output_error } =
		fields;
	if (
		typeof output !== "string" ||
		typeof truncated !== "boolean" ||
		typeof exit_code !== "number" ||
		typeof wall_time_seconds !== "number" ||
		(full_output_path !== undefined && typeof full_output_path !== "string") ||
		(full_output_error !== undefined && typeof full_output_error !== "string") ||
		Object.keys(fields).some((key) => !BASH_RESULT_KEYS.has(key))
	) {
		return undefined;
	}
	const lines: string[] = [];
	if (exit_code !== 0) lines.push(`[exit code ${exit_code}]`);
	if (truncated) lines.push("[output truncated]");
	if (full_output_path) lines.push(`Full output: ${full_output_path}`);
	if (full_output_error) lines.push(`Full output unavailable: ${full_output_error}`);
	const stdout = output.trimEnd();
	if (stdout) lines.push(stdout);
	return lines.join("\n");
}

function formatField(label: string, value: unknown, depth: number): string {
	const text = formatValue(value, depth + 1);
	if ((value !== null && typeof value === "object") || text.includes("\n")) {
		return `${label}\n  ${text.replaceAll("\n", "\n  ")}`;
	}
	return `${label} ${text}`;
}

function formatValue(value: unknown, depth: number): string {
	if (value === null || typeof value !== "object") return String(value) || "(empty text)";
	if (depth >= MAX_NESTING) return "… (nested data omitted)";
	if (Array.isArray(value)) {
		return value.map((item) => formatField("-", item, depth)).join("\n") || "(empty list)";
	}
	const fields = value as Record<string, unknown>;
	return (
		formatBashOutput(fields) ??
		(Object.entries(fields)
			.map(([key, item]) =>
				formatField(`${key.replace(/[\r\n\t]/g, " ") || "(empty key)"}:`, item, depth),
			)
			.join("\n") ||
			"(empty object)")
	);
}

type TakeOutput = (source: string, display: string, heading?: string) => boolean;
const MOVED = Symbol("moved codemode output");

function removeToolResults(value: unknown, take: TakeOutput, depth = 0): unknown {
	if (depth >= MAX_NESTING) return value;
	if (depth > 0) {
		const raw = typeof value === "string" ? value : JSON.stringify(value);
		if (take(raw, formatValue(value, 0))) return MOVED;
	}
	if (Array.isArray(value)) {
		const items = value.map((item) => removeToolResults(item, take, depth + 1));
		const kept = items.filter((item) => item !== MOVED);
		return items.length > 0 && kept.length === 0 ? MOVED : kept;
	}
	if (
		value &&
		typeof value === "object" &&
		Object.keys(value).length === 2 &&
		"status" in value &&
		value.status === "fulfilled" &&
		"value" in value
	) {
		const inner = removeToolResults(value.value, take, depth + 1);
		return inner === MOVED ? MOVED : { status: value.status, value: inner };
	}
	return value;
}

const COMMAND_HEADING = /^(?:[-=#]{2,}\s|Command:\s)/i;

/** A raw line or a truncated JSON fragment stays text. */
function formatItem(raw: string, take?: TakeOutput, consoleBlock = false): string {
	const trimmed = raw.trim();
	let value: unknown;
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			value = parseOutputJson(trimmed);
		} catch (error) {
			if (error instanceof RangeError) return take?.(raw, raw) ? "" : raw;
			// Plain text can still be matched by its original contents.
		}
	}
	const display = formatParsedItem(raw, value, take);
	if (!consoleBlock || !display || !raw.includes("\n")) return display;
	return raw
		.split("\n")
		.map((line) => formatItem(line, take))
		.filter(Boolean)
		.join("\n");
}

function formatParsedItem(raw: string, value: unknown, take?: TakeOutput): string {
	const display = value === undefined ? raw : formatValue(value, 0);
	if (!take) return display;
	if (take(raw, display)) return "";
	if (value !== undefined) {
		const compact = JSON.stringify(value);
		if (compact !== raw && take(compact, display)) return "";
		const remaining = removeToolResults(value, take);
		return remaining === MOVED ? "" : formatValue(remaining, 0);
	}
	// Some scripts print a heading and exit code around captured shell output.
	const lines = raw.trimEnd().split("\n");
	const start = COMMAND_HEADING.test(lines[0] ?? "") ? 1 : 0;
	const hasExit = /^\s*exit(?:\s+code)?\s*[:=]?\s*-?\d+\s*$/i.test(lines.at(-1) ?? "");
	if (start || hasExit) {
		const inner = lines.slice(start, hasExit ? -1 : undefined).join("\n");
		const body = hasExit ? `${inner}\n${lines.at(-1)}` : inner;
		if (take(inner, body, start ? lines[0] : undefined)) return "";
	}
	return raw;
}

function numberedTextItems(body: string): string[] | undefined {
	const headers = [...body.matchAll(/^==> text (\d+)\/(\d+) <==(?:\n|$)/gm)];
	if (
		headers[0]?.index !== 0 ||
		headers.length < 2 ||
		headers.some((header, i) => Number(header[1]) !== i + 1 || Number(header[2]) !== headers.length)
	) {
		return undefined;
	}
	return headers.map((header, i) =>
		body.slice(header.index + header[0].length, headers[i + 1]?.index).trimEnd(),
	);
}

type HistoricalCall = { name: unknown; subject?: string };

export function codemodeOutputPreview(output: string): string {
	const preview = sanitizeToolResultText(output, PREVIEW_CHARS).trimEnd();
	return output.length > PREVIEW_CHARS ? `${preview}\n… (output truncated)` : preview;
}

// Keep print order even when asynchronous TaskCreate receipts arrive out of call order.
export function historicalCodemodeOutputs(
	raw: string,
	code: unknown,
	calls: readonly HistoricalCall[],
): { callIndex: number; output: string; sliced?: boolean }[] | undefined {
	if (raw.length > PARSE_CHARS || calls.length === 0) return;
	const items = numberedTextItems(raw) ?? (calls.length === 1 ? [raw] : []);
	if (items.length !== calls.length) return;
	const plan = printedCalls(code, calls.length);
	if (plan?.every((call, i) => call.name === calls[i]?.name)) {
		const outputs = plan.map(({ name, projection }, i) => {
			const item = items[i]!;
			// `value?.output` prints shell stdout directly, even when it happens to be JSON.
			if (projection === "stdout" || projection === "slice") return item;
			if (projection === "wrappedBash") {
				const firstBreak = item.indexOf("\n");
				if (firstBreak === -1) return undefined;
				const body = item.slice(firstBreak + 1);
				const exit = /(?:^|\n)Exit (-?\d+)$/.exec(body);
				if (!exit) return body;
				const stdout = body.slice(0, exit.index).trimEnd();
				return Number(exit[1]) === 0
					? stdout
					: [`[exit code ${exit[1]}]`, stdout].filter(Boolean).join("\n");
			}
			if (name !== "bash" && projection !== "settled") return formatItem(item);
			let value: unknown;
			try {
				value = parseOutputJson(item);
			} catch {
				return item;
			}
			if (
				projection === "settled" &&
				value &&
				typeof value === "object" &&
				"status" in value &&
				value.status === "fulfilled" &&
				"value" in value
			) {
				value = value.value;
			}
			return formatValue(value, 0);
		});
		if (outputs.some((output) => output === undefined)) return;
		return (outputs as string[]).map((output, callIndex) => ({
			callIndex,
			output: codemodeOutputPreview(output),
			...(plan[callIndex]!.projection === "slice" ? { sliced: true } : {}),
		}));
	}
	const bySubject = new Map<string, number>();
	for (const [i, { name, subject }] of calls.entries()) {
		if (name !== "TaskCreate" || !subject || bySubject.has(subject)) return;
		bySubject.set(subject, i);
	}
	const outputs = [];
	for (const item of items) {
		const subject = /^Task #\d+ created successfully: ([^\n]+)$/.exec(item.trimEnd())?.[1];
		if (!subject) return;
		const callIndex = bySubject.get(subject);
		if (callIndex === undefined) return;
		bySubject.delete(subject);
		outputs.push({ callIndex, output: codemodeOutputPreview(item) });
	}
	return outputs;
}

function formatTextItems(body: string, take?: TakeOutput): string {
	const items = numberedTextItems(body);
	if (!items) {
		if (take) {
			let offset = 0;
			let first = -1;
			let start = -1;
			let consumed = false;
			const kept: string[] = [];
			for (const line of body.split("\n")) {
				if (COMMAND_HEADING.test(line)) {
					if (start === -1) first = offset;
					else {
						const entry = formatItem(body.slice(start, offset - 1), take);
						if (entry) kept.push(entry);
						else consumed = true;
					}
					start = offset;
				}
				offset += line.length + 1;
			}
			if (start !== first) {
				const last = formatItem(body.slice(start), take);
				if (last) kept.push(last);
				if (consumed || !last) {
					const preamble = body.slice(0, Math.max(0, first - 1));
					if (preamble) kept.unshift(preamble);
					return kept.join("\n");
				}
			}
		}
		return formatItem(body, take);
	}
	return items
		.map((item) => formatItem(item, take))
		.filter(Boolean)
		.join("\n\n");
}

export function codemodeScriptError(raw: string): RegExpMatchArray | undefined {
	return [...raw.matchAll(/^Script error:\n/gm)].at(-1);
}

export function formatCodemodeScriptOutput(
	raw: string,
	failed: boolean,
	take?: TakeOutput,
): string {
	if (raw.length > PARSE_CHARS) return `${sanitizeToolResultText(raw, PREVIEW_CHARS).trimEnd()}…`;
	const error = failed ? codemodeScriptError(raw) : undefined;
	const output = error ? raw.slice(0, error.index).trimEnd() : raw;
	// Match the first opener even without a closer, so malformed output is scanned only once.
	const log = /^<console_output>\n(?:([\s\S]*?)^<\/console_output>$)?/m.exec(output);
	const sections: string[] = [];
	if (log?.[1] !== undefined) {
		sections.push(formatTextItems(output.slice(0, log.index).trimEnd(), take));
		const keptLogs = formatItem(log[1].trimEnd(), take, true);
		if (keptLogs) sections.push(`Console:\n${keptLogs}`);
		sections.push(output.slice(log.index + log[0].length).trimStart());
	} else {
		sections.push(formatTextItems(output, take));
	}
	if (error) sections.push(raw.slice(error.index));
	const text = sections.filter(Boolean).join("\n\n");
	const preview = sanitizeToolResultText(text, PREVIEW_CHARS).trim();
	return text.length > PREVIEW_CHARS ? `${preview}…` : preview;
}
