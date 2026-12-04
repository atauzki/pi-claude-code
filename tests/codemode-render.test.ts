import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";

import { config } from "../extensions/config/config.ts";
import { installDefaultMode } from "../extensions/renderer/default-mode.ts";
import claudeCodeStyleExtension from "../extensions/renderer/index.ts";
import {
	codemodeCollapsedLines,
	codemodeExpandedBody,
	codemodeOutputLineCount,
	codemodeOutputText,
	codemodeSummaryParts,
	createCodemodeResultComponent,
	highlightCodeSummary,
} from "../extensions/renderer/tool/codemode.ts";
import { CodemodeIoStore } from "../extensions/renderer/tool/codemode-io.ts";
import {
	codemodeOutputHash,
	formatCodemodeScriptOutput,
	historicalCodemodeOutputs,
} from "../extensions/renderer/tool/codemode-output.ts";
import { printedCalls } from "../extensions/renderer/tool/codemode-script-order.ts";
import { WriteExecutionMetadataStore } from "../extensions/renderer/tool/diff/index.ts";
import { toolCallSummary } from "../extensions/renderer/tool/names.ts";
import { refreshTranscriptComponent } from "../extensions/renderer/transcript-refresh.ts";

initTheme("dark");

const theme = { fg: (_color: string, text: string) => text } as any;

const HEADER = "Script completed\nWall time 1.9 seconds\nOutput:\n";

const call = (over: Record<string, unknown> = {}) => ({
	id: "c/1",
	name: "ffgrep",
	args: '{"pattern":"mcp","path":"src/"}',
	status: "ok",
	durationMs: 31,
	...over,
});

const result = (over: Record<string, unknown> = {}, calls: unknown[] = [call()]) => ({
	content: [
		{ type: "text", text: HEADER },
		{ type: "text", text: "--- grep ---\nnames.ts" },
	],
	details: { calls },
	isError: false,
	...over,
});

test("输出正文：脚本头只切整块，折叠摘要不再多算 3 行", () => {
	assert.equal(codemodeOutputText(result()), "--- grep ---\nnames.ts");
	assert.equal(codemodeOutputLineCount(result()), 2);
	// 头与正文同一块时不切（与 pi 原生一致，头始终是独立 content 块）
	const glued = { content: [{ type: "text", text: `${HEADER}--- grep ---` }] };
	assert.equal(codemodeOutputLineCount(glued), 4);
});

test("脚本输出：bash 结果还原命令正文和退出信息，JSON 不进入展开卡片", () => {
	const output = result({
		content: [
			{ type: "text", text: HEADER },
			{
				type: "text",
				text: JSON.stringify({
					output: "first line\n\x1b[31msecond line\x1b[0m\n",
					truncated: true,
					exit_code: 2,
					wall_time_seconds: 0.2,
					full_output_path: "/tmp/command-output.txt",
				}),
			},
		],
	});
	const body =
		"[exit code 2]\n[output truncated]\nFull output: /tmp/command-output.txt\nfirst line\nsecond line";
	assert.equal(codemodeOutputText(output), body);
	assert.equal(codemodeOutputLineCount(output), 5);
	assert.equal(codemodeExpandedBody({ ...output, details: { calls: [] } }), body);
});

test("脚本输出：解析 Pi 合并后的编号文本与 console，保留普通文本和脚本错误", () => {
	const output = result({
		content: [
			{ type: "text", text: HEADER.replace("completed", "failed") },
			{
				type: "text",
				text: [
					"==> text 1/2 <==",
					"[notes] ordinary text",
					"==> text 2/2 <==",
					JSON.stringify({ files: ["one.ts", "two.ts"], nested: { ok: true } }),
					"<console_output>",
					JSON.stringify({ count: 2 }),
					"log text",
					"</console_output>",
					"Script error:",
					"Error: boom",
				].join("\n"),
			},
		],
	});
	assert.equal(
		codemodeOutputText(output),
		"[notes] ordinary text\n\nfiles:\n  - one.ts\n  - two.ts\nnested:\n  ok: true\n\nConsole:\ncount: 2\nlog text\n\nScript error:\nError: boom",
	);
	const fragment = '{"output":"not a complete object…';
	assert.equal(codemodeOutputText({ content: [{ type: "text", text: fragment }] }), fragment);
});

test("含会被 Number 改写的数字时，脚本和 console 保留整项原文", () => {
	for (const number of [
		"9223372036854775807",
		"0.123456789012345678901",
		"-0",
		"1e400",
		"1e-400",
	]) {
		const raw = `[
  {"value":${number}},
  {"count":2}
]`;
		assert.equal(formatCodemodeScriptOutput(raw, false), raw);
		assert.equal(
			formatCodemodeScriptOutput(`<console_output>\n${raw}\n</console_output>`, false),
			`Console:\n${raw}`,
		);
	}
});

test("历史 fulfilled 批次逐项回退，邻项仍按原逻辑格式化", () => {
	const raw = '{"status":"fulfilled","value":{"id":9223372036854775807}}';
	const batch = `==> text 1/2 <==\n${raw}\n==> text 2/2 <==\n{"status":"fulfilled","value":{"count":2}}`;
	assert.deepEqual(
		historicalCodemodeOutputs(
			batch,
			"await Promise.allSettled([tools.bash({command:'x'}),tools.read({path:'f'})]).then(rs=>rs.forEach(text));",
			[{ name: "bash" }, { name: "read" }],
		),
		[
			{ callIndex: 0, output: raw },
			{ callIndex: 1, output: "count: 2" },
		],
	);
});

