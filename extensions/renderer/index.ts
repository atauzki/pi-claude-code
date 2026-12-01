import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { drainCompatIssues } from "../compat/pi-internals.ts";
import {
	type CompactStyleMode,
	type Config,
	config,
	consumeConfigLoadError,
	formatConfigStatus,
	normalizeConfig,
	setConfig,
	updateConfig,
} from "../config/config.ts";
import { foreignPatchOnAssistant, formatDiagnostics } from "../config/diagnostics.ts";
import { showCcstylePanel } from "../config/panel.ts";
import type { CompactThinkingController } from "../feature/compact-thinking.ts";
import { showTextPreview } from "../feature/context.ts";
import { installMainScreenDoRenderPatch, isLazyProxyTui } from "../utils/fullscreen-detect.ts";
import { installDottedParagraphs, refreshDottedParagraphs } from "./assistant-paragraphs.ts";
import {
	type CompactModeHooks,
	type CompactThinkingQuery,
	installCompactMode,
	refreshCompactModeComponents,
} from "./compact-mode.ts";
import {
	type DefaultModeHooks,
	installDefaultMode,
	installToolExpandedBackground,
} from "./default-mode.ts";
import { installCleanCopy } from "./mouse/clean-copy.ts";
import { setHoveredToolGroup, setHoveredToolIo } from "./mouse/hover.ts";
import {
	ensureFullscreenViewportInput,
	installToolMouseInteraction,
	resetToolHoverState,
	restoreFullscreenViewportInput,
	scheduleSessionRender,
	TOOL_MOUSE_DISABLE,
	teardownToolMouseInteraction,
} from "./mouse/interaction.ts";
import { getToolMouseTui, noteNewTranscriptItem } from "./mouse/scroll.ts";
import {
	disposeStickyPromptPatches,
	installStickyPromptPatches,
	setStickyPromptTheme,
} from "./mouse/sticky-prompt.ts";
import { interceptStartupReplay } from "./startup-replay.ts";
import { installStreamThrottle } from "./stream-throttle.ts";
import { setCodeBlockTheme } from "./tool/code-block.ts";
import { CodemodeIoStore } from "./tool/codemode-io.ts";
import { installWriteOverride, WriteExecutionMetadataStore } from "./tool/diff/index.ts";
import { prewarmShikiHighlight } from "./tool/diff/shiki-highlight.ts";
import { installToolGrouping, type ToolGroupingHooks } from "./tool/grouping.ts";
import {
	installMessageDisplayRendering,
	refreshMessageDisplays,
	setMessageDisplayTheme,
} from "./tool/message-display.ts";
import {
	installSubagentNotificationRenderer,
	refreshSubagentNotifications,
} from "./tool/subagent-notification.ts";
import {
	clearAllAnimations,
	clearLiveToolCalls,
	noteStreamingToolCalls,
	retireLiveToolCall,
} from "./tool/tool-state.ts";
import { disposeTranscriptGutter, refreshTranscriptGutter } from "./transcript-gutter.ts";
import { installTranscriptMode, teardownTranscriptMode } from "./transcript-mode.ts";
import { installUserMessageRender, refreshUserMessages } from "./user-message.ts";

/**
 * Claude Code Style for pi — 装配入口。
 *
 * mode=on      → default-mode（工具卡样式 + 展开背景）
 * mode=compact → compact-mode（消息折叠摘要）
 * 共用        → tool-grouping / message-display / subagent-notification / mouse / write override
 */

let compactModeHooks: CompactModeHooks | undefined;

/** Shiki 预热延迟：让首屏与首次输入先获得 CPU，再加载高亮器。 */
const SHIKI_PREWARM_DELAY_MS = 2_000;

function refreshCurrentTranscript(ctx?: any, toolGrouping?: ToolGroupingHooks): void {
	const tui = getToolMouseTui();
	refreshTranscriptGutter(tui);
	toolGrouping?.refresh(tui);
	refreshMessageDisplays(tui);
	refreshSubagentNotifications(tui);
	refreshUserMessages(tui);
	refreshDottedParagraphs(tui);
	refreshCompactModeComponents(tui);
	compactModeHooks?.refresh();
	tui?.requestRender?.(true);
	ctx?.ui?.requestRender?.(true);
}

