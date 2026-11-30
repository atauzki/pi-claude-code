/**
 * ccstyle 工具卡本体：call/result 渲染，不碰原型补丁。
 * default 用它接管 ToolExecutionComponent；compact 展开面板复用同一份 render。
 */
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type CompactStyleMode, config, getToolDisplayConfig } from "../../config/config.ts";
import { fitSegmentsByPriority } from "../../utils/fit-segments.ts";
import { oneLine } from "../../utils/format.ts";
import { isToolCallHovered } from "../mouse/hover.ts";
import { expandedLineLimit } from "../transcript-scope.ts";
import {
	ASK_USER_QUESTION_TOOL_NAME,
	askUserExpandedBody,
	askUserQuestionCount,
	createAskUserResultComponent,
} from "./ask-user-question.ts";
import { BASH_LIVE_PREVIEW_LINES, bashLivePreview } from "./bash-preview.ts";
import {
	CODEMODE_TOOL_NAME,
	codemodeExpandedBody,
	createCodemodeResultComponent,
} from "./codemode.ts";
import type { CodemodeIoStore } from "./codemode-io.ts";
import {
	buildStreamingWritePreview,
	countWriteDiffStats,
	STREAMING_WRITE_PREVIEW_LINES,
	STREAMING_WRITE_PREVIEW_LINES_EXPANDED,
	writeStatsInCollapsedBody,
} from "./diff/diff-renderer.ts";
import { renderRichToolResult, type WriteExecutionMetadataStore } from "./diff/index.ts";
import { renderPendingDiffPreview } from "./diff/pending-preview.ts";
import { mcpToolTitle } from "./mcp-title.ts";
import {
	fitToolCallSummary,
	humanizeToolLabel,
	isLikelyQuietCommand,
	renderToolSummary,
	SHELL_TOOL_NAMES,
	showMoreHintText,
	toolCallSummary,
} from "./names.ts";
import {
	classifyToolFailure,
	collapsedResultSummary,
	expandedBodyComponent,
	failureSummaryText,
	formatToolDuration,
	insetComponent,
	outputTotalLines,
	renderCollapsedToolResult,
	renderCollapsedToolResultToWidth,
	tailTextFromResult,
	textFromResult,
	toolViewportWidth,
} from "./result.ts";
import {
	agentStatusLabel,
	isFailedSubagentStatus,
	measuredStats,
} from "./subagent-notification.ts";
import { hasExpandableDetail, isExpandedToolIoView, renderExpandedToolResult } from "./tool-io.ts";
import {
	isLiveToolCall,
	isToolExpanded,
	pendingIcon,
	resolveToolVisualState,
	scheduleAnimation,
	setToolVisualState,
	settledIcon,
	toolIconColor,
} from "./tool-state.ts";

/** bash live 尾预览体（执行中取输出尾部窗口；调用方保证 total > 0）。 */
function bashLivePreviewBody(
	preview: { header: string | null; tail: string[] },
	theme: any,
	expanded: boolean,
): unknown {
	const rows = [
		...(preview.header ? [`↳ ${preview.header}`] : []),
		...preview.tail.map((line, index) =>
			index === 0 && preview.header == null ? `↳ ${line}` : `    ${line}`,
		),
	];
	const body = {
		render(innerWidth: number): string[] {
			const width = Math.max(1, innerWidth);
			return rows.map((line) => truncateToWidth(theme.fg("muted", line), width, ""));
		},
		invalidate() {},
	};
	return expanded ? body : insetComponent(body);
}

/** 成功勾：亮绿 truecolor（与 message-display 一致）。 */
const BRIGHT_GREEN = "[38;2;80;220;100m";
const ANSI_FG_RESET = "[39m";

/** `(+A -D)`：plain 用于占宽，styled 用于上屏。default 写标题与 compact edit/write 标题共用。 */
export function styleChangeCounts(
	fg: (color: string, text: string) => string,
	added: number,
	removed: number,
): { text: string; styled: string } {
	return {
		text: ` (+${added} -${removed})`,
		styled: ` ${fg("dim", "(")}${fg("success", `+${added}`)} ${fg("error", `-${removed}`)}${fg("dim", ")")}`,
	};
}

/** rich diff 的两个入口（本处与 compact 的 paintCompactEditWrite）都靠 renderRichToolResult
 * 返回 undefined 让位，这里只判断模式与工具名，避免多一个可能与让位不一致的 gate。 */
export function shouldRenderRichDiff(
	mode: CompactStyleMode,
	toolName: string,
	isError: boolean,
): boolean {
	return mode === "on" && !isError && (toolName === "edit" || toolName === "write");
}