test("含大整数的整项只按原文去重，跳过压紧和嵌套匹配", () => {
	const raw = '[ {"status":"fulfilled","value":{"id":9007199254740993}} ]';
	const seen: string[] = [];
	const output = formatCodemodeScriptOutput(raw, false, (source) => {
		seen.push(source);
		return source === '{"id":9007199254740992}';
	});
	assert.deepEqual(seen, [raw]);
	assert.equal(output, raw);
	assert.equal(
		formatCodemodeScriptOutput(raw, false, (source) => source === raw),
		"",
	);
});

test("脚本输出：乱序返回的子调用按 ID 归位，恢复会话后仍显示", () => {
	const store = new CodemodeIoStore();
	const parent = { toolName: "codemode", toolCallId: "c" };
	store.start({ ...parent, type: "tool_execution_start", args: {} });
	const entries = ["alpha", "beta"].map((text, i) => ({
		id: `c/${i + 1}`,
		command: `echo ${text}`,
		result: { output: `${text}\n`, exit_code: 0, truncated: false, wall_time_seconds: 0.1 },
	}));
	for (const entry of entries) {
		store.start({
			type: "tool_execution_start",
			toolName: "bash",
			toolCallId: entry.id,
			parentToolCallId: "c",
			args: { command: entry.command },
		});
	}
	for (const entry of [...entries].reverse()) {
		store.end({
			type: "tool_execution_end",
			toolName: "bash",
			toolCallId: entry.id,
			parentToolCallId: "c",
			isError: false,
			result: { content: [], structuredContent: entry.result },
		});
	}
	const script = [
		...entries.toReversed().map((entry) => ({ status: "fulfilled", value: entry.result })),
		{ summary: "keep me" },
	];
	const original = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: JSON.stringify(script) },
			],
		},
		entries.map((entry) =>
			call({ id: entry.id, name: "bash", args: JSON.stringify({ command: entry.command }) }),
		),
	);
	const saved = store.save({
		...parent,
		type: "tool_result",
		input: {},
		content: [],
		details: original.details,
		isError: false,
	});
	assert.ok(saved);
	const live = codemodeExpandedBody(original, store.getCalls(parent.toolCallId));
	store.clear();
	const restored = codemodeExpandedBody(JSON.parse(JSON.stringify({ ...original, ...saved })));
	assert.equal(restored, live);
	assert.match(
		restored,
		/Input: command: echo alpha\n {2}Output: alpha[\s\S]*Input: command: echo beta\n {2}Output: beta/,
	);
	assert.doesNotMatch(restored, /Script output:|summary: keep me/);
});

test("展开卡片在实时与回放中只显示子调用输出", () => {
	const id = "c/1";
	const json = '{"ids":[101,102,103]}';
	const hash = codemodeOutputHash(json)!;
	const captured = { input: "(empty)", output: "查到 3 项", hashes: [hash] };
	const original = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: json },
			],
		},
		[call({ id, name: "lookup", args: "{}" })],
	);
	for (const code of ["text(await tools.lookup({}));", undefined]) {
		const live = codemodeExpandedBody(original, new Map([[id, captured]]), false, code);
		const saved = codemodeExpandedBody(
			{ ...original, details: { ...original.details, ccstyleCallOutputs: { [id]: captured } } },
			undefined,
			false,
			code,
		);
		assert.equal(saved, live);
		assert.match(live, /Output: 查到 3 项$/);
		assert.doesNotMatch(live, /Script output:|ids:/);
	}
});

test("匹配子调用输出时，脚本标题不混入正文", () => {
	const id = "c/1";
	const captured = {
		input: "command: echo abc",
		output: "abc",
		hashes: [codemodeOutputHash("abc")!],
	};
	const script = "--- Expected value ---\nabc\nCommand: echo abc\nabc";
	const original = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: script },
			],
		},
		[call({ name: "bash", args: '{"command":"echo abc"}' })],
	);
	const live = codemodeExpandedBody(original, new Map([[id, captured]]));
	const saved = codemodeExpandedBody({
		...original,
		details: { ...original.details, ccstyleCallOutputs: { [id]: captured } },
	});
	assert.equal(live, saved);
	assert.match(live, /Output: abc$/);
	assert.doesNotMatch(live, /Expected value|Script output:/);
});

test("脚本打印切片时保留子调用截断提示", () => {
	const full = "x".repeat(9_000);
	const captured = {
		input: "path: long",
		output: `${full.slice(0, 4096)}\n… (output truncated)`,
		hashes: [codemodeOutputHash(full)!],
	};
	const code =
		"for (const [i,r] of (await Promise.allSettled([tools.read({path:'long'})])).entries()) {const value=r.value ?? r.reason; if(i===0){store('whole',value);text(typeof value==='string'?value.slice(0,5000):value);}else text(value);}";
	const slice = full.slice(0, 5000);
	const original = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: slice },
			],
		},
		[call({ name: "read", args: '{"path":"long"}' })],
	);
	const live = codemodeExpandedBody(original, new Map([["c/1", captured]]), false, code);
	const saved = codemodeExpandedBody(
		{ ...original, details: { ...original.details, ccstyleCallOutputs: { "c/1": captured } } },
		undefined,
		false,
		code,
	);
	assert.equal(live, saved);
	assert.match(live, /… \(output truncated\)$/);
	assert.doesNotMatch(live, /Script output:/);
	assert.match(codemodeExpandedBody(original, undefined, false, code), /output unavailable/);
});