function syncCompactMode(ctx: any): void {
	refreshCompactModeComponents(getToolMouseTui());
	compactModeHooks?.sync(ctx);
}

function applyStyleMode(mode: CompactStyleMode, ctx: any, toolGrouping?: ToolGroupingHooks): void {
	updateConfig({ mode });
	if (mode === "off") {
		// Native rendering：清 hover/click，关闭鼠标上报以恢复终端默认滚轮。
		resetToolHoverState();
		setHoveredToolGroup(null);
		setHoveredToolIo(null, null);
		// 惰性 Proxy（regular/fullscreen）不持有 reporting：regular 保终端回滚，
		// fullscreen 归官方所有，均不能在此关闭。
		const tui = getToolMouseTui();
		if (tui && !isLazyProxyTui(tui)) {
			tui.terminal?.write?.(TOOL_MOUSE_DISABLE);
		}
		// 拆掉 fullscreen viewport 包装：wheel 步进恢复官方值，点击/hover 全归官方。
		restoreFullscreenViewportInput(tui);
	} else {
		// 切回 on/compact：重装 viewport 包装（off 时已拆），恢复点击/hover。
		ensureFullscreenViewportInput(getToolMouseTui());
		if (mode === "compact") {
			// 切入 compact：先收集当前 transcript，再同步全局展开状态和补丁所有权。
			syncCompactMode(ctx);
		}
	}
	// 立即重塑一次；再延迟一帧（与 session_start 同款），等面板/custom
	// 卸下、主 transcript 重新挂载后再扫树，避免必须 /reload。
	refreshCurrentTranscript(ctx, toolGrouping);
	scheduleSessionRender(() => {
		if (mode === "compact") syncCompactMode(ctx);
		refreshCurrentTranscript(ctx, toolGrouping);
	});
	ctx.ui.notify(`Claude Code style: ${mode}`, "info");
}

