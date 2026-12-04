/**
 * codemode 的结果渲染：折叠态把子调用摊成工具组那样的树，最后一行用 └ 收尾。
 *
 * 数据来自 `result.details.calls`（CodemodeNestedCall[]，partial 更新里也有），所以运行中就能
 * 看到子调用进度。两个坑：
 *
 * - 子调用不会单独成行：pi 会跳过带 `parentToolCallId` 的 tool_execution_start，进度只能在这里显示。
 * - 输出以 "Script completed\nWall time …\nOutput:\n" 开头（pi 原生也切掉），行数统计与展开正文都得去掉它，
 *   否则折叠摘要会多算 3 行。
 */
import { highlightCode } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { config } from "../../config/config.ts";
import { stripAnsi } from "../../utils/ansi-text.ts";
import { oneLine } from "../../utils/format.ts";
import { toolLoadingIcon } from "../../utils/tool-loading-icon.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { expandedLineLimit } from "../transcript-scope.ts";
import type { CodemodeCallIo } from "./codemode-io.ts";
import {
	codemodeOutputHash,
	codemodeOutputPreview,
	codemodeScriptError,
	formatCodemodeScriptOutput,
	historicalCodemodeOutputs,
} from "./codemode-output.ts";
import { readCodemodeSpill } from "./codemode-spill.ts";
import { mcpToolTitle } from "./mcp-title.ts";
import {
	humanizeToolLabel,
	renderToolSummary,
	showMoreHintText,
	type ToolCallSummary,
	toolCallSummary,
} from "./names.ts";
import { formatToolDuration, headTruncateToWidth, toolViewportWidth } from "./result.ts";
import { formatToolInputArgs } from "./tool-io.ts";

export const CODEMODE_TOOL_NAME = "codemode";

/** 折叠态最多列几条子调用（与 pi 原生一致，更早的折叠成一行）。 */
const COLLAPSED_CALL_LIMIT = 8;
/** 折叠态正文缩进：1 格，让 ├/└ 落在标题行勾号（" ✓"）的正下方。 */
const INDENT = " ";

/** 脚本结果头；只有整块正文恰好等于它时才算头。 */
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

export type CodemodeNestedCall = {
	id?: unknown;
	name?: unknown;
	/** 紧凑 JSON；过长时 pi 会截断，截断后 JSON.parse 会失败。 */
	args?: unknown;
	status?: unknown;
	durationMs?: unknown;
	error?: unknown;
	cost?: unknown;
};

export function codemodeCalls(result: any): CodemodeNestedCall[] {
	const calls = result?.details?.calls;
	return Array.isArray(calls) ? calls : [];
}

/** 内容块由 Pi 按结果快照替换，折叠态重绘时复用已格式化的正文。 */
const scriptOutputCache = new WeakMap<unknown[], string>();

type OutputReceiver = (source: string, display: string, heading?: string) => boolean;

export function codemodeOutputText(result: any, receive?: OutputReceiver): string {
	const content = result?.content;
	if (!Array.isArray(content)) return "";
	const cached = receive ? undefined : scriptOutputCache.get(content);
	if (cached !== undefined) return cached;
	const { header, raw } = scriptOutputPayload(content);
	const output = formatCodemodeScriptOutput(
		raw,
		Boolean(header?.startsWith("Script failed")),
		receive,
	);
	if (!receive) scriptOutputCache.set(content, output);
	return output;
}

function scriptOutputPayload(content: any[]): { header?: string; raw: string } {
	const blocks = content
		.filter((item) => item?.type === "text")
		.map((item) => String(item?.text ?? ""));
	const header = blocks[0] && SCRIPT_HEADER.test(blocks[0]) ? blocks.shift() : undefined;
	return { header, raw: blocks.join("\n") };
}

export function codemodeOutputLineCount(result: any): number {
	const text = codemodeOutputText(result).replace(/\n+$/, "");
	return text ? text.split("\n").length : 0;
}