test("命令标题相同时也不以脚本打印的统计覆盖正文", () => {
	const script = "Command: echo abc\nabc\nCommand: echo abc\ncharacters: 3";
	const body = codemodeExpandedBody(
		result(
			{
				content: [
					{ type: "text", text: HEADER },
					{ type: "text", text: script },
				],
			},
			[call({ name: "bash", args: '{"command":"echo abc"}' })],
		),
		new Map([["c/1", { input: "echo abc", output: "abc" }]]),
	);
	assert.match(body, /Output: abc$/);
	assert.doesNotMatch(body, /Script output:|characters: 3/);
});

test("脚本输出：旧记录有明确命令标题时恢复对应输出", () => {
	const body = codemodeExpandedBody(
		result(
			{
				content: [
					{ type: "text", text: HEADER },
					{ type: "text", text: "script note\n--- echo beta ---\nbeta\n--- echo alpha ---\nalpha" },
				],
			},
			[
				call({ id: "c/1", name: "bash", args: '{"command":"echo alpha"}' }),
				call({ id: "c/2", name: "bash", args: '{"command":"echo beta"}' }),
			],
		),
	);
	assert.match(
		body,
		/Input: command: echo alpha\n {2}Output: alpha[\s\S]*Input: command: echo beta\n {2}Output: beta/,
	);
	assert.doesNotMatch(body, /Script output:|script note/);
});

test("脚本输出：按源码确认顺序后才拆分旧版 Bash fulfilled 批次", () => {
	const calls = [
		call({ name: "bash", args: '{"command":"first"}' }),
		call({ id: "c/2", name: "bash", args: '{"command":"second"}' }),
	];
	const items = ["first", "second"].map(
		(label, i) =>
			`==> text ${i + 1}/2 <==\n${JSON.stringify({
				status: "fulfilled",
				value: {
					output: `${label} stdout\n${label.repeat(1_900)}\n`,
					exit_code: 0,
					truncated: false,
					wall_time_seconds: 0.1,
				},
			})}`,
	);
	const recorded = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: items.join("\n") },
			],
		},
		calls,
	);
	assert.ok(items.join("\n").length > 16_384);
	const code =
		"await Promise.allSettled([tools.bash({command:`first`,timeout:20}), tools.bash({command:`second`,timeout:20})]).then(r=>r.forEach(text));";
	const recovered = codemodeExpandedBody(recorded, undefined, false, code);
	assert.match(
		recovered,
		/Input: command: first\n {2}Output:\n {4}first stdout[\s\S]*Input: command: second\n {2}Output:\n {4}second stdout/,
	);
	assert.doesNotMatch(recovered, /Script output:|output unavailable/);

	const reordered = codemodeExpandedBody(
		recorded,
		undefined,
		false,
		code.replace("r.forEach", "r.reverse().forEach"),
	);
	assert.match(reordered, /Output: \(output unavailable\)/);
	assert.doesNotMatch(reordered, /Script output:|first stdout|second stdout/);
	const mismatchedIds = result({ content: recorded.content }, [...calls].reverse());
	assert.match(codemodeExpandedBody(mismatchedIds, undefined, false, code), /output unavailable/);
});

test("脚本输出：旧记录恢复串行工具与命令数组打印的 stdout", () => {
	const code =
		"text(await tools.TaskGet({taskId:'1'})); const cmds=[String.raw`first`, `second`]; await Promise.allSettled(cmds.map(command=>tools.bash({command,timeout:20}))).then(rs=>rs.forEach(r=>text(r.value?.output ?? r)));";
	const recorded = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{
					type: "text",
					text: '==> text 1/3 <==\nTask #1\n==> text 2/3 <==\n{"literal":true}\n==> text 3/3 <==\nsecond stdout',
				},
			],
		},
		[
			call({ name: "TaskGet", args: '{"taskId":"1"}' }),
			call({ id: "c/2", name: "bash", args: '{"command":"first"}' }),
			call({ id: "c/3", name: "bash", args: '{"command":"second"}' }),
		],
	);
	const body = codemodeExpandedBody(recorded, undefined, false, code);
	assert.match(
		body,
		/Output: Task #1[\s\S]*Output: \{"literal":true\}[\s\S]*Output: second stdout/,
	);
	assert.doesNotMatch(body, /Script output:|output unavailable/);
	assert.match(
		codemodeExpandedBody(
			recorded,
			undefined,
			false,
			code.replace("cmds.map", "cmds.reverse().map"),
		),
		/output unavailable/,
	);
});

