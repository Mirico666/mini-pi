/** 一个服务端事件：`event` 字段、用 "\n" 拼接的 `data` 行，以及用于诊断的原始行。 */
export interface ServerSentEvent {
	event: string | null;
	data: string;
	raw: string[];
}

/**
 * 从 UTF-8 字节流解码服务端事件（SSE）。行结束符可为 LF、CRLF 或 CR，空行结束一个事件。
 * 只扫描新到达的文本，未完整的一行会在结束时只读取一次，因此分多个块到达的大事件
 * 耗时与其大小成线性关系。
 */
export class SseDecoder {
	private readonly decoder = new TextDecoder();
	/** 尚未完整的最后一行。 */
	private pendingLine = "";
	/** 上一段文本以 CR 结束，下一段文本开头的 LF 补全这个 CRLF。 */
	private skipLeadingLf = false;
	private event: string | null = null;
	private data: string[] = [];
	private raw: string[] = [];

	/** 接收下一批字节，返回因此完成的事件。 */
	push(bytes: Uint8Array): ServerSentEvent[] {
		return this.decodeText(this.decoder.decode(bytes, { stream: true }));
	}

	/** 结束流并返回剩余事件，包括流未以空行结束时最后一个事件。 */
	end(): ServerSentEvent[] {
		const events = this.decodeText(this.decoder.decode());
		if (this.pendingLine) this.decodeLine(this.pendingLine);
		this.pendingLine = "";
		this.skipLeadingLf = false;
		const last = this.flush();
		if (last) events.push(last);
		return events;
	}

	private decodeText(text: string): ServerSentEvent[] {
		const events: ServerSentEvent[] = [];
		let start = this.skipLeadingLf && text.startsWith("\n") ? 1 : 0;
		if (text.length > 0) this.skipLeadingLf = false;
		for (let i = start; i < text.length; i++) {
			const char = text[i];
			if (char !== "\r" && char !== "\n") continue;
			const event = this.decodeLine(this.pendingLine + text.slice(start, i));
			if (event) events.push(event);
			this.pendingLine = "";
			if (char === "\r") {
				if (i + 1 === text.length) this.skipLeadingLf = true;
				else if (text[i + 1] === "\n") i++;
			}
			start = i + 1;
		}
		this.pendingLine += text.slice(start);
		return events;
	}

	private decodeLine(line: string): ServerSentEvent | undefined {
		if (line === "") return this.flush();
		this.raw.push(line);
		if (line.startsWith(":")) return undefined;
		const colon = line.indexOf(":");
		const field = colon === -1 ? line : line.slice(0, colon);
		let value = colon === -1 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "event") this.event = value;
		else if (field === "data") this.data.push(value);
		return undefined;
	}

	private flush(): ServerSentEvent | undefined {
		if (!this.event && this.data.length === 0) {
			this.event = null;
			this.raw = [];
			return undefined;
		}
		const event: ServerSentEvent = { event: this.event, data: this.data.join("\n"), raw: this.raw };
		this.event = null;
		this.data = [];
		this.raw = [];
		return event;
	}
}