/** 汇总行片段（按重要度先后排列，渲染时从尾部丢以适配宽度）。 */
export function codemodeSummaryParts(
	calls: readonly CodemodeNestedCall[],
	outputLines: number,
	running: boolean,
): string[] {
	const total = calls.length;
	const failed = calls.filter((call) => call?.status === "error").length;
	const runningCount = calls.filter((call) => !call?.status || call?.status === "running").length;
	const parts: string[] = [];
	if (running) {
		if (runningCount)
			parts.push(`${runningCount} ${runningCount === 1 ? "call" : "calls"} running`);
		const done = total - runningCount;
		if (done) parts.push(`${done} done`);
		if (failed) parts.push(`${failed} failed`);
		return parts.length ? parts : ["running…"];
	}
	if (total) parts.push(`${total} ${total === 1 ? "call" : "calls"}`);
	if (failed) parts.push(`${failed} failed`);
	if (outputLines) parts.push(`${outputLines} ${outputLines === 1 ? "line" : "lines"} output`);
	return parts.length ? parts : ["Done"];
}

/** 宽度不够时从尾部丢片段（先丢输出行数，再丢条数），不断词。 */
function fitSummaryParts(parts: readonly string[], width: number): string {
	const kept = [...parts];
	while (kept.length > 1 && visibleWidth(kept.join(" · ")) > width) kept.pop();
	const text = kept.join(" · ");
	return visibleWidth(text) <= width ? text : headTruncateToWidth(text, width);
}

/**
 * 没有子调用时的脚本行：语句逐行用 │ 树线列出，行数跟 expandedInputMaxLines。
 * 超出的收成一行 `… N more lines`。注释、空行和 `// @options` 不占行。
 */
export function codemodeCodeLines(
	code: unknown,
	fg: (color: string, text: string) => string,
	rowWidth: number,
): string[] {
	if (typeof code !== "string" || !code.trim()) return [];
	const statements: string[] = [];
	let skippingBlock = false;
	for (const raw of code.split("\n")) {
		const line = raw.trim();
		if (skippingBlock) {
			if (line.includes("*/")) skippingBlock = false;
			continue;
		}
		if (line.startsWith("/*")) {
			if (!line.includes("*/")) skippingBlock = true;
			continue;
		}
		if (!line || line.startsWith("//") || line.startsWith("*")) continue;
		const text = oneLine(line);
		if (text) statements.push(text);
	}
	if (statements.length === 0) return [];
	const limit = Math.max(1, expandedLineLimit(config.expandedInputMaxLines));
	const visible = statements.slice(0, limit);
	const rail = `${INDENT}${fg("dim", "│")} `;
	const lines = visible.map((statement) =>
		truncateToWidth(`${rail}${highlightCodeSummary(statement)}`, rowWidth, ""),
	);
	const hidden = statements.length - visible.length;
	if (hidden > 0) {
		lines.push(
			truncateToWidth(
				`${rail}${fg("dim", `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`)}`,
				rowWidth,
				"",
			),
		);
	}
	return lines;
}

/** 将单行摘要放进函数体，让 return 等语句按 JavaScript 着色。 */
export function highlightCodeSummary(summary: string): string {
	try {
		const [, colored] = highlightCode(`() => {\n${summary}\n}`, "javascript");
		return colored && stripAnsi(colored) === summary ? colored : summary;
	} catch {
		return summary;
	}
}

/** 与 pi 原生一致：不到 1 分显示两位有效数字。 */
function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

/** 单次子调用的耗时/费用（纯文本，着色由调用方决定）。 */
function callMeta(call: CodemodeNestedCall): string[] {
	const out: string[] = [];
	const duration = call?.durationMs;
	if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
		out.push(formatToolDuration(duration));
	}
	const cost = call?.cost;
	if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) out.push(formatCost(cost));
	return out;
}