test("脚本输出：并行创建任务的结果按唯一标题匹配", () => {
	const code =
		"await Promise.all(subjects.map(async subject=>text(await tools.TaskCreate({subject}))));";
	const raw =
		"==> text 1/2 <==\nTask #2 created successfully: second\n==> text 2/2 <==\nTask #1 created successfully: first";
	const recorded = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: raw },
			],
			nestedCalls: {
				calls: [
					{ id: "c/1", arguments: { subject: "first" } },
					{ id: "c/2", arguments: { subject: "second" } },
				],
			},
		},
		[call({ name: "TaskCreate" }), call({ id: "c/2", name: "TaskCreate" })],
	);
	const body = codemodeExpandedBody(recorded, undefined, false, code);
	assert.match(
		body,
		/Input: subject: first\n {2}Output: Task #1[^\n]*\n[\s\S]*Input: subject: second\n {2}Output: Task #2/,
	);
	assert.doesNotMatch(body, /Script output:|output unavailable/);
});

test("脚本输出：旧记录按 for…of 的打印顺序匹配任务数组和追加调用", () => {
	const code = `// @options: {"timeout_ms":40000}
const root = 'src/';
const files = [[root + 'one.ts', 1], [root + 'two.ts', 2]];
const jobs = files.map(([path, offset]) => tools.read({path, offset}));
jobs.push(tools.bash({command:'echo third'}));
for (const r of await Promise.allSettled(jobs)) text(r.value ?? String(r.reason));`;
	assert.deepEqual(printedCalls(code, 3), [
		{ name: "read", projection: "value" },
		{ name: "read", projection: "value" },
		{ name: "bash", projection: "value" },
	]);
	assert.equal(
		printedCalls(code.replace("allSettled(jobs)", "allSettled(jobs.reverse())"), 3),
		undefined,
	);
	assert.equal(
		printedCalls(
			"const jobs = [tools.read({path:'one'}), tools.read({path:'two'})]; for (const r of await Promise.allSettled(jobs)) text(r.value ?? r.reason); text('summary');",
			2,
		),
		undefined,
	);
});

test("历史 Bash：恢复先等待再按顺序打印的 stdout，包括空输出", () => {
	const code = `const rs = await Promise.allSettled([tools.bash({command:"first"}), tools.bash({command:"second"})]); for (const r of rs) text(r.status==='fulfilled'?r.value.output:String(r.reason));`;
	const entry = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: "==> text 1/2 <==\n==> text 2/2 <==\nsecond stdout" },
			],
		},
		[
			call({ name: "bash", args: '{"command":"first"}' }),
			call({ id: "c/2", name: "bash", args: '{"command":"second"}' }),
		],
	);
	const body = codemodeExpandedBody(entry, undefined, false, code);
	assert.match(body, /Input: command: first\n\n✓ bash/);
	assert.match(body, /second\n {2}Output: second stdout/);
	assert.doesNotMatch(body, /output unavailable|Script output:/);
	assert.equal(printedCalls(code.replace("of rs)", "of rs.reverse())"), 2), undefined);
});

test("历史 Bash：按索引恢复带标题和退出码的批次", () => {
	const code = `const checks = [['first title', 'printf alpha'], ['second title', 'exit 2']];
const rs = await Promise.allSettled(checks.map(([,command])=>tools.bash({command})));
for(let i=0;i<rs.length;i++){const r=rs[i];text(\`\${checks[i][0]}\\n\${r.status==='fulfilled'?\`\${r.value.output.trimEnd()}\\nExit \${r.value.exit_code}\`:String(r.reason)}\`);}`;
	const recorded = result(
		{
			content: [
				{ type: "text", text: HEADER },
				{
					type: "text",
					text: "==> text 1/2 <==\nfirst title\nalpha\nExit 0\n==> text 2/2 <==\nsecond title\n\nExit 2",
				},
			],
		},
		[
			call({ name: "bash", args: '{"command":"printf alpha"}' }),
			call({ id: "c/2", name: "bash", args: '{"command":"exit 2"}' }),
		],
	);
	const body = codemodeExpandedBody(recorded, undefined, false, code);
	assert.match(body, /Input: command: printf alpha\n {2}Output: alpha/);
	assert.match(body, /Input: command: exit 2\n {2}Output: \[exit code 2\]/);
	assert.doesNotMatch(body, /title|output unavailable|no output/);
	assert.equal(printedCalls(code.replace("r=rs[i]", "r=rs[0]"), 2), undefined);
	assert.equal(printedCalls(code.replace("i<rs.length", "i<checks.length"), 2), undefined);
});

test("实时 Bash 空 stdout 持久化为空，回放时不会渲染结构化对象", () => {
	const store = new CodemodeIoStore();
	const parent = { toolName: "codemode", toolCallId: "c" };
	const child = { toolName: "bash", toolCallId: "c/1", parentToolCallId: "c" };
	store.start({ ...parent, type: "tool_execution_start", args: {} });
	store.start({ ...child, type: "tool_execution_start", args: { command: "true" } });
	store.end({
		...child,
		type: "tool_execution_end",
		isError: false,
		result: {
			content: [{ type: "text", text: "(no output)" }],
			structuredContent: { output: "", truncated: false, exit_code: 0, wall_time_seconds: 0 },
		},
	});
	const entry = result({ content: [{ type: "text", text: HEADER }] }, [
		call({ name: "bash", args: '{"command":"true"}' }),
	]);
	const persisted = store.save({
		...parent,
		type: "tool_result",
		input: {},
		content: [{ type: "text", text: HEADER }],
		details: entry.details,
		isError: false,
	});
	assert.ok(persisted);
	const live = codemodeExpandedBody(entry, store.getCalls(parent.toolCallId));
	assert.match(live, /Input: command: true$/);
	assert.equal(codemodeExpandedBody({ ...entry, ...persisted }), live);
});

