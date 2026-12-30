import { describe, expect, it } from "vitest";
import { formatSize, sliceHead, truncateHead, truncateTail } from "../src/core/tools/truncate.ts";

describe("truncate（步骤 3.2）", () => {
	it("truncateHead：按行保留头部并报告 truncatedBy=lines", () => {
		const result = truncateHead("a\nb\nc", { maxLines: 2 });
		expect(result.content).toBe("a\nb");
		expect(result.truncated).toBe(true);
		expect(result.truncatedBy).toBe("lines");
		expect(result.totalLines).toBe(3);
		expect(result.outputLines).toBe(2);
	});

	it("truncateHead：按字节截断并保留完整行", () => {
		const result = truncateHead("12345\nabcde", { maxBytes: 8 });
		expect(result.content).toBe("12345");
		expect(result.truncatedBy).toBe("bytes");
		expect(result.totalLines).toBe(2);
		expect(result.outputLines).toBe(1);
	});

	it("truncateHead：首行超字节上限时返回空内容与 firstLineExceedsLimit", () => {
		const result = truncateHead("x".repeat(20), { maxBytes: 10 });
		expect(result.content).toBe("");
		expect(result.firstLineExceedsLimit).toBe(true);
		expect(result.outputLines).toBe(0);
		expect(result.truncatedBy).toBe("bytes");
	});

	it("truncateTail：保留尾部完整行", () => {
		const result = truncateTail("a\nb\nc", { maxLines: 2 });
		expect(result.content).toBe("b\nc");
		expect(result.truncatedBy).toBe("lines");
		expect(result.totalLines).toBe(3);
	});

	it("truncateTail：末行超限时保留行尾部分并标记 lastLinePartial", () => {
		const result = truncateTail("abcde\n1234567890", { maxBytes: 8 });
		expect(result.content).toBe("34567890");
		expect(result.lastLinePartial).toBe(true);
		expect(result.truncatedBy).toBe("bytes");
	});

	it("不截断时原样返回并关闭 truncated", () => {
		const result = truncateHead("a\nb", { maxLines: 5, maxBytes: 100 });
		expect(result.content).toBe("a\nb");
		expect(result.truncated).toBe(false);
		expect(result.truncatedBy).toBeNull();
	});

	it("formatSize", () => {
		expect(formatSize(512)).toBe("512B");
		expect(formatSize(2048)).toBe("2.0KB");
	});

	it("sliceHead 按 UTF-16 码元截断且不拆开代理对", () => {
		const text = "ab😀cd";
		expect(sliceHead(text, 2)).toBe("ab");
		// 切在 emoji 中间时宁可少保留一个码元，也不返回孤立的高位代理
		expect(sliceHead(text, 3)).toBe("ab");
		expect(sliceHead(text, 4)).toBe("ab😀");
		expect(sliceHead(text, 10)).toBe(text);
		expect(sliceHead(text, 0)).toBe("");
	});
});