/** 截断的紧凑 JSON 里能恢复出的对象；complete 标记是否原本就完整。 */
type ParsedCallArgs = { args: Record<string, unknown>; complete: boolean };

/** 截断串尾部补闭合符号的候选：先试收字符串，再收数组与对象。 */
const REPAIR_CLOSERS = ['"}', '"}]}', '"}}', "}", "]}"];

/**
 * 子调用参数：先直接解析；pi 从尾部截断过（超 200 字符）的串再补救一次——
 * 逐字回退补上缺少的闭合符号，取最长能解析出的对象。截断保留的是开头字段，
 * path/command/pattern 这类先出现的取得到；被切掉的尾部值本就无从恢复。
 */
function parseCallArgs(raw: string): ParsedCallArgs | undefined {
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return { args: parsed, complete: true };
		}
		return undefined;
	} catch {
		// 截断串：走补救
	}
	const body = raw.endsWith("...") ? raw.slice(0, -3) : raw;
	if (!body.startsWith("{")) return undefined;
	for (let end = body.length; end > 0; end--) {
		for (const closer of REPAIR_CLOSERS) {
			try {
				const parsed = JSON.parse(body.slice(0, end) + closer);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				// 空对象等于没恢复出字段，再短也只会更空
				if (Object.keys(parsed).length === 0) return undefined;
				return { args: parsed, complete: false };
			} catch {
				// 试下一个闭合符号 / 下一个长度
			}
		}
	}
	return undefined;
}

/** 子调用参数：能解析就复用字段链摘要，认不出（截断后也不成形）就贴原文。 */
function callSummary(call: CodemodeNestedCall): ToolCallSummary {
	const name = String(call?.name ?? "tool");
	const title = mcpToolTitle({ toolName: name }) ?? humanizeToolLabel(name);
	const raw = typeof call?.args === "string" ? call.args : "";
	if (!raw) return { main: title, detail: "" };
	const parsed = parseCallArgs(raw);
	if (parsed) {
		const summary = toolCallSummary(name, parsed.args, { title, variant: "default" });
		// 截断串只恢复出部分字段：字段链认出来了才用（payload 是字段链挑出的值，
		// path/main 的兜底标题不算）；认不出仍旧贴原文，免得把不完整的 JSON 当成完整入参摊开。
		const recognized = summary.payload !== undefined || summary.path !== undefined;
		// 完全还原的入参：标题与载荷分色后的 summary 直接用；恢复了字段的也用结构化
		// 结果（字段链认出的值比截断原文更可读）。认不出的才退回贴原文。
		if (parsed.complete || recognized) return summary;
	}
	return { main: title, detail: "", payload: raw };
}

function statusIcon(status: unknown, theme: any): string {
	switch (status) {
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
		default:
			// 运行中：帧在 render() 内取，动画定时器只负责 requestRender
			return theme.fg("dim", toolLoadingIcon());
	}
}

function callRow(call: CodemodeNestedCall, theme: any, rowWidth: number): string {
	const fg = theme.fg.bind(theme);
	const prefix = `${INDENT}${fg("dim", "├")} ${statusIcon(call?.status, theme)} `;
	// detail（read 的 offset/limit 等）与工具组行一样接在标题后
	const summary = callSummary(call);
	const detail = fg("dim", summary.detail);
	const suffix = callMeta(call)
		.map((text) => ` ${fg("dim", text)}`)
		.join("");
	const mainWidth = Math.max(
		0,
		rowWidth - visibleWidth(prefix) - visibleWidth(detail) - visibleWidth(suffix),
	);
	const row = `${prefix}${renderToolSummary(summary, mainWidth, fg)}${detail}${suffix}`;
	return truncateToWidth(row, rowWidth, "");
}

/**
 * 折叠态（含运行中的 partial 更新）的行：子调用全用 ├，最后一行用 └ 收汇总，
 * 与工具组的树一致。
 */