test("Bash 空 stdout 的历史预览不产生占位，保留非零退出码和新版真实正文", () => {
	const calls = [
		call({ name: "bash", args: '{"command":"true"}' }),
		call({ id: "c/2", name: "bash", args: '{"command":"exit 2"}' }),
		call({ id: "c/3", name: "bash", args: '{"command":"printf literal"}' }),
	];
	const body = codemodeExpandedBody(
		result({
			content: [
				{ type: "text", text: HEADER },
				{ type: "text", text: "declare const tools: Definition;" },
			],
			details: {
				calls,
				ccstyleCallOutputs: {
					"c/1": { output: "(no output)" },
					"c/2": { output: "[exit code 2]\n(no output)" },
					"c/3": { output: "(no output)", bash: true },
				},
			},
		}),
	);
	assert.match(body, /Input: command: true\n\n✓ bash/);
	assert.match(body, /Input: command: exit 2\n {2}Output: \[exit code 2\]\n\n✓ bash/);
	assert.match(body, /Input: command: printf literal\n {2}Output: \(no output\)$/);
	assert.doesNotMatch(body, /declare const tools|Script output:|output unavailable/);
});

test("历史输出：兼容旧预览和来源哈希，保留冲突标记", () => {
	const calls = [call({ name: "bash" }), call({ id: "c/2", name: "bash" })];
	const hash = codemodeOutputHash("second stdout")!;
	const entry = result({
		content: [
			{ type: "text", text: HEADER },
			{ type: "text", text: "second stdout" },
		],
		details: {
			calls,
			ccstyleChildPreviews: { "c/1": { output: "first stdout" } },
			ccstyleOutputSources: { [hash]: "c/2" },
		},
	});
	assert.match(codemodeExpandedBody(entry), /Output: first stdout[\s\S]*Output: second stdout/);
	const ambiguous = {
		...entry,
		details: {
			...entry.details,
			ccstyleOutputSources: { [hash]: null },
			ccstyleCallOutputs: { "c/2": { hashes: [hash] } },
		},
	};
	const ambiguousBody = codemodeExpandedBody(ambiguous);
	assert.match(ambiguousBody, /Output: \(output unavailable\)/);
	assert.doesNotMatch(ambiguousBody, /Script output:|second stdout/);
});

test("重载工具卡：先构建的原生工具切换到配对后的展开视图", () => {
	const previousMode = config.mode;
	const tool = new ToolExecutionComponent(
		"codemode",
		"c",
		{ code: "const r = await tools.read({path:'first.txt'}); text(r);" },
		{},
		undefined,
		{ theme, requestRender() {}, setStatus() {} } as any,
		process.cwd(),
	);
	tool.updateResult(
		result(
			{
				content: [
					{ type: "text", text: HEADER },
					{ type: "text", text: "saved read output" },
				],
			},
			[call({ name: "read", args: '{"path":"first.txt"}' })],
		),
	);
	const native = tool.render(120).join("\n");
	assert.match(native, /saved read output/);
	assert.doesNotMatch(native, /Output: saved read output/);
	config.mode = "on";
	const hooks = installDefaultMode(new WriteExecutionMetadataStore());
	try {
		refreshTranscriptComponent(tool);
		tool.setExpanded(true);
		assert.match(
			tool
				.render(120)
				.join("\n")
				.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""),
			/Output: saved read output/,
		);
		config.mode = "off";
		refreshTranscriptComponent(tool);
		assert.match(tool.render(120).join("\n"), /saved read output/);
	} finally {
		hooks.shutdown();
		config.mode = previousMode;
	}
});

/** 汇总行是片段用 ` · ` 拼的，测试里拼回字符串更好读。 */
const summaryText = (calls: any[], outputLines: number, running: boolean) =>
	codemodeSummaryParts(calls, outputLines, running).join(" · ");

test("汇总文案：运行中报进度，完成后报条数/失败数/输出行数", () => {
	assert.equal(summaryText([], 0, false), "Done");
	assert.equal(summaryText([call()], 0, false), "1 call");
	assert.equal(summaryText([call(), call()], 1, false), "2 calls · 1 line output");
	assert.equal(
		summaryText([call({ status: "error" }), call()], 2, false),
		"2 calls · 1 failed · 2 lines output",
	);
	assert.equal(
		summaryText([call({ status: "running" }), call({ status: "ok" })], 0, true),
		"1 call running · 1 done",
	);
	assert.equal(summaryText([], 0, true), "running…");
});

test("折叠态：子调用带 detail 时接在标题后（与工具组行一致）", () => {
	const lines = codemodeCollapsedLines({
		result: result({}, [call({ name: "read", args: '{"path":"src/a.ts","offset":10,"limit":1}' })]),
		theme,
		running: false,
		isError: false,
		width: 100,
	});
	assert.equal(lines[0], " ├ ✓ Read src/a.ts (offset=10, limit=1) 31ms");
});

