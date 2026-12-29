/**
 * M1 事件流基础设施：把「生产者异步 push 事件」与「消费者异步迭代 / 等最终结果」解耦。
 *
 * 对应原仓库 `packages/ai/src/utils/event-stream.ts`，逻辑保持一致：
 * - EventStream：泛型事件队列，支持 async iteration 与 result() 一次性结果；
 * - AssistantMessageEventStream：助手响应专用流，在 done/error 时解析最终消息，
 *   并按单调时钟回填 durationMs。
 */

import type { AssistantMessage, AssistantMessageEvent } from "../types.ts";

/**
 * 最简单的两栈 FIFO 队列（入栈 incoming、出栈 outgoing）。
 * 用两个数组实现，避免 Array.shift() 每次搬移整个数组。
 */
class FifoQueue<T> {
	private incoming: T[] = [];
	private outgoing: T[] = [];

	get length(): number {
		return this.incoming.length + this.outgoing.length;
	}

	enqueue(value: T): void {
		this.incoming.push(value);
	}

	dequeue(): T | undefined {
		if (this.outgoing.length === 0) {
			// 一次性把 incoming 倒进 outgoing，之后 pop 就是先进先出。
			while (this.incoming.length > 0) {
				this.outgoing.push(this.incoming.pop()!);
			}
		}
		return this.outgoing.pop();
	}
}

/**
 * 通用事件流。
 *
 * 关键契约：
 * - push 的事件会先交给已经 await 在迭代器上的消费者；没有消费者时入队；
 * - 当 push 的事件满足 isComplete 时，流标记为 done 并解析 finalResultPromise；
 * - end() 可以手动结束流（并在需要时直接给出最终结果）；
 * - result() 可以在不消费事件的情况下只等最终结果。
 */
export class EventStream<T, R = T> implements AsyncIterable<T> {
	private queue = new FifoQueue<T>();
	private waiting = new FifoQueue<(value: IteratorResult<T>) => void>();
	protected done = false;
	private finalResultPromise: Promise<R>;
	private resolveFinalResult!: (result: R) => void;
	private isComplete: (event: T) => boolean;
	private extractResult: (event: T) => R;

	constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
		this.isComplete = isComplete;
		this.extractResult = extractResult;
		this.finalResultPromise = new Promise((resolve) => {
			this.resolveFinalResult = resolve;
		});
	}

	push(event: T): void {
		// 流结束后再 push 的事件直接丢弃，避免脏事件影响消费者。
		if (this.done) return;

		if (this.isComplete(event)) {
			this.done = true;
			this.resolveFinalResult(this.extractResult(event));
		}

		// 有等待者就立刻交付，否则入队。
		const waiter = this.waiting.dequeue();
		if (waiter) {
			waiter({ value: event, done: false });
		} else {
			this.queue.enqueue(event);
		}
	}

	end(result?: R): void {
		this.done = true;
		if (result !== undefined) {
			this.resolveFinalResult(result);
		}
		// 唤醒所有还在等下一个事件的消费者，让 async iterator 正常退出。
		while (this.waiting.length > 0) {
			const waiter = this.waiting.dequeue()!;
			waiter({ value: undefined as unknown as T, done: true });
		}
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			if (this.queue.length > 0) {
				yield this.queue.dequeue()!;
			} else if (this.done) {
				return;
			} else {
				const result = await new Promise<IteratorResult<T>>((resolve) => this.waiting.enqueue(resolve));
				if (result.done) return;
				yield result.value;
			}
		}
	}

	result(): Promise<R> {
		return this.finalResultPromise;
	}
}

/**
 * 一次助手响应的事件流，额外负责计时：
 * 最终消息（done 事件的 message、error 事件的 error，或 end(result) 传入的 result）会得到 durationMs，
 * 用单调时钟从流创建时刻算起；如果消息已经带 durationMs，或它的 timestamp 早于流创建时间
 * （说明响应在别处开始、这里只是转发），则不写 durationMs。
 */
export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	readonly #startedAt = Date.now();
	readonly #startedAtMonotonic = performance.now();

	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") {
					return event.message;
				} else if (event.type === "error") {
					return event.error;
				}
				throw new Error("Unexpected event type for final result");
			},
		);
	}

	override push(event: AssistantMessageEvent): void {
		if (event.type === "done") this.#time(event.message);
		else if (event.type === "error") this.#time(event.error);
		super.push(event);
	}

	override end(result?: AssistantMessage): void {
		if (result !== undefined) this.#time(result);
		super.end(result);
	}

	#time(message: AssistantMessage): void {
		if (this.done || message.durationMs !== undefined || message.timestamp < this.#startedAt) return;
		message.durationMs = Math.max(0, Math.round(performance.now() - this.#startedAtMonotonic));
	}
}

/** 工厂函数：扩展/适配器统一通过它创建流。 */
export function createAssistantMessageEventStream(): AssistantMessageEventStream {
	return new AssistantMessageEventStream();
}