export default function (
	pi: ExtensionAPI,
	configOverride?: Partial<Config>,
	compactThinking?: CompactThinkingController,
) {
	// 可选 override：集成测试不依赖用户全局配置。
	if (configOverride) setConfig(normalizeConfig({ ...config, ...configOverride }));
	const writeExecutionMetadata = new WriteExecutionMetadataStore();
	const codemodeIo = new CodemodeIoStore();
	const mouseOwner = {};
	let installation:
		| {
				defaultMode: DefaultModeHooks;
				toolGrouping: ToolGroupingHooks;
				compactMode: CompactModeHooks;
				disposeMessageDisplay: () => void;
				disposeSubagentNotificationRenderer: () => void;
				disposeToolExpandedBackground: () => void;
				disposeDottedParagraphs: () => void;
				disposeStreamThrottle: () => void;
				disposeUserMessage: () => void;
		  }
		| undefined;

	// 延迟安装跑在任何 handler 之外：Pi 在 switch/fork/tree/shutdown 时会作废
	// 捕获的 ctx，回调里再读旧 ctx 会抛未捕获异常。统一登记、取消并吞错
	// （cc-my-pi `e4af1d6` #10 口径）。
	const deferredSessionWork = new Set<ReturnType<typeof setTimeout>>();
	let cancelStartupReplay: (() => void) | undefined;
	const scheduleDeferred = (work: () => void, delayMs = 0): void => {
		const timer = setTimeout(() => {
			deferredSessionWork.delete(timer);
			try {
				work();
			} catch {
				/* stale ctx after session lifecycle change */
			}
		}, delayMs);
		deferredSessionWork.add(timer);
	};
	const cancelDeferredSessionWork = (): void => {
		cancelStartupReplay?.();
		cancelStartupReplay = undefined;
		for (const timer of deferredSessionWork) clearTimeout(timer);
		deferredSessionWork.clear();
	};
	pi.on("session_before_switch", () => {
		cancelDeferredSessionWork();
	});
	pi.on("session_before_fork", () => {
		cancelDeferredSessionWork();
	});
	pi.on("session_before_tree", () => {
		cancelDeferredSessionWork();
	});

	const ensureTuiInstallation = (ctx: any) => {
		if (ctx?.mode !== "tui" || !ctx?.hasUI) return undefined;
		// 渲染层（工具样式/分组）是原型与组件级 patch，fullscreen 官方布局
		// 同样渲染这些组件，因此两种模式都安装。
		if (installation) return installation;
		// regular 主屏的差分渲染补丁：视口上方变化不再触发清回滚的 fullRender。
		installMainScreenDoRenderPatch();
		// 粘性用户消息头：标记注入 + fullscreen 帧合成。
		installStickyPromptPatches();
		// fullscreen 选区复制：剥掉树线/代码框/展开提示（/ccstyle 里可关）。
		installCleanCopy();
		const defaultMode = installDefaultMode(writeExecutionMetadata, codemodeIo);
		const toolGrouping = installToolGrouping(() => config.mode === "on");
		const compactMode = installCompactMode({
			query: compactThinking as CompactThinkingQuery | undefined,
			writeMetadata: writeExecutionMetadata,
		});
		compactModeHooks = compactMode;
		const disposeMessageDisplay = installMessageDisplayRendering();
		// pi-subagents 的结束通知：换查找结果而不注册，加载先后都归本插件，off 还给原生。
		const disposeSubagentNotificationRenderer = installSubagentNotificationRenderer();
		const disposeUserMessage = installUserMessageRender();
		// 展开背景必须在 compact-mode 之后装，shutdown 时先于 compact 释放。
		const disposeToolExpandedBackground = installToolExpandedBackground();
		// 打点段落包在 compact-mode 之外层（后装先拆），接管其下游 updateContent。
		const disposeDottedParagraphs = installDottedParagraphs();
		// 流式节流再包一层：只合并 message_update 的中间帧，最终帧直通。
		const streamThrottle = installStreamThrottle();
		// Shiki 预热：动态 import + WASM + 双主题只加载一次（约 100–200ms）。
		// 放到首屏之后空闲再跑，避免挤占启动；首次展开 diff 前通常已完成，
		// 未完成时仍走懒加载。会话切换会取消未执行的预热。
		scheduleDeferred(() => prewarmShikiHighlight(), SHIKI_PREWARM_DELAY_MS);
		installation = {
			defaultMode,
			toolGrouping,
			compactMode,
			disposeMessageDisplay,
			disposeSubagentNotificationRenderer,
			disposeToolExpandedBackground,
			disposeDottedParagraphs,
			disposeStreamThrottle: streamThrottle.dispose,
			disposeUserMessage,
		};
		return installation;
	};

	pi.registerCommand("undo", {
		description: "Undo the most recent write tool call (restores snapshot taken before write)",
		handler: async (_args, ctx) => {
			try {
				const undone = await writeExecutionMetadata.undoLatest();
				if (!undone) {
					ctx.ui.notify(
						"undo: no recent write to roll back (only write tool snapshots are kept; " +
							"edit calls and pre-existing sessions have no snapshot)",
						"warning",
					);
					return;
				}
				const label =
					undone.restoredBytes === 0
						? `deleted ${undone.path} (did not exist before write)`
						: `restored ${undone.path} (${undone.restoredBytes} bytes)`;
				ctx.ui.notify(`undo: ${label}`, "info");
			} catch (error) {
				ctx.ui.notify(
					`undo failed: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});

	pi.registerCommand("ccstyle", {
		description: "Configure Claude Code style and rich diff options",
		getArgumentCompletions: (prefix) => {
			const topLevel = [
				{ value: "on", label: "on", description: "Enable Claude Code style" },
				{
					value: "compact",
					label: "compact",
					description: "One summary line per assistant message",
				},
				{ value: "off", label: "off", description: "Use Pi's native renderer" },
				{ value: "status", label: "status", description: "Show full configuration" },
				{ value: "diag", label: "diag", description: "Show runtime and patch diagnostics" },
				{ value: "panel", label: "panel", description: "Open interactive settings panel" },
			];
			return topLevel.filter((item) => item.value.startsWith(prefix));
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (!arg || arg === "panel" || arg === "on" || arg === "compact" || arg === "off") {
				if (ctx?.mode !== "tui" || !ctx?.hasUI) {
					ctx.ui?.notify?.("/ccstyle requires TUI mode", "warning");
					return;
				}
				const hooks = ensureTuiInstallation(ctx);
				if (!hooks) return;
				if (!arg || arg === "panel") {
					await showCcstylePanel(
						ctx,
						{ applyStyleMode, refreshCurrentTranscript },
						hooks.toolGrouping,
						compactThinking,
					);
				} else {
					applyStyleMode(arg as CompactStyleMode, ctx, hooks.toolGrouping);
				}
				return;
			}
			if (arg === "status") {
				ctx.ui.notify(`Claude Code style: ${formatConfigStatus(config)}`, "info");
				return;
			}
			if (arg === "diag") {
				const text = formatDiagnostics();
				if (ctx?.mode === "tui" && ctx?.hasUI && typeof ctx.ui?.custom === "function") {
					await showTextPreview(ctx, "ccstyle diag", text);
				} else {
					ctx.ui?.notify?.(text, "info");
				}
				return;
			}
			ctx.ui.notify("Usage: /ccstyle [on|compact|off|status|diag|panel]", "warning");
		},
	});

	pi.on("message_update", async (event) => {
		// 声明期（assistant 消息结束前）就记住工具 id：这段工具行已在等启动，
		// spinner 该转，但 Pi 还没跑 markExecutionStarted。
		if (event.message?.role === "assistant") noteStreamingToolCalls(event.message);
		// transcript 右内缩：容器识别依赖消息组件，首条消息落树后在此补扫
		//（已安装时浅层 BFS 命中即停，开销可忽略）。
		refreshTranscriptGutter(getToolMouseTui());
		// compact-thinking 在 session_start 时于 compact 补丁之上再装一层；
		// 扩展事件先于 interactive-mode 的 updateContent 派发，此处先重新认领。
		if (config.mode === "compact" && event.message?.role === "assistant") {
			compactModeHooks?.assertOwnership();
		}
	});

	// 回到底部按钮的累计计数：离开底部期间每落一块内容 +1。
	pi.on("message_start", async (event) => {
		const role = event.message?.role;
		// toolResult 不单独成块（渲染在工具卡内），跳过以免与工具卡重复计数。
		if (role === "user" || role === "assistant" || role === "custom") noteNewTranscriptItem();
	});

	pi.on("tool_result", (event) => codemodeIo.save(event));

	pi.on("tool_execution_end", async (event) => {
		codemodeIo.end(event);
		retireLiveToolCall(event?.toolCallId);
		if (config.mode !== "compact") return;
		// Agent 等工具收尾后延迟刷新，让 compact-thinking 先落最终态。
		const toolCallId: string | undefined = event?.toolCallId;
		scheduleDeferred(() => {
			compactModeHooks?.refreshToolCallMessage(toolCallId);
		});
	});

	pi.on("session_start", async (event, ctx) => {
		codemodeIo.clear();
		// 配置文件损坏时启动 toast 一次（消费即清，修好后不再打扰）。
		try {
			const loadError = consumeConfigLoadError();
			if (loadError && ctx?.mode === "tui" && ctx?.hasUI) {
				ctx.ui.notify?.(loadError, "warning");
			}
		} catch {
			/* noop */
		}
		// 延后一拍再确认 write 归属：其他扩展同样在各自的 session_start 里注册工具，
		// 本 handler 执行时可能还看不到对方，此时注册会与对方撞名（注册表先到先得），
		// 对方的 write 会被静默丢弃。等所有 session_start 跑完，检测结果才是权威的。
		scheduleDeferred(() => {
			installWriteOverride(pi, writeExecutionMetadata, (owner) => {
				// 冲突可见：对方接管 write 后本插件不再提供富 diff。
				ctx.ui?.notify?.(
					`ccstyle: write 工具已被 ${owner.path || owner.source} 占用，富 diff 已让位`,
					"warning",
				);
			});
		});
		const hooks = ensureTuiInstallation(ctx);
		// 补丁依赖的 Pi 内部接口缺失时提示一次：宁可回退原生渲染，也不静默半坏。
		const compatIssues = drainCompatIssues();
		if (compatIssues.length > 0) {
			const summary = compatIssues.map((issue) => `${issue.feature}: ${issue.missing}`).join(", ");
			// 「发生了什么 + 怎么修」：对齐 hermes error-surface 模式——不只报名字，
			// 给出下一步（降级/升级/查 diag），降低用户把漂移当成插件 bug 的概率。
			ctx.ui?.notify?.(
				`ccstyle: 与当前 Pi 版本不兼容，部分样式已回退原生渲染（${summary}）。` +
					`可 /ccstyle diag 查看详情；若刚升级 Pi，等本扩展更新或暂时 /ccstyle off。`,
				"warning",
			);
		}
		// 撞 patch 主动检测：装了补丁但 updateContent 链顶层不是我们命名的包装器，
		// 说明另一个 UI 扩展后加载接管了渲染（典型：pi-open-tui / pi-ui-extension / pi-diff）。
		// 延迟一拍等所有 session_start 跑完再判断（同 write 归属确认）。
		scheduleDeferred(() => {
			try {
				if (foreignPatchOnAssistant()) {
					ctx.ui?.notify?.(
						"ccstyle: 检测到另一个 UI 扩展压在最外层，工具卡/diff 可能不生效。可 /ccstyle diag 查看补丁链，或卸载冲突扩展。",
						"warning",
					);
				}
			} catch {
				/* 检测失败不打扰 */
			}
		});
		// 鼠标交互独立于渲染层：fullscreen 渲染层让位（hooks undefined）但
		// 工具点击/回到底部适配仍需安装；保持在渲染层安装之后以维持原顺序。
		if (ctx?.mode === "tui" && ctx?.hasUI) installToolMouseInteraction(ctx, mouseOwner);
		// 浏览模式与鼠标交互同为输入监听，跟着一起装。
		installTranscriptMode(ctx);
		if (!hooks) return;
		hooks.toolGrouping.setTheme(ctx.ui.theme);
		setMessageDisplayTheme(ctx.ui.theme);
		setCodeBlockTheme(ctx.ui.theme);
		setStickyPromptTheme(ctx.ui.theme);
		ctx.ui.setStatus("ccstyle", undefined);
		// /resume 与 /reload 进入 session_start 时通常已经挂载了历史组件。
		const tui = getToolMouseTui();
		const wasCompact = config.mode === "compact";
		let mounted = refreshCompactModeComponents(tui);
		hooks.compactMode.sync(ctx);
		refreshTranscriptGutter(tui);
		cancelStartupReplay?.();
		cancelStartupReplay = undefined;
		if (event?.reason === "startup" && wasCompact) {
			cancelStartupReplay = interceptStartupReplay(tui, (chat, render) => {
				cancelStartupReplay = undefined;
				mounted = hooks.compactMode.replayStartup(ctx, chat, render);
				refreshTranscriptGutter(tui);
			});
		}
		scheduleDeferred(() => {
			const currentTui = getToolMouseTui();
			const current = refreshCompactModeComponents(currentTui);
			if (
				wasCompact &&
				config.mode === "compact" &&
				currentTui === tui &&
				mounted.length > 0 &&
				mounted.length === current.length &&
				mounted.every((component, index) => component === current[index])
			) {
				// 同一批组件已重建。compact-thinking 仍可能在 session_start 中改过补丁链。
				hooks.compactMode.assertOwnership();
			} else {
				// 独立启动的历史回放晚于 session_start，须同步新挂载的组件。
				hooks.compactMode.sync(ctx);
			}
			hooks.compactMode.settleIdleRound();
		});
		scheduleSessionRender(() => {
			hooks.toolGrouping.refresh(getToolMouseTui());
			refreshTranscriptGutter(getToolMouseTui());
			// /reload、/resume 在 session_start 之前就重建了 transcript：已挂载的通知卡换上本插件的渲染器。
			refreshSubagentNotifications(getToolMouseTui());
		});
	});

	pi.on("session_compact", async (_event, ctx) => {
		const hooks = ensureTuiInstallation(ctx);
		// Compaction rebuilds the transcript without session_start. Rebind after
		// other TUI extensions may have replaced the root input dispatcher.
		if (ctx?.mode === "tui" && ctx?.hasUI) installToolMouseInteraction(ctx, mouseOwner);
		installTranscriptMode(ctx);
		if (!hooks) return;
		hooks.toolGrouping.setTheme(ctx.ui.theme);
		setMessageDisplayTheme(ctx.ui.theme);
		setCodeBlockTheme(ctx.ui.theme);
		setStickyPromptTheme(ctx.ui.theme);
		syncCompactMode(ctx);
		refreshTranscriptGutter(getToolMouseTui());
		scheduleSessionRender(() => {
			syncCompactMode(ctx);
			hooks.toolGrouping.refresh(getToolMouseTui());
			refreshTranscriptGutter(getToolMouseTui());
		});
	});

	pi.on("session_tree", async (_event, ctx) => {
		// 会话树重建后在当前帧和下一帧各同步一次，替换旧组件引用。
		if (ctx?.mode !== "tui" || !ctx?.hasUI) return;
		syncCompactMode(ctx);
		refreshTranscriptGutter(getToolMouseTui());
		scheduleSessionRender(() => {
			syncCompactMode(ctx);
			refreshTranscriptGutter(getToolMouseTui());
		});
	});

	pi.on("tool_execution_start", async (event, ctx) => {
		codemodeIo.start(event);
		installation?.toolGrouping.setTheme(ctx.ui.theme);
		setCodeBlockTheme(ctx.ui.theme);
		noteNewTranscriptItem();
	});

	pi.on("turn_end", async () => {
		clearLiveToolCalls();
	});

	pi.on("agent_end", async () => {
		clearLiveToolCalls();
	});
	pi.on("agent_settled", async () => {
		// 重试/恢复/排队续跑都结束后再收口，避免把还要继续的回合提前标成已结束。
		// 这轮跑完：末尾回合没有正文收口（纯工具回合）就一直挂着 Running。
		compactModeHooks?.settleFinishedRound();
	});

	pi.on("session_shutdown", async () => {
		cancelDeferredSessionWork();
		writeExecutionMetadata.clear();
		codemodeIo.clear();
		// 会话结束就清空，不能等 installation 早退判断；残留的 id 会让下一会话误转。
		clearLiveToolCalls();
		// 鼠标交互独立于渲染层：fullscreen 下 installation 为 undefined，
		// 但 onTerminalInput 监听与 handleViewportInput 包装仍需释放。
		teardownToolMouseInteraction(mouseOwner);
		// 右内缩是实例级包装，独立于渲染层所有权，在守卫前统一释放。
		disposeTranscriptGutter();
		// Ctrl+O 浏览模式同样独立于渲染层所有权。
		teardownTranscriptMode();
		const current = installation;
		if (current?.defaultMode.isOwner() !== true) return;
		current.defaultMode.shutdown();
		current.toolGrouping.shutdown();
		current.disposeToolExpandedBackground();
		// 打点段落在 compact 之外层：先拆，把 updateContent 还给 compact，再拆 compact。
		current.disposeStreamThrottle();
		current.disposeDottedParagraphs();
		current.compactMode.shutdown();
		compactModeHooks = undefined;
		current.disposeMessageDisplay();
		current.disposeUserMessage();
		current.disposeSubagentNotificationRenderer();
		disposeStickyPromptPatches();
		clearAllAnimations();
		installation = undefined;
	});
}

// ---- 对外导出：入口/测试实际消费的符号 ----
export { getCompactThinkingConfig } from "../config/config.ts";
export {
	preservesOriginalRenderer,
	shouldRenderRichDiff,
} from "./default-mode.ts";
export { installToolMouseInteraction } from "./mouse/interaction.ts";
export {
	isMcpToolDefinition,
	mcpToolTitle,
} from "./tool/mcp-title.ts";
export { SHOW_MORE_LABEL } from "./tool/result.ts";
export {
	ExpandedToolIoView,
	ExpandedToolResultText,
	formatToolInputArgs,
} from "./tool/tool-io.ts";
