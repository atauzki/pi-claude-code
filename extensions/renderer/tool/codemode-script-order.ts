type Projection = "settled" | "value" | "stdout" | "direct" | "slice" | "wrappedBash";
export type PrintedCall = { name: string; projection: Projection };

type IssuedCall = { name: string; ordinal: number };
type Binding =
	| { kind: "value" }
	| { kind: "array"; length: number }
	| { kind: "jobs" | "settled"; calls: IssuedCall[] }
	| { kind: "result"; call: IssuedCall };

const TEMPLATE = /`(?:[^`\\$]|\\[\s\S]|\$(?!\{)|\$\{[A-Za-z_$][\w$]*\})*`/;
const STRING = /"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*'/;
// Tokenize the exact wrapper used by older Bash batches. The loop parser checks all references.
const NAME = /[A-Za-z_$][\w$]*/.source;
const RESULT_REF = `${NAME}(?:\\[${NAME}\\])?`;
const WRAPPED_BASH = new RegExp(
	[
		String.raw`\x60\$\{(${NAME})\[(${NAME})\]\[0\]\}(?:\\n|\n)`,
		String.raw`\$\{(${RESULT_REF})\.status===(?:'fulfilled'|"fulfilled")\?`,
		String.raw`\x60\$\{(${RESULT_REF})\.value\.output\.trimEnd\(\)\}(?:\\n|\n)`,
		String.raw`Exit \$\{(${RESULT_REF})\.value\.exit_code\}\x60:String\((${RESULT_REF})\.reason\)\}\x60`,
	].join(""),
);
const TOKEN = new RegExp(
	`\\s*(${WRAPPED_BASH.source}|${TEMPLATE.source}|${STRING.source}|${NAME}|-?\\d+(?:\\.\\d+)?|=>|===|\\?\\.|\\?\\?|\\+\\+|[.(){}\\[\\],:;=+!?<])`,
	"y",
);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const LITERAL = /^(?:['"`]|-?\d|(?:true|false|null)$)/;
const INVALID_SOURCE = Symbol("unsupported codemode script");

class Tokens {
	private readonly items: string[] = [];
	private pos = 0;

	constructor(code: string) {
		const source = code.replace(/^\s*\/\/ @options:[^\r\n]*/, "").trim();
		TOKEN.lastIndex = 0;
		while (TOKEN.lastIndex < source.length) {
			const token = TOKEN.exec(source);
			if (!token) throw INVALID_SOURCE;
			this.items.push(token[1]!);
		}
	}

	peek(offset = 0): string | undefined {
		return this.items[this.pos + offset];
	}

	take(): string {
		const token = this.items[this.pos++];
		if (!token) throw INVALID_SOURCE;
		return token;
	}

	accept(token: string): boolean {
		if (this.peek() !== token) return false;
		this.pos++;
		return true;
	}

	expect(...sequence: string[]): void {
		for (const token of sequence) if (!this.accept(token)) throw INVALID_SOURCE;
	}

	identifier(): string {
		const token = this.take();
		if (!IDENTIFIER.test(token)) throw INVALID_SOURCE;
		return token;
	}

	list(end: string, item: () => void): void {
		while (this.peek() !== end) {
			item();
			if (!this.accept(",")) break;
		}
		this.expect(end);
	}
}