test("折叠态：子调用全用 ├，最后一行用 └ 收汇总", () => {
	const lines = codemodeCollapsedLines({
		result: result(),
		theme,
		running: false,
		isError: false,
		width: 100,
	});
	assert.deepEqual(lines, [
		' ├ ✓ Ffgrep "mcp" in src/ 31ms',
		" └ 1 call · 2 lines output · click to show more",
	]);
});

test("折叠态：运行中用转轮帧，汇总报 running", () => {
	const lines = codemodeCollapsedLines({
		result: result({}, [
			call({ status: "running", durationMs: undefined }),
			call({ id: "c/2", name: "fffind", args: '{"pattern":"mcp"}', status: "running" }),
		]),
		theme,
		running: true,
		isError: false,
		width: 100,
	});
	assert.match(lines[0]!, /^ {1}├ \S Ffgrep "mcp" in src\/$/);
	assert.equal(lines[2], " └ 2 calls running");
});

test("折叠态：子调用过多时只列最近 8 条", () => {
	const many = Array.from({ length: 11 }, (_, i) =>
		call({
			id: `c/${i + 1}`,
			name: "read",
			args: `{"path":"src/f${i + 1}.ts"}`,
			status: "ok",
			durationMs: 5 + i,
		}),
	);
	const lines = codemodeCollapsedLines({
		result: result({}, many),
		theme,
		running: false,
		isError: false,
		width: 100,
	});
	assert.equal(lines[0], " ├ … 3 earlier calls");
	assert.equal(lines.length, 10);
	assert.match(lines[1]!, /^ {1}├ ✓ Read src\/f4\.ts 8ms$/);
	assert.equal(lines[9], " └ 11 calls · 2 lines output · click to show more");
});

test("折叠态：没有子调用时补一行代码摘要，汇总用 └ 收尾", () => {
	const lines = codemodeCollapsedLines({
		result: result({}, []),
		theme,
		running: false,
		isError: true,
		width: 160,
		code: "const rows = scan()\nconst hits = grep(rows)\nreturn write(hits)",
	});
	const plain = (line: string) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
	// 语句逐行用 │ 列出，3 行脚本不超过 expandedInputMaxLines（默认 5）。
	assert.equal(plain(lines[0]!), " │ const rows = scan()");
	assert.equal(plain(lines[1]!), " │ const hits = grep(rows)");
	assert.equal(plain(lines[2]!), " │ return write(hits)");
	assert.equal(lines[3], " └ 2 lines output · click to show more");
});

test("折叠态：没有子调用也没有脚本时不画衔接符", () => {
	const lines = codemodeCollapsedLines({
		result: result({}, []),
		theme,
		running: false,
		isError: true,
		width: 100,
	});
	assert.deepEqual(lines, [" 2 lines output · click to show more"]);
});

test("代码摘要着色：关键字与字符串上色，剥掉 ANSI 后与原文一致", () => {
	const summary = 'return rows.filter((row) => row.includes("a"))';
	const colored = highlightCodeSummary(summary);
	assert.match(colored, /\x1b\[/, "应带 ANSI 着色");
	assert.equal(colored.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""), summary);
});

/** 与 pi 的 previewArgs 同口径：超 200 字符的紧凑 JSON 从尾部切掉，补 "..."。 */
const previewArgs = (args: unknown) => {
	const json = JSON.stringify(args) ?? "";
	return json.length > 200 ? `${json.slice(0, 197)}...` : json;
};

test("折叠态：截断的子调用参数仍能取到 path（issue 46 截图里的 edit 行）", () => {
	const raw = previewArgs({
		path: "README.en.md",
		edits: [
			{
				oldText: "./test.bat # or pi -e .",
				newText:
					"./test.sh # macOS/Linux: load the local checkout, then restore\ntest.bat  # Windows: same\n# one-off run without touching settings: pi -e .",
			},
		],
	});
	assert.ok(raw.length === 200 && raw.endsWith("..."), "precondition: pi 截断过");
	assert.throws(() => JSON.parse(raw), "precondition: 截断串本身解析不了");
	const lines = codemodeCollapsedLines({
		result: result({}, [call({ name: "edit", args: raw })]),
		theme,
		running: false,
		isError: false,
		width: 120,
	});
	assert.match(lines[0]!, /^ {1}├ ✓ Edit README\.en\.md 31ms$/);
});

test("折叠态：截断的检索参数恢复出 pattern，路径范围照旧", () => {
	const raw = previewArgs({
		pattern: "mcp",
		path: "src/",
		glob: "**/*.ts",
		extra: "x".repeat(200),
	});
	const lines = codemodeCollapsedLines({
		result: result({}, [call({ args: raw })]),
		theme,
		running: false,
		isError: false,
		width: 120,
	});
	assert.match(lines[0]!, /^ {1}├ ✓ Ffgrep "mcp" in src\/ 31ms$/);
});

test("汇总片段：宽度不够时从尾部丢，不断词", () => {
	const lines = codemodeCollapsedLines({
		result: result({}, [call(), call({ id: "c/2", status: "error" })]),
		theme,
		running: false,
		isError: true,
		width: 60,
	});
	assert.equal(lines.at(-1), " └ 2 calls · 1 failed · click to show more");
});

