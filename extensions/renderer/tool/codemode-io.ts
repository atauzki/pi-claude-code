import { inspect } from "node:util";
import type {
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { CODEMODE_TOOL_NAME, formatCodemodeCallInput } from "./codemode.ts";
import { codemodeOutputHash, formatBashOutput } from "./codemode-output.ts";

// Bounded UI previews, including a budget for what the parent retains in session details.
const PARENT_LIMIT = 32;
const CALL_LIMIT = 128;
const OUTPUT_LIMIT = 4_096;
const SAVED_OUTPUT_LIMIT = 65_536;

export type CodemodeCallOutput = { output?: string; hashes?: string[]; bash?: true };
export type CodemodeCallIo = CodemodeCallOutput & { input: string };

type ScriptCalls = { active: boolean; calls: Map<string, CodemodeCallIo> };

function evictOne<K, V>(map: Map<K, V>, canEvict: (value: V) => boolean): void {
	for (const [key, value] of map) {
		if (canEvict(value)) {
			map.delete(key);
			return;
		}
	}
	const first = map.keys().next();
	if (!first.done) map.delete(first.value);
}

function outputPreview(result: ToolExecutionEndEvent["result"], bash: string | undefined): string {
	let text = bash ?? "";
	const blocks = bash === undefined && Array.isArray(result?.content) ? result.content : [];
	for (const block of blocks) {
		if (block?.type === "text" && typeof block.text === "string" && block.text) {
			const remaining = OUTPUT_LIMIT - text.length - (text ? 1 : 0);
			text += `${text ? "\n" : ""}${block.text.slice(0, Math.max(0, remaining) + 1)}`;
		} else if (block?.type === "image") {
			text += `${text ? "\n" : ""}(image output)`;
		}
		if (text.length > OUTPUT_LIMIT) break;
	}
	if (bash === undefined && !text.trim() && result?.structuredContent !== undefined) {
		text = inspect(result.structuredContent, {
			depth: 4,
			maxArrayLength: 20,
			maxStringLength: OUTPUT_LIMIT,
			customInspect: false,
		});
	}
	const preview = sanitizeToolResultText(text, OUTPUT_LIMIT).trimEnd();
	return text.length > OUTPUT_LIMIT ? `${preview}\n… (output truncated)` : preview;
}

function outputHashes(result: ToolExecutionEndEvent["result"], bash: boolean): string[] {
	const texts: string[] = [];
	if (Array.isArray(result?.content)) {
		for (const block of result.content) {
			if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
		}
	}
	const hashes = new Set<string>();
	const addHash = (text: string): void => {
		const hash = codemodeOutputHash(text);
		if (hash !== undefined) hashes.add(hash);
	};
	addHash(texts.join("\n"));
	const structured = result?.structuredContent;
	if (typeof structured === "string") addHash(structured);
	else if (structured !== undefined) {
		try {
			const serialized = JSON.stringify(structured);
			if (serialized !== undefined) addHash(serialized);
		} catch {
			// A non-serializable structured result still has its normal text preview.
		}
	}
	if (bash) addHash(structured.output);
	return [...hashes];
}

export class CodemodeIoStore {
	private readonly scripts = new Map<string, ScriptCalls>();

	start(event: ToolExecutionStartEvent): void {
		const { toolCallId, parentToolCallId } = event;
		if (!parentToolCallId) {
			if (event.toolName !== CODEMODE_TOOL_NAME) return;
			this.scripts.delete(toolCallId);
			this.scripts.set(toolCallId, { active: true, calls: new Map() });
			if (this.scripts.size > PARENT_LIMIT) {
				evictOne(this.scripts, (script) => !script.active);
			}
			return;
		}
		const script = this.scripts.get(parentToolCallId);
		if (!script?.active) return;
		script.calls.set(toolCallId, { input: formatCodemodeCallInput(event.args) });
		if (script.calls.size > CALL_LIMIT) {
			evictOne(script.calls, (call) => call.output !== undefined);
		}
	}

	end(event: ToolExecutionEndEvent): void {
		const { toolCallId, parentToolCallId } = event;
		if (!parentToolCallId) {
			const script = this.scripts.get(toolCallId);
			if (script) script.active = false;
			return;
		}
		const script = this.scripts.get(parentToolCallId);
		const call = script?.active ? script.calls.get(toolCallId) : undefined;
		if (!call) return;
		const bash =
			event.toolName === "bash" ? formatBashOutput(event.result?.structuredContent) : undefined;
		call.output = outputPreview(event.result, bash);
		if (bash !== undefined) call.bash = true;
		call.hashes = outputHashes(event.result, bash !== undefined);
	}

	/** Keep UI previews in details so replay works after the in-memory cache is cleared. */
	save(event: ToolResultEvent): { details: object } | undefined {
		if (event.toolName !== CODEMODE_TOOL_NAME || event.parentToolCallId) return;
		const calls = this.scripts.get(event.toolCallId)?.calls;
		if (!calls?.size || !event.details || typeof event.details !== "object") return;
		let remaining = SAVED_OUTPUT_LIMIT;
		const previews: [string, CodemodeCallOutput][] = [];
		for (const [id, call] of calls) {
			const { output, hashes, bash } = call;
			if (output === undefined) continue;
			const entry: CodemodeCallOutput = { hashes, ...(bash ? { bash } : {}) };
			if (output.length <= remaining) {
				entry.output = output;
				remaining -= output.length;
			}
			previews.push([id, entry]);
		}
		if (previews.length) {
			return { details: { ...event.details, ccstyleCallOutputs: Object.fromEntries(previews) } };
		}
	}

	getCalls(toolCallId: string): ReadonlyMap<string, CodemodeCallIo> | undefined {
		return this.scripts.get(toolCallId)?.calls;
	}

	clear(): void {
		this.scripts.clear();
	}
}
