/**
 * 移除字符串中未成对的 Unicode 代理项字符。
 *
 * 未成对的代理项（高代理 0xD800-0xDBFF 后没有配对低代理 0xDC00-0xDFFF，
 * 或反之）会导致许多 API 提供商在 JSON 序列化时报错。
 *
 * 合法 emoji 及其他辅助平面字符使用正确配对的代理项，不会受该函数影响。
 *
 * @param text - 要清理的文本
 * @returns 移除未成对代理项后的文本
 *
 * @example
 * // 合法 emoji（成对代理项）会保留
 * sanitizeSurrogates("Hello 🙈 World") // => "Hello 🙈 World"
 *
 * // 未成对高代理会被移除
 * const unpaired = String.fromCharCode(0xD83D); // 没有低代理配对的高代理
 * sanitizeSurrogates(`Text ${unpaired} here`) // => "Text  here"
 */
export function sanitizeSurrogates(text: string): string {
	// 移除未成对高代理（0xD800-0xDBFF 后没有低代理）
	// 移除未成对低代理（0xDC00-0xDFFF 前没有高代理）
	return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}