test("展开正文：历史记录显示输入字段、已保存的错误及脚本失败", () => {
	const body = codemodeExpandedBody({
		content: [
			{ type: "text", text: HEADER.replace("completed", "failed") },
			{ type: "text", text: "declare const tools: unknown;\n\nScript error:\nscript boom" },
		],
		details: {
			calls: [
				call(),
				call({
					id: "c/2",
					name: "fffind",
					args: '{"pattern":"mcp"}',
					status: "error",
					error: "boom\nbang",
				}),
			],
			fullOutputPath: "C:\\tmp\\out.txt",
		},
		nestedCalls: {
			calls: [{ id: "c/1", arguments: { path: "src/", pattern: "mcp", glob: "*.ts" } }],
		},
	});
	assert.equal(
		body,
		[
			"✓ ffgrep 31ms",
			"  Input:",
			"    path: src/",
			"    pattern: mcp",
			"    glob: *.ts",
			"  Output: (output unavailable)",
			"",
			"✗ fffind 31ms",
			"  Input: pattern: mcp",
			"  Error:",
			"    boom",
			"    bang",
			"",
			"Script error:",
			"script boom",
			"",
			"Full output: C:\\tmp\\out.txt",
		].join("\n"),
	);
});

test("历史推断的失败正文只在保存、实时和 call.error 都缺失时使用", () => {
	const code = "await Promise.allSettled([tools.read({path:'f'})]).then(rs=>rs.forEach(text));";
	const replay = (error?: string, saved?: string, live?: string) =>
		codemodeExpandedBody(
			{
				content: [
					{ type: "text", text: HEADER },
					{ type: "text", text: '{"status":"rejected","reason":{}}' },
				],
				details: {
					calls: [call({ name: "read", status: "error", error })],
					ccstyleCallOutputs: { "c/1": { output: saved } },
				},
			},
			live === undefined ? undefined : new Map([["c/1", { input: "f", output: live }]]),
			false,
			code,
		);
	assert.match(replay(), /status: rejected/);
	assert.match(replay("call failed"), /Error: call failed$/);
	assert.match(replay("call failed", "saved failure"), /Error: saved failure$/);
	assert.match(replay("call failed", "saved failure", "live failure"), /Error: live failure$/);
	assert.match(
		replay("call failed", "saved failure\n… (output truncated)"),
		/saved failure\n +… \(output truncated\)$/,
	);
});

test("展开工具卡：并行子调用按 ID 配对输入输出，脚本未打印的结果也可见", async () => {
	const previousMode = config.mode;
	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	claudeCodeStyleExtension(
		{
			registerCommand() {},
			registerShortcut() {},
			on(name: string, handler: (event: any, ctx: any) => unknown) {
				handlers.set(name, handler);
			},
		} as any,
		{ mode: "on" },
	);
	const ui = { theme, requestRender() {}, setStatus() {} };
	const ctx = { mode: "tui", hasUI: true, ui };
	const emit = (name: string, fields: Record<string, unknown> = {}) =>
		handlers.get(name)?.({ type: name, ...fields }, ctx);
	const parent = { toolName: "codemode", toolCallId: "c" };
	const first = { toolName: "read", toolCallId: "c/1", parentToolCallId: "c" };
	const second = { ...first, toolCallId: "c/2" };
	try {
		await emit("session_start");
		const tool = new ToolExecutionComponent(
			parent.toolName,
			parent.toolCallId,
			{ code: "return 1" },
			{},
			undefined,
			ui as any,
			process.cwd(),
		);
		const render = () =>
			tool
				.render(100)
				.join("\n")
				.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
		const completed = (child: typeof first) =>
			call({ id: child.toolCallId, name: child.toolName, args: "{}" });
		await emit("tool_execution_start", { ...parent, args: {} });
		tool.markExecutionStarted();
		tool.setExpanded(true);
		await emit("tool_execution_start", { ...first, args: { path: "first.txt" } });
		await emit("tool_execution_start", { ...second, args: { path: "second.txt" } });
		await emit("tool_execution_end", {
			...second,
			result: { content: [{ type: "text", text: "second read failed" }] },
			isError: true,
		});
		const failed = { ...completed(second), status: "error", error: "short error preview" };
		tool.updateResult(
			result({ content: [] }, [
				call({ id: "c/?", name: "read", args: '{"path":"first.txt"}', status: "running" }),
				failed,
			]),
			true,
		);
		assert.match(render(), /Input: path: first\.txt\s+Output: Running…/);
		assert.match(render(), /Input: path: second\.txt\s+Error: second read failed/);
		await emit("tool_execution_end", {
			...first,
			result: { content: [{ type: "text", text: "first body" }] },
			isError: false,
		});
		const final = result({ content: [{ type: "text", text: HEADER }] }, [completed(first), failed]);
		await emit("tool_execution_end", { ...parent, result: final, isError: false });
		tool.updateResult(final);
		assert.match(
			render(),
			/Input: path: first\.txt\s+Output: first body[\s\S]*Input: path: second\.txt\s+Error: second read failed/,
		);
	} finally {
		await emit("session_shutdown");
		config.mode = previousMode;
	}
});

test("运行中同样只列最近 8 条", () => {
	const many = Array.from({ length: 11 }, (_, i) =>
		call({
			id: `c/${i + 1}`,
			name: "read",
			args: `{"path":"src/f${i + 1}.ts"}`,
			status: "running",
			durationMs: undefined,
		}),
	);
	const lines = codemodeCollapsedLines({
		result: result({}, many),
		theme,
		running: true,
		isError: false,
		width: 100,
	});
	assert.equal(lines[0], " ├ … 3 earlier calls");
	assert.equal(lines.length, 10);
	assert.equal(lines.at(-1), " └ 11 calls running");
});

