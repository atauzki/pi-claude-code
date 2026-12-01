import { getStartupReplayPrototype } from "../compat/pi-internals.ts";

type ReplayHost = { ui?: unknown; chatContainer?: { children?: unknown[] } };

/** Scope the one-shot wrapper to the TUI that requested startup replay. */
export function interceptStartupReplay(
	tui: unknown,
	run: (chat: object, render: () => void) => void,
): (() => void) | undefined {
	if (!tui) return;
	const prototype = getStartupReplayPrototype();
	if (!prototype) return;
	const original = prototype.renderInitialMessages;
	let pending = true;
	const dispose = () => {
		pending = false;
		if (prototype.renderInitialMessages === installed) prototype.renderInitialMessages = original;
	};
	const installed = function (this: ReplayHost, ...args: []) {
		const render = () => Reflect.apply(original, this, args);
		if (!pending || this.ui !== tui) return render();
		dispose();
		if (!Array.isArray(this.chatContainer?.children)) return render();
		return run(this.chatContainer, render);
	};
	prototype.renderInitialMessages = installed;
	return dispose;
}
