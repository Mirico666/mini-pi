/**
 * 工具输出共用的截断工具。
 *
 * 截断基于两个独立的限制，先触发的生效：
 * - 行数上限（默认 2000 行）
 * - 字节上限（默认 50KB）
 *
 * 从不返回不完整的行（bash 尾部截断的边界情况除外）。
 */

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB

export interface TruncationResult {
	/** 截断后的内容 */
	content: string;
	/** 是否发生了截断 */
	truncated: boolean;
	/** 触发的是哪个上限："lines"、"bytes"，未截断时为 null */
	truncatedBy: "lines" | "bytes" | null;
	/** 原始内容的总行数 */
	totalLines: number;
	/** 原始内容的总字节数 */
	totalBytes: number;
	/** 截断输出中的完整行数 */
	outputLines: number;
	/** 截断输出的字节数 */
	outputBytes: number;
	/** 输出的第一行是否被部分截断：末尾是一条过长的行，后面可能跟着空行（仅尾部截断） */
	lastLinePartial: boolean;
	/** 第一行是否超过字节上限（头部截断） */
	firstLineExceedsLimit: boolean;
	/** 应用的 maxLines 上限 */
	maxLines: number;
	/** 应用的 maxBytes 上限 */
	maxBytes: number;
}

export interface TruncationOptions {
	/** 最大行数（默认 2000） */
	maxLines?: number;
	/** 最大字节数（默认 50KB） */
	maxBytes?: number;
}

function splitLinesForCounting(content: string): string[] {
	if (content.length === 0) {
		return [];
	}
	const lines = content.split("\n");
	if (content.endsWith("\n")) {
		lines.pop();
	}
	return lines;
}

/**
 * 返回文本的前 `maxUnits` 个 UTF-16 码元，且不拆开代理对（emoji 等增补字符）。
 * 压缩摘要序列化时用它截断过长的工具结果。
 */
export function sliceHead(text: string, maxUnits: number): string {
	const end = Math.max(0, maxUnits);
	// 切点前是高位代理且切点处是低位代理时，会把一个完整字符切成非法 UTF-16；宁可少保留一个码元。
	return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))
		? text.slice(0, end - 1)
		: text.slice(0, end);
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

function isBlankLine(line: string): boolean {
	return line.trim().length === 0;
}

/**
 * 把字节数格式化为人类可读的大小。
 */
export function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes}B`;
	} else if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)}KB`;
	} else {
		return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
	}
}

/**
 * 从头部截断内容（保留前 N 行 / 字节）。
 * 适合读取文件时需要查看开头的场景。
 *
 * 从不返回不完整的行。如果第一行就超过字节上限，
 * 返回空内容并设置 firstLineExceedsLimit=true。
 */
export function truncateHead(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const lines = splitLinesForCounting(content);
	const totalLines = lines.length;

	// 检查是否无需截断
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	// 检查第一行本身是否超过字节上限
	const firstLineBytes = Buffer.byteLength(lines[0]!, "utf-8");
	if (firstLineBytes > maxBytes) {
		return {
			content: "",
			truncated: true,
			truncatedBy: "bytes",
			totalLines,
			totalBytes,
			outputLines: 0,
			outputBytes: 0,
			lastLinePartial: false,
			firstLineExceedsLimit: true,
			maxLines,
			maxBytes,
		};
	}

	// 收集能放下的完整行
	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";

	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const line = lines[i]!;
		const lineBytes = Buffer.byteLength(line, "utf-8") + (i > 0 ? 1 : 0); // +1 for newline

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			break;
		}

		outputLinesArr.push(line);
		outputBytesCount += lineBytes;
	}

	// 如果是因为行数上限退出
	if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	const outputContent = outputLinesArr.join("\n");
	const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");

	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: outputLinesArr.length,
		outputBytes: finalOutputBytes,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

/**
 * 从尾部截断内容（保留最后 N 行 / 字节）。
 * 适合 bash 输出中需要查看末尾（错误、最终结果）的场景。
 *
 * 如果原始内容的最后一行超过字节上限，可能返回不完整的第一行。
 */
export function truncateTail(content: string, options: TruncationOptions = {}): TruncationResult {
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

	const totalBytes = Buffer.byteLength(content, "utf-8");
	const lines = splitLinesForCounting(content);
	const totalLines = lines.length;

	// 检查是否无需截断
	if (totalLines <= maxLines && totalBytes <= maxBytes) {
		return {
			content,
			truncated: false,
			truncatedBy: null,
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			lastLinePartial: false,
			firstLineExceedsLimit: false,
			maxLines,
			maxBytes,
		};
	}

	// 从末尾向前处理
	const outputLinesArr: string[] = [];
	let outputBytesCount = 0;
	let truncatedBy: "lines" | "bytes" = "lines";
	let lastLinePartial = false;

	for (let i = lines.length - 1; i >= 0 && outputLinesArr.length < maxLines; i--) {
		const line = lines[i]!;
		const lineBytes = Buffer.byteLength(line, "utf-8") + (outputLinesArr.length > 0 ? 1 : 0); // +1 for newline

		if (outputBytesCount + lineBytes > maxBytes) {
			truncatedBy = "bytes";
			// 边界情况：如果该行超过上限，而它后面没有内容或只有空行，
			// 则取该行的末尾部分（不完整行），避免输出只剩下空行
			const remainingBytes = maxBytes - outputBytesCount - (outputLinesArr.length > 0 ? 1 : 0);
			if (
				outputLinesArr.length === 0 ||
				(!isBlankLine(line) && outputLinesArr.every(isBlankLine) && remainingBytes > 0)
			) {
				const truncatedLine = truncateStringToBytesFromEnd(line, remainingBytes);
				outputLinesArr.unshift(truncatedLine);
				outputBytesCount +=
					lineBytes - Buffer.byteLength(line, "utf-8") + Buffer.byteLength(truncatedLine, "utf-8");
				lastLinePartial = true;
			}
			break;
		}

		outputLinesArr.unshift(line);
		outputBytesCount += lineBytes;
	}

	// 如果是因为行数上限退出
	if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
		truncatedBy = "lines";
	}

	const outputContent = outputLinesArr.join("\n");
	const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");

	return {
		content: outputContent,
		truncated: true,
		truncatedBy,
		totalLines,
		totalBytes,
		outputLines: outputLinesArr.length,
		outputBytes: finalOutputBytes,
		lastLinePartial,
		firstLineExceedsLimit: false,
		maxLines,
		maxBytes,
	};
}

/**
 * 从末尾把字符串截断到字节上限内。
 * 正确处理多字节 UTF-8 字符。
 */
function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
	const buf = Buffer.from(str, "utf-8");
	if (buf.length <= maxBytes) {
		return str;
	}

	// 从末尾开始，向前回退 maxBytes 字节
	let start = buf.length - maxBytes;

	// 找到合法的 UTF-8 边界（字符起始位置）
	while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
		start++;
	}

	return buf.slice(start).toString("utf-8");
}
