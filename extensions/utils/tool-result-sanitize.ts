const UNSAFE_TERMINAL_ESCAPE = new RegExp(
	"(?:\\u001B\\]|\\u009D)[\\s\\S]*?(?:\\u0007|\\u001B\\x5C|\\u009C)" +
		"|(?:\\u001B[PX^_]|\\u0090)[\\s\\S]*?(?:\\u001B\\x5C|\\u009C)" +
		"|(?:\\u001B\\[|\\u009B)[0-?]*[ -/]*[@-~]" +
		"|\\u001B[@-_]",
	"g",
);

/**
 * Prevent captured terminal control responses from being replayed by tool renderers.
 * Optional `maxChars` trims the input first so preview/one-line paths never scan multi-MB outputs.
 */
export function sanitizeToolResultText(value: string, maxChars?: number): string {
	const source =
		typeof maxChars === "number" && maxChars >= 0 && value.length > maxChars
			? value.slice(0, maxChars)
			: value;
	const clean = source
		.replace(UNSAFE_TERMINAL_ESCAPE, "")
		.replace(/\x1B/g, "")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "")
		.replace(/\r\n/g, "\n");
	if (!clean.includes("\r")) return clean;

	// 逐行折叠进度帧，保留最后一个非空帧。无回车的长行只检查一次，
	// 避免未锚定的正则从每个字符开始重新扫描同一行。
	const lines = clean.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!line.includes("\r")) continue;
		const frames = line.split("\r");
		lines[i] = frames.findLast((frame) => frame !== "") ?? "";
	}
	return lines.join("\n");
}