test("折叠组件：只有汇总行是展开入口，运行中不可展开", () => {
	const running = createCodemodeResultComponent({
		result: result(),
		theme,
		running: true,
		isError: false,
	});
	assert.equal(
		running.isCollapsedHintLine(" └ 1 call · 2 lines output · click to show more"),
		false,
	);

	const done = createCodemodeResultComponent({
		result: result(),
		theme,
		running: false,
		isError: false,
	});
	assert.equal(done.isCollapsedHintLine(" └ 1 call · 2 lines output · click to show more"), true);
	assert.equal(done.isCollapsedHintLine(' ├ ✓ Ffgrep "mcp" in src/ 31ms'), false);
	assert.deepEqual(done.render(100), [
		' ├ ✓ Ffgrep "mcp" in src/ 31ms',
		" └ 1 call · 2 lines output · click to show more",
	]);
});

test("折叠态：hover 只高亮提示文字，圆点保持 dim（与其它折叠卡一致）", () => {
	const tagged = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` } as any;
	// 带标签的 theme 桩里标签算可见宽度，给足宽度免得被截断
	const base = { result: result(), theme: tagged, running: false, isError: false, width: 140 };
	// truncateToWidth 会在行尾补 ANSI reset，断言不锚尾
	assert.match(
		codemodeCollapsedLines(base).at(-1)!,
		/<dim>·<\/dim> <dim>click to show more<\/dim>/,
	);
	assert.match(
		codemodeCollapsedLines({ ...base, hovered: true }).at(-1)!,
		/<dim>·<\/dim> <text>click to show more<\/text>/,
	);

	// 组件在 render() 内取 hover，跟着鼠标 motion 的 requestRender 走
	let hovered = false;
	const component = createCodemodeResultComponent({
		result: result(),
		theme: tagged,
		running: false,
		isError: false,
		isHovered: () => hovered,
	});
	assert.match(component.render(100).at(-1)!, /<dim>·<\/dim> <dim>click/);
	hovered = true;
	assert.match(component.render(100).at(-1)!, /<dim>·<\/dim> <text>click/);
});

test("折叠态：耗时/费用沿用官方格式（空格相连）", () => {
	const withCost = codemodeCollapsedLines({
		result: result({}, [call({ cost: 0.0031 })]),
		theme,
		running: false,
		isError: false,
		width: 100,
	});
	assert.equal(withCost[0], ' ├ ✓ Ffgrep "mcp" in src/ 31ms $0.0031');

	const seconds = codemodeCollapsedLines({
		result: result({}, [call({ durationMs: 1234.5 })]),
		theme,
		running: false,
		isError: false,
		width: 100,
	});
	assert.equal(seconds[0], ' ├ ✓ Ffgrep "mcp" in src/ 1.2s');
});

test("调用行：codemode 只报工具名，代码不进标题（其他工具不受影响）", () => {
	// 多行、单行、空脚本都只剩标题：脚本在展开后的 Input 里看
	const multiline =
		'// @options: {"max_output_tokens": 1000}\nconst a = await tools.read({ path: "a.ts" })\nreturn a';
	for (const args of [{ code: multiline }, { code: "return 1" }, { code: "// @options: {}\n" }]) {
		assert.deepEqual(toolCallSummary("codemode", args), { main: "Codemode", detail: "" });
	}

	// 同类工具不受影响：mcpscript 仍把代码当载荷，bash/read 的入参也是载荷（渲染时用 dim 接在标题后）
	assert.equal(toolCallSummary("mcpscript", { code: "return 1" }).payload, "return 1");
	assert.equal(toolCallSummary("bash", { command: "ls -a" }).main, "Bash");
	assert.equal(toolCallSummary("bash", { command: "ls -a" }).payload, "ls -a");
	assert.equal(toolCallSummary("read", { path: "a.ts" }).main, "Read");
	assert.equal(toolCallSummary("read", { path: "a.ts" }).path?.value, "a.ts");
});

test("单工具卡：子调用树线与标题勾对齐", () => {
	const previousMode = config.mode;
	config.mode = "on";
	const hooks = installDefaultMode(new WriteExecutionMetadataStore());
	try {
		const tool = new ToolExecutionComponent(
			"codemode",
			"cm-align",
			{ code: "return 1" },
			{},
			undefined,
			{ theme, requestRender() {}, setStatus() {} } as any,
			process.cwd(),
		) as any;
		tool.markExecutionStarted();
		tool.updateResult(result());
		const lines = tool
			.render(120)
			.map((line: string) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""))
			.filter(Boolean);
		const title = lines[0]!;
		// 勾在 " ✓" 的第 2 列，├ 也应落在第 2 列。
		const checkColumn = title.indexOf("✓");
		assert.ok(checkColumn > 0, `标题应带勾: ${title}`);
		const branchLine = lines.find((line: string) => line.includes("├"));
		assert.equal(branchLine?.indexOf("├"), checkColumn, "子调用树线应与勾对齐");
	} finally {
		hooks.shutdown();
		config.mode = previousMode;
	}
});