export function codemodeCollapsedLines(options: {
	result: any;
	theme: any;
	running: boolean;
	isError: boolean;
	width: number;
	/** 鼠标悬停整卡时展开提示用 text 色，与其它折叠卡一致。 */
	hovered?: boolean;
	/** 脚本源码；没有子调用时用来补一行 `code:` 摘要。 */
	code?: unknown;
}): string[] {
	const { result, theme, running, isError } = options;
	const fg = theme.fg.bind(theme);
	const calls = codemodeCalls(result);
	const rowWidth = toolViewportWidth(options.width);
	const shown = calls.slice(-COLLAPSED_CALL_LIMIT);
	const lines: string[] = [];
	// 没有子调用时脚本本身是唯一线索：逐行用 │ 树线列出，行数跟 expandedInputMaxLines，
	// 汇总行仍用 └ 收尾。
	if (shown.length === 0) {
		lines.push(...codemodeCodeLines(options.code, fg, rowWidth));
	}
	if (shown.length < calls.length) {
		const hidden = calls.length - shown.length;
		lines.push(
			truncateToWidth(
				`${INDENT}${fg("dim", "├")} ${fg("dim", `… ${hidden} earlier ${hidden === 1 ? "call" : "calls"}`)}`,
				rowWidth,
				"",
			),
		);
	}
	for (const call of shown) lines.push(callRow(call, theme, rowWidth));

	const summary = codemodeSummaryParts(calls, codemodeOutputLineCount(result), running);
	// 上面已有行（子调用或代码摘要）时用 └ 收尾，否则不画衔接符
	const prefix = lines.length > 0 ? `${INDENT}${fg("dim", "└")} ` : INDENT;
	// 圆点保持 dim；hover 只高亮可点击文字。
	const hint = running
		? ""
		: ` ${fg("dim", "·")} ${fg(options.hovered ? "text" : "dim", showMoreHintText())}`;
	const bodyWidth = Math.max(1, rowWidth - visibleWidth(prefix) - visibleWidth(hint));
	const body = fg(isError ? "error" : "muted", fitSummaryParts(summary, bodyWidth));
	lines.push(truncateToWidth(`${prefix}${body}${hint}`, rowWidth, ""));
	return lines;
}

export function formatCodemodeCallInput(args: unknown): string {
	return sanitizeToolResultText(formatToolInputArgs(args, 2_048));
}

/** 没有完整参数时，从 Pi 的紧凑预览尽量恢复可读字段。 */
function fallbackCallInput(args: unknown): string {
	if (typeof args !== "string" || !args) return "";
	const parsed = parseCallArgs(args);
	if (!parsed) return sanitizeToolResultText(args);
	const text = formatCodemodeCallInput(parsed.args);
	return parsed.complete ? text : `${text}\n… (input truncated)`;
}

function callSection(label: string, value: string): string {
	return value.includes("\n")
		? `  ${label}:\n    ${value.replaceAll("\n", "\n    ")}`
		: `  ${label}: ${value}`;
}

function rememberOwner(owners: Map<string, string | null>, key: string, id: string): void {
	const previous = owners.get(key);
	owners.set(key, previous === undefined || previous === id ? id : null);
}