function renderDefault(tool: any, slot: "renderCall" | "renderResult", args: any[], fallback = "") {
	try {
		if (typeof tool?.[slot] === "function") return tool[slot](...args);
	} catch {
		// Fall through to raw fallback.
	}
	return new Text(fallback, 0, 0);
}

export const AGENT_TOOL_NAME = "Agent";

type ParsedTask = { id: string; status: string; subject: string };

function parseTaskList(text: string): ParsedTask[] {
	return text
		.split("\n")
		.map((line) => line.match(/^#(\d+) \[([^\]]+)] (.+)$/))
		.filter((match): match is RegExpMatchArray => Boolean(match))
		.map((match) => ({ id: match[1]!, status: match[2]!, subject: match[3]! }));
}

function taskListSummary(tasks: ParsedTask[]): string {
	const counts = { pending: 0, in_progress: 0, completed: 0 };
	for (const task of tasks) {
		if (task.status in counts) counts[task.status as keyof typeof counts]++;
	}
	return [
		`${tasks.length} tasks`,
		counts.in_progress ? `${counts.in_progress} in progress` : "",
		counts.pending ? `${counts.pending} pending` : "",
		counts.completed ? `${counts.completed} completed` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

function renderExpandedTaskResult(
	toolName: string,
	text: string,
	theme: any,
	isError: boolean,
): any | undefined {
	if (isError) return undefined;
	if (toolName === "TaskList") {
		const tasks = parseTaskList(text);
		if (!tasks.length) return undefined;
		const limit = Math.max(1, expandedLineLimit(config.expandedPreviewMaxLines));
		const rows = tasks.slice(0, limit).map((task) => {
			const color =
				task.status === "completed"
					? "success"
					: task.status === "in_progress"
						? "warning"
						: "muted";
			return `${theme.fg("accent", `#${task.id}`)} ${theme.fg(color, task.status)} ${theme.fg("dim", task.subject)}`;
		});
		if (tasks.length > rows.length)
			rows.push(theme.fg("muted", `… ${tasks.length - rows.length} more tasks`));
		// 贴左：外层展开卡片 Box(1,1) 提供 1 格 padding
		return new Text(
			`↳ ${theme.fg("muted", taskListSummary(tasks))}\n${rows.map((r) => `  ${r}`).join("\n")}`,
			0,
			0,
		);
	}
	const line = text.trim();
	if (!line || line.includes("\n")) return undefined;
	let formatted: string | undefined;
	const taskCreateMatch =
		toolName === "TaskCreate" ? line.match(/^Task #(\d+) created successfully: (.+)$/) : null;
	const taskUpdateMatch =
		toolName === "TaskUpdate" ? line.match(/^Updated task #(\d+) (.+)$/) : null;
	if (taskCreateMatch) {
		const match = taskCreateMatch;
		formatted = `${theme.fg("success", "Created task")} ${theme.fg("accent", `#${match[1]}`)} ${theme.fg("muted", match[2])}`;
	} else if (taskUpdateMatch) {
		const match = taskUpdateMatch;
		formatted = `${theme.fg("success", "Updated task")} ${theme.fg("accent", `#${match[1]}`)} ${theme.fg("muted", match[2])}`;
	} else if (toolName === "TaskExecute") {
		formatted = `${theme.fg("success", "Started")} ${theme.fg("muted", line)}`;
	} else if (toolName === "TaskStop") {
		formatted = `${theme.fg("success", "Stopped")} ${theme.fg("muted", line)}`;
	}
	return formatted ? new Text(`↳ ${formatted}`, 0, 0) : undefined;
}

/**
 * 工具耗时（毫秒）。结束时优先用 pi 记在结果上的 durationMs（单调，restore 出来的行也带得到）；
 * 运行中 pi 不给（partial 期间渲染上下文里恒为 undefined），退回 renderCall 记下的时钟。
 * 拿不到返回 undefined。时钟回拨时钳到 0。
 */
function toolElapsedMs(context: any, isPartial: boolean): number | undefined {
	const recorded = context?.durationMs;
	if (!isPartial && typeof recorded === "number" && Number.isFinite(recorded) && recorded >= 0) {
		return recorded;
	}
	const startedAt = context?.state?.ccstyleShellStartedAt;
	if (typeof startedAt !== "number") return undefined;
	const endedAt = context?.state?.ccstyleShellEndedAt;
	const end = typeof endedAt === "number" ? endedAt : Date.now();
	return Math.max(0, end - startedAt);
}

/**
 * shell 的耗时文本。Pi 原生 shell 渲染器会在结果底部报一行，ccstyle 的通用折叠行把它盖掉了。
 *
 * 两条路都要：新 Pi 在渲染上下文里给 `durationMs`（单调，restore 出来的行也带得到），优先用它；
 * 拿不到（旧 Pi、无耗时的结果）再退回自己的时钟——开始时间在 renderCall 记，结束时间在结果定型时定一次。
 * 运行中的实时计时也只能走时钟。
 */
function shellDurationText(toolName: string, context: any, isPartial: boolean): string {
	if (!SHELL_TOOL_NAMES.has(toolName)) return "";
	const elapsed = toolElapsedMs(context, isPartial);
	return elapsed === undefined ? "" : formatToolDuration(elapsed);
}

/** 非 shell 的慢读取/搜索：≥1s 才补耗时，快调用保持干净（与组内行同口径）。 */
const SLOW_RESULT_TOOL_NAMES = new Set(["read", "grep", "find", "ls"]);

function slowResultDurationText(toolName: string, context: any): string {
	if (!SLOW_RESULT_TOOL_NAMES.has(toolName.toLowerCase())) return "";
	const elapsed = toolElapsedMs(context, false);
	return elapsed !== undefined && elapsed >= 1_000 ? formatToolDuration(elapsed) : "";
}

/**
 * 运行中的展开视图：与结束后同一份 Input / Output。
 * 还没输出时用 Pending… 占位：空正文会被视图画成 Done，像已经跑完了。
 * 纯空白（空格、换行、tab）同样算还没输出；非空正文保留原始缩进，不整体 trim。
 * shell 的已用时间挂到视图尾部；取值函数每帧重算，秒数才跟着动画 tick 走。
 */
function renderRunningExpandedResult(toolName: string, result: any, context: any, theme: any): any {
	// shell 输出是滚动的：Pi 的结果本身保留尾部，展示也取尾部才看得到最新进展。
	const text = SHELL_TOOL_NAMES.has(toolName)
		? tailTextFromResult(result, 32_768)
		: textFromResult(result);
	const view = renderExpandedToolResult(
		text.trim() ? text : "Pending…",
		theme,
		false,
		context?.lastComponent,
		context?.args,
		context,
		true,
	);
	if (isExpandedToolIoView(view) && SHELL_TOOL_NAMES.has(toolName)) {
		view.setFooter(() => shellDurationText(toolName, context, true) || undefined);
	}
	return view;
}

/**
 * 运行中的折叠行：`   ↳ Pending… · 12.4s · click to show more`。
 * 提示必须留在行尾：collapsedHintHitbox 只认行尾，没有它这行既点不动也看不出能点。
 * 已用时间在 render() 内取，动画 tick 才能带上新值。
 */
function renderRunningCollapsedResult(options: {
	toolName: string;
	context: any;
	theme: any;
	/** ask_user_question 的结果树用 1 格缩进，与它的 ├/└ 对齐。 */
	prefix?: string;
}): any {
	const { toolName, context, theme, prefix } = options;
	const toolCallId = context?.toolCallId;
	const hintPrefix = theme.fg("dim", " · ");
	const hint = hintPrefix + theme.fg("dim", showMoreHintText());
	const hoveredHint = hintPrefix + theme.fg("text", showMoreHintText());
	let cachedWidth: number | undefined;
	let cachedBody: string | undefined;
	let cachedLine: string | undefined;
	let cachedHoveredLine: string | undefined;
	return {
		render(width: number) {
			const elapsed = shellDurationText(toolName, context, true);
			const body = elapsed ? `Pending… · ${elapsed}` : "Pending…";
			if (cachedLine === undefined || cachedWidth !== width || cachedBody !== body) {
				cachedWidth = width;
				cachedBody = body;
				cachedLine = theme.fg("muted", renderCollapsedToolResultToWidth(body, hint, width, prefix));
				cachedHoveredLine = theme.fg(
					"muted",
					renderCollapsedToolResultToWidth(body, hoveredHint, width, prefix),
				);
			}
			return [isToolCallHovered(toolCallId) ? cachedHoveredLine! : cachedLine];
		},
		invalidate(): void {},
	};
}

/**
 * Agent 的 renderResult：与 pi-subagents 保持同样的分支，但收敛成 ccstyle 的 ↳ 行。
 * running/partial 转交原渲染器（只有它有 spinner frame 和 activity 文案）；
 * background/completed/stopped/error 画单行摘要，展开态结果正文交给通用展开视图。
 */
function renderAgentResult(
	originalTool: any,
	result: any,
	options: any,
	theme: any,
	context: any,
	expanded: boolean,
	isError: boolean,
): any | undefined {
	const details = result?.details;
	const text = textFromResult(result);
	// 没拿到子代理状态（pi-subagents 原始路径的兜底）就沿用通用渲染。
	if (!details?.status) return undefined;

	const isPartial = Boolean(options?.isPartial);
	const status = String(details.status);

	// running：pi-subagents 的 spinner/activity 组件才能实时动，原样转交。
	if (isPartial || status === "running") {
		return renderDefault(originalTool, "renderResult", [result, options, theme, context], text);
	}

	const stats = measuredStats(details).join(" · ");

	const agentId = details.agentId ? `ID: ${details.agentId}` : "";
	const tail = (body: string) => (stats ? `${body} · ${stats}` : body);

	if (status === "background") {
		if (!expanded) {
			const body = tail(`Running in background${agentId ? ` · ${agentId}` : ""}`);
			return new Text(theme.fg("muted", renderCollapsedToolResult(body, "")), 0, 0);
		}
		const view = renderExpandedToolResult(
			`Running in background${agentId ? ` · ${agentId}` : ""}`,
			theme,
			false,
			context?.lastComponent,
			context?.args,
			context,
			true,
		);
		return view;
	}

	if (status === "completed" || status === "steered") {
		if (!expanded) {
			const label = status === "steered" ? "Wrapped up (turn limit)" : "Done";
			const body = [label, stats].filter(Boolean).join(" · ");
			return new Text(theme.fg("muted", renderCollapsedToolResult(body, "")), 0, 0);
		}
		const view = renderExpandedToolResult(
			text || "Done",
			theme,
			Boolean(isError),
			context?.lastComponent,
			context?.args,
			context,
			true,
		);
		return view;
	}

	if (status === "stopped") {
		const body = tail("Stopped");
		return new Text(theme.fg("muted", renderCollapsedToolResult(body, "")), 0, 0);
	}

	// error / aborted：首行错误文案 + 统计，与通用失败行口径一致。
	const label = agentStatusLabel(status);
	const firstLine = text.split("\n").find((line) => line.trim()) ?? label;
	const body = tail(oneLine(firstLine, 72));
	return new Text(
		theme.fg(
			isFailedSubagentStatus(status) ? "error" : "muted",
			renderCollapsedToolResult(body, ""),
		),
		0,
		0,
	);
}

/** 用 ccstyle call/result 包装任意工具定义。 */
export function createCcstyleTool(
	originalTool: any,
	writeExecutionMetadata: WriteExecutionMetadataStore,
	toolName: string,
	codemodeIo?: CodemodeIoStore,
): any {
	const label = originalTool.label || toolName;
	const defaultTitle = label === toolName ? humanizeToolLabel(label) : label;
	// MCP 工具直接用 adapter 暴露的真实工具名，不做人性化
	const title = mcpToolTitle({ toolName, definition: originalTool }) ?? defaultTitle;

	return {
		...originalTool,
		renderShell: "self",
		renderCall(args: any, theme: any, context: any) {
			if (config.mode === "off") {
				return renderDefault(originalTool, "renderCall", [args, theme, context], String(toolName));
			}

			// shell 的耗时从执行开始算；restore 出来的行没有 executionStarted，不参与。
			if (
				SHELL_TOOL_NAMES.has(toolName) &&
				context?.executionStarted &&
				context.state &&
				context.state.ccstyleShellStartedAt === undefined
			) {
				context.state.ccstyleShellStartedAt = Date.now();
			}

			const visualState = resolveToolVisualState(context);
			const isPending =
				visualState === "pending" ||
				(!visualState && (context?.isPartial || context?.executionStarted));
			// 等待窗口（声明流式中或等待派发）也要转：Pi 要到 assistant 消息结束
			// 才派发执行，这段只靠 executionStarted 会一直冻在第一帧。
			const animating =
				isPending && (Boolean(context?.executionStarted) || isLiveToolCall(context?.toolCallId));
			if (animating) scheduleAnimation(context, { light: true });
			const settledRawIcon = isPending ? "" : settledIcon(toolName, visualState);
			const settledIconStyled =
				visualState === "success"
					? `${BRIGHT_GREEN}${settledRawIcon}${ANSI_FG_RESET}`
					: theme.fg(toolIconColor(context), settledRawIcon);
			// 逐帧 spinner：帧在 render() 内取，动画定时器只需 requestRender，
			// 不再每次 tick 走 updateDisplay 把整张卡重建一遍。
			const pendingIconStyled = () => theme.fg(toolIconColor(context), pendingIcon(toolName));
			const summary = toolCallSummary(toolName, args, {
				title,
				variant: "default",
				cwd: context?.cwd,
			});
			// ask_user_question：问题原文在折叠结果树里逐条列出，标题只留工具名和问题数，
			// 否则第一个问题会在标题和树里各出现一次。
			if (toolName === ASK_USER_QUESTION_TOOL_NAME) {
				// Pi 的渲染上下文不带 result，问题数从这里取。
				const questionCount = askUserQuestionCount(context?.result, args);
				summary.main = title;
				summary.detail = questionCount === undefined ? "" : ` (+${questionCount})`;
				summary.payload = undefined;
			}
			let writeStatsText = "";
			let writeStatsStyled = "";
			// 折叠 0 行预览时计数由正文那行（↳ diff +A -D · created …）显示，标题不重复。
			const statsInBody = writeStatsInCollapsedBody(
				Boolean(context?.expanded),
				getToolDisplayConfig(),
			);
			if (toolName === "write" && visualState === "success" && !statsInBody) {
				const meta = writeExecutionMetadata.get(context?.toolCallId);
				const stats = countWriteDiffStats(
					typeof args?.content === "string" ? args.content : undefined,
					meta?.previousContent,
					meta?.fileExistedBeforeWrite,
				);
				if (stats) {
					const counts = styleChangeCounts(
						(color, text) => theme.fg(color, text),
						stats.added,
						stats.removed,
					);
					writeStatsText = counts.text;
					writeStatsStyled = counts.styled;
				}
			}
			const extraText = writeStatsText || summary.detail;
			const extraStyled = writeStatsStyled || theme.fg("dim", summary.detail);
			// bash live 行数：执行中标题缀输出行数，落定隐藏（仅 bash）。
			// polyfill 进 render() 实时读 state：输出增长时计数必须跟涨，不能闭包冻结。
			const liveCountOf = (): { text: string; styled: string } => {
				const liveState = (context?.state ?? {}) as { _liveLineCount?: unknown };
				const showLive =
					config.liveToolPreview !== false &&
					toolName === "bash" &&
					isPending &&
					Boolean(context?.executionStarted) &&
					typeof liveState._liveLineCount === "number" &&
					liveState._liveLineCount > 0;
				return showLive
					? {
							text: ` · ${liveState._liveLineCount} lines`,
							styled: theme.fg("dim", ` · ${liveState._liveLineCount} lines`),
						}
					: { text: "", styled: "" };
			};
			let cachedWidth: number | undefined;
			let cachedRows: string[] | undefined;
			let cachedIcon: string | undefined;
			let cachedLive: string | undefined;
			const expanded = Boolean(context?.expanded);
			return {
				render(width: number) {
					// 轻量 tick 只会 requestRender，靠这里续期，动画才能自维持。
					if (animating) scheduleAnimation(context, { light: true });
					// 排队未起跑：静态 dim 圆点，不转（braille 只跟 running）。
					const icon = isPending
						? animating
							? pendingIconStyled()
							: theme.fg("dim", "●")
						: settledIconStyled;
					const liveCount = liveCountOf();
					// write 流式行随参数增长：缓存键带内容长度，变了就重算。
					const streamKey =
						toolName === "write" && isPending && typeof args?.content === "string"
							? args.content.length
							: -1;
					if (
						cachedRows !== undefined &&
						cachedWidth === width &&
						cachedIcon === icon &&
						cachedLive === `${liveCount.text}\0${streamKey}`
					) {
						return cachedRows;
					}
					const viewportWidth = toolViewportWidth(width);
					// 展开态贴左（外层 Box 已 pad 1）；折叠 self-shell 保留 1 格前导空格
					const lead = expanded ? "" : " ";
					const callWidth = Math.max(
						0,
						viewportWidth - visibleWidth(icon) - 1 - (expanded ? 0 : 1),
					);
					cachedWidth = width;
					cachedIcon = icon;
					// 三段式（fitSegmentsByPriority，本 fork P3）：正文优先，
					// detail（含 live 后缀）先整体让路，再按现有规则截正文。
					// 宽屏能装下时与旧逻辑逐字一致。
					const fullExtraText = extraText + liveCount.text;
					const fullExtraStyled = extraStyled + liveCount.styled;
					// 带路径的摘要 main 只是前缀，宽度要按实际渲染出的路径算，
					// 否则 detail 会误判为放得下，最后被行尾硬截断成半截 `(offset=…`。
					const mainText = fitToolCallSummary(summary, Number.MAX_SAFE_INTEGER);
					const fitted = fitSegmentsByPriority(
						[
							{
								text: mainText,
								priority: 2,
								truncate: (text, budget) => fitToolCallSummary({ ...summary, main: text }, budget),
							},
							{
								text: fullExtraText,
								priority: 1,
								compactText: "",
								truncate: (text, budget) => (visibleWidth(text) <= budget ? text : ""),
							},
						],
						callWidth,
						"…",
						0,
					);
					// 路径按最终可用宽度中间截断，避免整行二次截断隐藏文件名。
					// fitted 主文再过 renderToolSummary：补 payload（网关 MCP 入参 JSON）。
					const bodyLine = `${lead}${icon} ${renderToolSummary({ ...summary, main: fitted[0] ?? "" }, callWidth, theme.fg.bind(theme))}${fitted[1] ? fullExtraStyled : ""}`;
					const titleLine = truncateToWidth(bodyLine, viewportWidth, "");
					// write 参数流式行（本 fork）：renderResult 只有 result 存在才跑，
					// 参数流式阶段（可长达几十秒）到不了；renderCall 跟 updateArgs 走，块到必调。
					if (
						toolName === "write" &&
						isPending &&
						context?.argsComplete !== true &&
						typeof args?.content === "string"
					) {
						const streamLead = expanded ? "↳ " : "   ↳ ";
						const preview = buildStreamingWritePreview(
							args.content,
							width,
							theme,
							"",
							streamLead,
							expanded ? STREAMING_WRITE_PREVIEW_LINES_EXPANDED : STREAMING_WRITE_PREVIEW_LINES,
						);
						if (preview) {
							const streamRows = expanded
								? [preview.head, ...preview.rows]
								: [preview.head, ...preview.rows.map((row) => ` ${row}`)];
							cachedLive = `${liveCount.text}\0${streamKey}`;
							cachedRows = [titleLine, ...streamRows];
							return cachedRows;
						}
					}
					cachedLive = `${liveCount.text}\0${streamKey}`;
					cachedRows = [titleLine];
					return cachedRows;
				},
				invalidate() {
					cachedRows = undefined;
					cachedIcon = undefined;
				},
			};
		},
		renderResult(result: any, options: any, theme: any, context: any) {
			if (config.mode === "off") {
				return renderDefault(
					originalTool,
					"renderResult",
					[result, options, theme, context],
					textFromResult(result),
				);
			}

			const expanded = isToolExpanded(options, context);
			const isError = Boolean(options?.isError || context?.isError);
			// Agent：running 转交原渲染器（spinner/activity 只有它有）；其余画 ↳ 摘要行。
			// toolName 大小写宽松匹配：上游改名也不静默失效。
			if (toolName.toLowerCase() === AGENT_TOOL_NAME.toLowerCase()) {
				const agentResult = renderAgentResult(
					originalTool,
					result,
					options,
					theme,
					context,
					expanded,
					isError,
				);
				if (agentResult) return agentResult;
			}
			// codemode：折叠态画子调用树，展开态逐项显示输入和输出
			if (toolName === CODEMODE_TOOL_NAME) {
				if (!options?.isPartial) setToolVisualState(context, isError ? "error" : "success");
				if (expanded) {
					return renderExpandedToolResult(
						codemodeExpandedBody(
							// Pi passes content/details here; the replay message also carries full child args.
							{ ...result, nestedCalls: result?.nestedCalls ?? context?.result?.nestedCalls },
							codemodeIo?.getCalls(context?.toolCallId),
							Boolean(options?.isPartial),
							context?.args?.code,
						),
						theme,
						isError,
						context?.lastComponent,
						context?.args,
						context,
						true,
					);
				}
				// 折叠态不再复用展开视图，免得 hover/鼠标命中指向已隐藏的组件
				if (context?.state) context.state.ccstyleIoView = undefined;
				const toolCallId = context?.toolCallId;
				return createCodemodeResultComponent({
					result,
					theme,
					running: Boolean(options?.isPartial),
					isError,
					isHovered: () => isToolCallHovered(toolCallId),
					code: context?.args?.code,
				});
			}
			// ask_user_question：折叠态摊成问答树，展开态按问题逐条列出选择。
			if (toolName === ASK_USER_QUESTION_TOOL_NAME) {
				if (!options?.isPartial) setToolVisualState(context, isError ? "error" : "success");
				if (options?.isPartial) {
					// 等待回答时也能展开看问题原文（Input 即 args.questions）；折叠态 1 格缩进。
					if (expanded) return renderRunningExpandedResult(toolName, result, context, theme);
					// 折叠后清掉展开视图，与通用 partial 折叠一致。
					if (context?.state) context.state.ccstyleIoView = undefined;
					return renderRunningCollapsedResult({ toolName, context, theme, prefix: " ↳ " });
				}
				if (expanded) {
					return renderExpandedToolResult(
						askUserExpandedBody(result),
						theme,
						isError,
						context?.lastComponent,
						context?.args,
						context,
						true,
					);
				}
				if (context?.state) context.state.ccstyleIoView = undefined;
				const toolCallId = context?.toolCallId;
				return createAskUserResultComponent({
					result,
					theme,
					isError,
					isHovered: () => isToolCallHovered(toolCallId),
				});
			}
			if (options?.isPartial) {
				// 折叠态保持 3 格：与完成后的 `   ↳ …` 同列，工具跑完那行不横跳。
				const state = context != null ? (context.state ?? {}) : {};
				if (context != null) context.state = state;
				if (typeof state.ccstylePendingSince !== "number") state.ccstylePendingSince = Date.now();
				const elapsedSec = Math.max(0, Math.floor((Date.now() - state.ccstylePendingSince) / 1000));
				const timing = elapsedSec > 0 ? ` · ${elapsedSec}s` : "";
				const lead = expanded ? "↳" : "   ↳";
				// write 流式参数已由 renderCall 展示头预览（updateArgs 必经），
				// result 侧回空行：不重复，不蹭第二个盲文。
				if (
					toolName === "write" &&
					typeof context?.args?.content === "string" &&
					context?.argsComplete !== true
				) {
					return new Text("", 0, 0);
				}
				// edit/write 参数已完整时即显示内存投影 diff（预告片），不等落盘；
				// 投影失败（缺参/超限/不匹配）回落原 Pending 行。展开态也保留预告片。
				if (
					(toolName === "edit" || toolName === "write") &&
					context?.argsComplete === true &&
					!options?.isError &&
					!context?.isError
				) {
					const previewToolCallId = context?.toolCallId;
					const preview = renderPendingDiffPreview(toolName, context, {
						expanded,
						isHovered: () => isToolCallHovered(previewToolCallId),
						invalidate: () => context?.invalidate?.(),
						displayConfig: getToolDisplayConfig,
						theme,
					});
					if (preview) {
						// 单盲文规矩：头不带转圈（标题在转就够了），timing 保留。
						const previewHead = theme.fg("muted", `${lead} Preview…${timing}`);
						const body = {
							render(innerWidth: number): string[] {
								return [previewHead, ...preview.render(innerWidth)];
							},
							invalidate() {
								preview.invalidate?.();
							},
						};
						return expanded ? body : insetComponent(body);
					}
				}
				// 运行中也给和结束后同一份 Input / Output：命令全文与已产生的输出。
				if (expanded) return renderRunningExpandedResult(toolName, result, context, theme);
				// bash live 尾预览（本 fork 特性）：执行中取输出尾部窗口；空输出回落 Pending 行。
				if (SHELL_TOOL_NAMES.has(toolName) && config.liveToolPreview !== false) {
					const liveLimit = Math.max(1, config.liveToolPreviewLines || BASH_LIVE_PREVIEW_LINES);
					// 取尾部而不是头部：Pi 只保留最后 2000 行 / 50KB，再截头部会让
					// live 预览在输出超过 16KB 后停住。
					const live = bashLivePreview(tailTextFromResult(result), liveLimit);
					if (live.total > 0) {
						// 截断后的 total 只是窗口内行数；优先用 Pi 给的真实总数。
						const total = Math.max(live.total, outputTotalLines(result) ?? 0);
						const preview =
							total === live.total
								? live
								: {
										total,
										header: `… (${total - live.tail.length} earlier lines)`,
										tail: live.tail,
									};
						const liveState = context?.state ?? {};
						liveState._liveLineCount = preview.total;
						if (context != null) context.state = liveState;
						return bashLivePreviewBody(preview, theme, false);
					}
				}
				// 折叠行保留行尾 show-more 提示与已用时间：hint 是鼠标命中锚点。
				return renderRunningCollapsedResult({ toolName, context, theme });
			}

			// shell：结果定型时定一次结束时间，这一行之后不再变。
			if (
				SHELL_TOOL_NAMES.has(toolName) &&
				context?.state &&
				context.state.ccstyleShellEndedAt === undefined
			) {
				context.state.ccstyleShellEndedAt = Date.now();
			}
			// 折叠行接在摘要后，展开态接在 Output 正文后（原生也是在结果底部报一行）。
			const duration =
				shellDurationText(toolName, context, false) || slowResultDurationText(toolName, context);

			setToolVisualState(context, isError ? "error" : "success");
			const toolCallId = context?.toolCallId;
			if (shouldRenderRichDiff(config.mode, toolName, Boolean(isError))) {
				// getter 保证 Diff indicator / wrap / limits 下次绘制即更新
				const richResult = renderRichToolResult(
					toolName,
					result,
					{
						...options,
						expanded,
						// 全局共享状态避免 /reload 后旧 result renderer 闭包失联
						isHovered: () => isToolCallHovered(toolCallId),
					},
					theme,
					context,
					writeExecutionMetadata,
					getToolDisplayConfig,
				);
				// 展开态由 Box(1,1) 提供内边距，首行再缩 2 格与标题文字列对齐；折叠态 inset 一级缩进
				if (richResult)
					return expanded ? expandedBodyComponent(richResult) : insetComponent(richResult);
			}

			// shell 的 content 由 Pi 从尾部截断（最后 2000 行 / 50KB）；再按头部截
			// 16KB 会把命令末尾的结果/报错裁掉。展开时给足扩容上限，让 show more 能
			// 翻到完整保留窗口。
			const text = SHELL_TOOL_NAMES.has(toolName)
				? tailTextFromResult(result, expanded ? 49_152 : 16_384)
				: textFromResult(result, expanded);
			const args = context?.args;
			// 失败分流（本 fork）：用户动作中断/拒绝收敛为 dim 短语，真错误才走红。
			const failureKind = isError ? classifyToolFailure(text) : null;
			const halted =
				failureKind === "cancelled" || failureKind === "interrupted" || failureKind === "rejected";
			const failColor = halted ? "dim" : "error";
			if (expanded) {
				const taskResult = renderExpandedTaskResult(toolName, text, theme, Boolean(isError));
				if (taskResult) return taskResult;
			}
			const tasks = !isError && toolName === "TaskList" ? parseTaskList(text) : [];
			// 落定无输出的 quiet 命令（cd/mkdir…）收敛为 completed 文案，代替光秃秃的 Done。
			const quietDone =
				!isError && toolName === "bash" && !text.trim() && isLikelyQuietCommand(args?.command);
			const rendered = tasks.length
				? taskListSummary(tasks)
				: isError
					? failureSummaryText(text)
					: quietDone
						? "command completed (no output)"
						: collapsedResultSummary({
								result,
								toolName,
								text,
								isError,
								path: typeof args?.path === "string" ? args.path : undefined,
							});
			const expandable = !expanded && (tasks.length > 0 || hasExpandableDetail(text, args));
			const hintText = showMoreHintText();
			const hintPrefix = expandable ? theme.fg("dim", " · ") : "";
			const hint = expandable ? hintPrefix + theme.fg("dim", hintText) : "";
			const hoveredHint = expandable ? hintPrefix + theme.fg("text", hintText) : "";
			if (expanded) {
				const view = renderExpandedToolResult(
					text || "",
					theme,
					Boolean(isError),
					context?.lastComponent,
					args,
					context,
					true, // mode=on：贴左，由外层 Box(1,1) 提供 1 格 padding
				);
				// 尾部附注只能挂在 IoView 上：鼠标层按对象识别它，包一层会断掉命中。
				// 与折叠态保持同一写法：裸值，不写 Took。
				if (isExpandedToolIoView(view)) view.setFooter(duration || undefined);
				return view;
			}
			if (context?.state) context.state.ccstyleIoView = undefined;
			// 折叠态的耗时接在摘要后、展开提示前（提示必须留在行尾供鼠标层识别）。
			const body = duration ? `${rendered}${theme.fg("dim", ` · ${duration}`)}` : rendered;
			let cachedWidth: number | undefined;
			let cachedLine: string | undefined;
			let cachedHoveredLine: string | undefined;
			return {
				render(width: number) {
					if (cachedLine === undefined || cachedWidth !== width) {
						cachedWidth = width;
						cachedLine = theme.fg(
							isError ? failColor : "muted",
							renderCollapsedToolResultToWidth(body, hint, width),
						);
						cachedHoveredLine = theme.fg(
							isError ? failColor : "muted",
							renderCollapsedToolResultToWidth(body, hoveredHint, width),
						);
					}
					return [isToolCallHovered(toolCallId) ? cachedHoveredLine! : cachedLine];
				},
				invalidate() {},
			};
		},
	};
}
