import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { initTheme, SessionManager, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { config } from "../extensions/config/config.ts";
import { installDefaultMode } from "../extensions/renderer/default-mode.ts";
import { WriteExecutionMetadataStore } from "../extensions/renderer/tool/diff/index.ts";
import { stripAnsi } from "../extensions/utils/ansi-text.ts";

const fixture = fileURLToPath(
	new URL("./fixtures/session-replay/review-2-6.jsonl", import.meta.url),
);

test("示例会话：从 Pi 历史消息还原并展开工具卡", async (t) => {
	initTheme("dark");
	const session = SessionManager.open(fixture);
	const previousLimit = config.expandedOutputMaxLines;
	const previousMode = config.mode;
	config.expandedOutputMaxLines = 40;
	config.mode = "on";
	const hooks = installDefaultMode(new WriteExecutionMetadataStore());
	try {
		const cards = new Map<string, ToolExecutionComponent>();
		const bodies = new Map<string, string>();
		const ui = { requestRender() {} };
		for (const message of session.buildSessionContext().messages) {
			if (message.role === "assistant") {
				for (const call of message.content) {
					if (call.type !== "toolCall") continue;
					const card = new ToolExecutionComponent(
						call.name,
						call.id,
						call.arguments,
						{},
						undefined,
						ui as any,
						session.getCwd(),
					);
					cards.set(call.id, card);
				}
			} else if (message.role === "toolResult") {
				const card = cards.get(message.toolCallId);
				assert.ok(card, message.toolCallId);
				card.updateResult(message);
				card.setExpanded(true);
				const rendered = stripAnsi(card.render(120).join("\n"));
				const output = rendered.split("└ Output")[1];
				assert.ok(output, rendered);
				bodies.set(message.toolCallId, output);
			}
		}
		await t.test("完整显示 19 位订单 ID", () => {
			assert.match(bodies.get("demo-json") ?? "", /9223372036854775807/);
		});
		await t.test("反序完成的任务回执显示在各自的输入下", () => {
			const body = bodies.get("demo-tasks") ?? "";
			assert.match(body, /subject: Alpha[\s\S]*Output: Task #1 created successfully: Alpha/);
			assert.match(body, /subject: Beta[\s\S]*Output: Task #2 created successfully: Beta/);
			assert.doesNotMatch(body, /output unavailable|Script output:/);
		});
		await t.test("显示 read 记录的错误路径", () => {
			assert.match(bodies.get("demo-read") ?? "", /Error:\s*ENOENT: missing-demo\.txt/);
		});
	} finally {
		hooks.shutdown();
		config.mode = previousMode;
		config.expandedOutputMaxLines = previousLimit;
	}
});