function commandFromHeading(heading: string): string {
	return heading
		.replace(/^(?:Command:\s+|[-=#]{2,}\s+)/i, "")
		.replace(/\s+[-=#]{2,}$/, "")
		.trim();
}

/** 展开态按调用显示输入和输出，脚本失败信息独立保留。 */
export function codemodeExpandedBody(
	result: any,
	ioByCallId?: ReadonlyMap<string, CodemodeCallIo>,
	running = false,
	code?: unknown,
): string {
	const calls = codemodeCalls(result);
	const savedArgs = new Map<string, unknown>();
	if (Array.isArray(result?.nestedCalls?.calls)) {
		for (const call of result.nestedCalls.calls) {
			if (typeof call?.id === "string" && call.arguments !== undefined) {
				savedArgs.set(call.id, call.arguments);
			}
		}
	}
	const outputs = new Map<string, string>();
	const hashes = new Map<string, string | null>();
	const commands = new Map<string, string | null>();
	const ids = new Set<string>();
	const errors: string[] = [];
	for (let i = 0; i < calls.length; i++) {
		const call = calls[i];
		const error =
			typeof call?.error === "string" ? sanitizeToolResultText(call.error).trimEnd() : "";
		errors[i] = error;
		if (typeof call?.id !== "string" || call.id.endsWith("/?")) continue;
		const id = call.id;
		ids.add(id);
		const saved = result?.details?.ccstyleCallOutputs?.[id];
		const legacy = result?.details?.ccstyleChildPreviews?.[id];
		const io = ioByCallId?.get(id);
		const captured = io?.output ?? saved?.output ?? legacy?.output;
		// Older previews add this placeholder to a Bash result with empty stdout.
		const normalized =
			call.name === "bash" && !io?.bash && !saved?.bash && typeof captured === "string"
				? captured.replace(/^(\[exit code -?\d+\]\n)?\(no output\)$/, (_, exit = "") =>
						exit.trimEnd(),
					)
				: captured;
		const visible = call.status === "error" && error ? normalized || error : normalized;
		if (typeof visible === "string") outputs.set(id, visible);
		const fingerprints = io?.hashes ?? saved?.hashes;
		if (Array.isArray(fingerprints)) {
			for (const hash of fingerprints) {
				if (typeof hash === "string") rememberOwner(hashes, hash, id);
			}
		}
		if (call.name === "bash") {
			const parsed = typeof call.args === "string" ? parseCallArgs(call.args) : undefined;
			const args = savedArgs.get(id) ?? (parsed?.complete ? parsed.args : undefined);
			if (
				args &&
				typeof args === "object" &&
				"command" in args &&
				typeof args.command === "string"
			) {
				rememberOwner(commands, args.command.trim(), id);
			}
		}
	}
	const legacySources = result?.details?.ccstyleOutputSources;
	if (legacySources && typeof legacySources === "object") {
		for (const [hash, id] of Object.entries(legacySources)) {
			if (id === null) hashes.set(hash, null);
			else if (typeof id === "string" && ids.has(id)) rememberOwner(hashes, hash, id);
		}
	}
	// A match identifies a child; consume the printed item only if that child shows it.
	const showOnChild = (id: string, printed: string, canExtend: boolean): boolean => {
		const visible = outputs.get(id);
		if (visible === printed) return true;
		if (visible !== undefined) {
			const suffix = "\n… (output truncated)";
			if (!canExtend || !visible.endsWith(suffix)) return false;
			const prefix = visible.slice(0, -suffix.length);
			if (!printed.startsWith(prefix) || printed.length <= prefix.length) return false;
		}
		outputs.set(id, printed);
		return true;
	};
	const content = Array.isArray(result?.content) ? result.content : [];
	const { header, raw } = scriptOutputPayload(content);
	const failed = header?.startsWith("Script failed");
	const firstId = calls[0]?.id;
	const parentId =
		typeof firstId === "string" && firstId.endsWith("/1") ? firstId.slice(0, -2) : undefined;
	let ordered: ReturnType<typeof historicalCodemodeOutputs>;
	if (
		!running &&
		parentId &&
		typeof code === "string" &&
		calls.every(
			(call, i) =>
				(call?.status === "ok" || call?.status === "error") && call.id === `${parentId}/${i + 1}`,
		) &&
		header?.startsWith("Script completed")
	) {
		const source = raw.startsWith("Warning: truncated output (")
			? readCodemodeSpill(raw, result?.details?.fullOutputPath)
			: raw;
		if (source !== undefined) {
			ordered = historicalCodemodeOutputs(
				source,
				code,
				calls.map((call) => {
					const args = typeof call.id === "string" ? savedArgs.get(call.id) : undefined;
					const subject =
						args &&
						typeof args === "object" &&
						"subject" in args &&
						typeof args.subject === "string"
							? args.subject
							: undefined;
					return { name: call.name, subject };
				}),
			);
		}
	}
	if (ordered) {
		for (const { callIndex, output, sliced } of ordered) {
			const id = calls[callIndex]!.id as string;
			// A slice may be the whole value. Only a complete result fingerprint proves that.
			if (
				sliced &&
				outputs.get(id) !== output &&
				hashes.get(codemodeOutputHash(output) ?? "") !== id
			)
				continue;
			showOnChild(id, output, true);
		}
	} else if (hashes.size || commands.size) {
		codemodeOutputText(result, (source, display, heading) => {
			const hash = hashes.size ? codemodeOutputHash(source) : undefined;
			const exactId = hash ? hashes.get(hash) : undefined;
			const id = heading ? commands.get(commandFromHeading(heading)) : exactId;
			if (!id || (heading && hash && hashes.get(hash) === null) || (exactId && exactId !== id)) {
				return false;
			}
			return showOnChild(id, codemodeOutputPreview(display), exactId === id);
		});
	}
	const parts = calls.map((call, i) => {
		const name = oneLine(String(call?.name ?? "tool"));
		const id = typeof call?.id === "string" ? call.id : "";
		const io = ioByCallId?.get(id);
		const args = savedArgs.get(id);
		const status = call?.status;
		const icon =
			status === "ok" ? "✓" : status === "error" ? "✗" : status === "cancelled" ? "⊘" : "…";
		const input =
			io?.input ??
			(args === undefined ? fallbackCallInput(call?.args) : formatCodemodeCallInput(args));
		const captured = outputs.get(id);
		const output =
			captured ??
			(errors[i] ||
				(running && (!status || status === "running") ? "Running…" : "(output unavailable)"));
		const lines = [
			[icon, name, ...callMeta(call)].join(" "),
			callSection("Input", input || "(empty)"),
		];
		if (output) lines.push(callSection(status === "error" ? "Error" : "Output", output));
		return lines.join("\n");
	});
	const scriptError = failed ? codemodeScriptError(raw) : undefined;
	const scriptBody =
		calls.length === 0
			? codemodeOutputText(result)
			: scriptError
				? codemodeOutputPreview(raw.slice(scriptError.index))
				: "";
	if (scriptBody) parts.push(scriptBody);
	const full = result?.details?.fullOutputPath;
	if (typeof full === "string" && full.trim()) {
		parts.push(`Full output: ${sanitizeToolResultText(full.trim())}`);
	}
	return parts.join("\n\n");
}

/**
 * 折叠态结果组件。只有汇总行是展开入口，与 diff 卡一致；行本身很便宜，
 * 不自己缓存（settled 卡另有整行 paint 缓存，运行中本就按帧重算）。hover 状态在
 * render() 内取，才能跟鼠标 motion 的 requestRender 同步。
 */
export function createCodemodeResultComponent(options: {
	result: any;
	theme: any;
	running: boolean;
	isError: boolean;
	/** 折叠态 hover 查询，与 diff 卡同一套（mouse/hover）。 */
	isHovered?: () => boolean;
	/** 脚本源码；没有子调用时用来补一行 `code:` 摘要。 */
	code?: unknown;
}): any {
	const { result, theme, running, isError } = options;
	return {
		render(width: number): string[] {
			return codemodeCollapsedLines({
				result,
				theme,
				running,
				isError,
				width,
				hovered: options.isHovered?.() ?? false,
				code: options.code,
			});
		},
		invalidate(): void {},
		isCollapsedHintLine(plainLine: string): boolean {
			return !running && /(click to show more|to show more)\s*$/.test(stripAnsi(plainLine));
		},
	};
}