/** Recognize complete scripts that publish exactly one item for each call in issue order. */
export function printedCalls(code: unknown, count: number): PrintedCall[] | undefined {
	if (typeof code !== "string" || code.length > 128_000 || count < 1 || count > 128) return;
	try {
		const tokens = new Tokens(code);
		const bindings = new Map<string, Binding>();
		const published: PrintedCall[] = [];
		let issued = 0;
		const knownValue = (name: string, locals?: Set<string>) =>
			locals?.has(name) || bindings.get(name)?.kind === "value";
		const pureValue = (locals?: Set<string>, depth = 0): void => {
			if (depth >= 16) throw INVALID_SOURCE;
			do {
				if (tokens.accept("[")) {
					tokens.list("]", () => pureValue(locals, depth + 1));
				} else if (tokens.accept("{")) {
					tokens.list("}", () => {
						const key = tokens.identifier();
						if (tokens.accept(":")) pureValue(locals, depth + 1);
						else if (!knownValue(key, locals)) throw INVALID_SOURCE;
					});
				} else {
					const raw = tokens.accept("String");
					if (raw) tokens.expect(".", "raw");
					const token = tokens.take();
					if (raw && !token.startsWith("`")) throw INVALID_SOURCE;
					if (token.startsWith("`")) {
						for (const name of token.matchAll(/\$\{([A-Za-z_$][\w$]*)\}/g)) {
							if (!knownValue(name[1]!, locals)) throw INVALID_SOURCE;
						}
					} else if (!LITERAL.test(token) && !knownValue(token, locals)) {
						throw INVALID_SOURCE;
					}
				}
			} while (tokens.accept("+"));
		};
		const toolName = (locals?: Set<string>) => {
			tokens.expect("tools", ".");
			const name = tokens.identifier();
			tokens.expect("(");
			if (tokens.peek() !== ")") pureValue(locals);
			tokens.expect(")");
			return name;
		};
		const issue = (name: string): IssuedCall => {
			if (++issued > count) throw INVALID_SOURCE;
			return { name, ordinal: issued };
		};
		const publish = (call: IssuedCall, projection: Projection) => {
			if (call.ordinal !== published.length + 1) throw INVALID_SOURCE;
			published.push({ name: call.name, projection });
		};
		const readJobs = (): IssuedCall[] => {
			if (tokens.accept("[")) {
				const calls: IssuedCall[] = [];
				tokens.list("]", () => {
					calls.push(issue(toolName()));
				});
				return calls;
			}
			const binding = bindings.get(tokens.identifier());
			if (!tokens.accept(".")) {
				if (binding?.kind !== "jobs") throw INVALID_SOURCE;
				return binding.calls;
			}
			if (binding?.kind !== "array") throw INVALID_SOURCE;
			tokens.expect("map", "(");
			const locals = new Set<string>();
			if (tokens.accept("(")) {
				tokens.expect("[");
				while (tokens.peek() !== "]") {
					// Array destructuring may skip a position, e.g. ([, command]) => ...
					if (tokens.peek() !== ",") locals.add(tokens.identifier());
					if (!tokens.accept(",")) break;
				}
				tokens.expect("]", ")");
			} else {
				locals.add(tokens.identifier());
			}
			tokens.expect("=>");
			const name = toolName(locals);
			tokens.expect(")");
			return Array.from({ length: binding.length }, () => issue(name));
		};
		const allSettled = () => {
			tokens.expect("await");
			return readSettled();
		};
		const readSettled = () => {
			tokens.expect("Promise", ".", "allSettled", "(");
			const calls = readJobs();
			tokens.expect(")");
			return calls;
		};
		const resultProjection = (name: string): Projection => {
			if (tokens.peek(2) === "status") {
				tokens.expect(name, ".", "status", "===");
				if (!/^(?:"fulfilled"|'fulfilled')$/.test(tokens.take())) throw INVALID_SOURCE;
				tokens.expect(
					"?",
					name,
					".",
					"value",
					".",
					"output",
					":",
					"String",
					"(",
					name,
					".",
					"reason",
					")",
				);
				return "stdout";
			}
			tokens.expect(name, ".", "value");
			const stdout = tokens.accept("?.");
			if (stdout) tokens.expect("output");
			tokens.expect("??");
			const asString = tokens.accept("String");
			if (asString) tokens.expect("(");
			tokens.expect(name);
			if (tokens.accept(".")) tokens.expect("reason");
			if (asString) tokens.expect(")");
			return stdout ? "stdout" : "value";
		};
		const textResult = () => {
			tokens.expect("text", "(");
			const call = tokens.accept("await")
				? issue(toolName())
				: (() => {
						const binding = bindings.get(tokens.identifier());
						if (binding?.kind !== "result") throw INVALID_SOURCE;
						return binding.call;
					})();
			tokens.expect(")");
			publish(call, "direct");
		};
		const declare = () => {
			const name = tokens.identifier();
			if (bindings.has(name)) throw INVALID_SOURCE;
			tokens.expect("=");
			let binding: Binding;
			if (tokens.accept("await")) {
				binding =
					tokens.peek() === "Promise"
						? { kind: "settled", calls: readSettled() }
						: { kind: "result", call: issue(toolName()) };
			} else if (tokens.peek() === "[" && tokens.peek(1) === "tools") {
				binding = { kind: "jobs", calls: readJobs() };
			} else if (tokens.peek(1) === "." && tokens.peek(2) === "map") {
				binding = { kind: "jobs", calls: readJobs() };
			} else if (tokens.accept("[")) {
				let length = 0;
				tokens.list("]", () => {
					pureValue();
					length++;
				});
				binding = { kind: "array", length };
			} else {
				const load = tokens.accept("load");
				if (load) tokens.expect("(");
				pureValue();
				if (load) tokens.expect(")");
				binding = { kind: "value" };
			}
			bindings.set(name, binding);
		};
		const forOf = () => {
			tokens.expect("(", "const");
			if (tokens.accept("[")) {
				// This explicit slice still publishes exactly one item for every index.
				const index = tokens.identifier();
				tokens.expect(",");
				const item = tokens.identifier();
				tokens.expect("]", "of", "(");
				const calls = allSettled();
				tokens.expect(")", ".", "entries", "(", ")", ")", "{", "const");
				const value = tokens.identifier();
				tokens.expect("=");
				const projection = resultProjection(item);
				tokens.expect(";", "if", "(", index, "===", "0", ")", "{", "store", "(");
				pureValue();
				tokens.expect(",", value, ")", ";", "text", "(", "typeof", value, "===");
				if (!/^(?:"string"|'string')$/.test(tokens.take())) throw INVALID_SOURCE;
				tokens.expect("?", value, ".", "slice", "(", "0", ",");
				if (!/^\d+$/.test(tokens.take())) throw INVALID_SOURCE;
				tokens.expect(")", ":", value, ")", ";", "}", "else", "text", "(", value, ")", ";", "}");
				for (const [i, call] of calls.entries()) publish(call, i === 0 ? "slice" : projection);
				return true;
			}
			const item = tokens.identifier();
			tokens.expect("of");
			const calls =
				tokens.peek() === "await"
					? allSettled()
					: (() => {
							const binding = bindings.get(tokens.identifier());
							if (binding?.kind !== "settled") throw INVALID_SOURCE;
							return binding.calls;
						})();
			tokens.expect(")", "text", "(");
			const projection = resultProjection(item);
			tokens.expect(")");
			for (const call of calls) publish(call, projection);
			return false;
		};
		const forIndexedBash = () => {
			tokens.expect("(", "let");
			const index = tokens.identifier();
			tokens.expect("=", "0", ";", index, "<");
			const batch = tokens.identifier();
			tokens.expect(".", "length", ";", index, "++", ")");
			const binding = bindings.get(batch);
			if (binding?.kind !== "settled" || binding.calls.some(({ name }) => name !== "bash")) {
				throw INVALID_SOURCE;
			}
			const block = tokens.accept("{");
			let item = `${batch}[${index}]`;
			if (block) {
				tokens.expect("const");
				const local = tokens.identifier();
				if (local === batch || local === index) throw INVALID_SOURCE;
				tokens.expect("=", batch, "[", index, "]", ";");
				item = local;
			}
			tokens.expect("text", "(");
			const template = tokens.take();
			const wrapped = WRAPPED_BASH.exec(template);
			if (!wrapped || wrapped[0] !== template) throw INVALID_SOURCE;
			const [, titles, titleIndex, ...refs] = wrapped;
			if (
				!titles ||
				bindings.get(titles)?.kind !== "array" ||
				titles === index ||
				titles === item ||
				titleIndex !== index ||
				refs.some((ref) => ref !== item)
			) {
				throw INVALID_SOURCE;
			}
			tokens.expect(")");
			if (block) tokens.expect(";", "}");
			for (const call of binding.calls) publish(call, "wrappedBash");
			return block;
		};
		while (tokens.peek() !== undefined) {
			if (tokens.accept("const")) declare();
			else if (tokens.peek() === "text") textResult();
			else if (tokens.accept("for")) {
				if (tokens.peek(1) === "let" ? forIndexedBash() : forOf()) continue;
			} else if (tokens.accept("if")) {
				// A conditional read is optional. It can be skipped only if the recorded count agrees.
				tokens.expect("(", "!");
				if (!knownValue(tokens.identifier())) throw INVALID_SOURCE;
				tokens.expect(")", "text", "(", "await");
				if (toolName() !== "read") throw INVALID_SOURCE;
				tokens.expect(")");
			} else if (tokens.peek(1) === "." && tokens.peek(2) === "push") {
				const binding = bindings.get(tokens.identifier());
				if (binding?.kind !== "jobs") throw INVALID_SOURCE;
				tokens.expect(".", "push", "(");
				binding.calls.push(issue(toolName()));
				tokens.expect(")");
			} else {
				const calls = allSettled();
				tokens.expect(".", "then", "(");
				const settled = tokens.identifier();
				tokens.expect("=>", settled, ".", "forEach", "(");
				let projection: Projection = "settled";
				if (!tokens.accept("text")) {
					const item = tokens.identifier();
					tokens.expect("=>", "text", "(");
					projection = resultProjection(item);
					tokens.expect(")");
				}
				tokens.expect(")", ")");
				for (const call of calls) publish(call, projection);
			}
			if (tokens.peek() !== undefined) tokens.expect(";");
		}
		if (issued === count && published.length === count) return published;
	} catch (error) {
		if (error !== INVALID_SOURCE) throw error;
	}
}
