import type { Subprocess } from "bun";
import type { AcpEnvelope } from "./acp-protocol";

interface AgyTransportOptions {
	executable: string;
	args: string[];
	cwd?: string;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

const REQUEST_TIMEOUT_MS = 15_000;
const EXIT_TIMEOUT_MS = 3_000;
const STDOUT_DRAIN_MS = 250;
const MAX_FRAME_CHARS = 16_000_000;
const MAX_PENDING_REQUESTS = 128;

const AGY_ENV = new Set([
	"HOME",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"USER",
	"USERNAME",
	"LOGNAME",
	"SYSTEMROOT",
	"WINDIR",
	"SYSTEMDRIVE",
	"COMSPEC",
	"PATHEXT",
	"PATH",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"PROGRAMW6432",
	"PROGRAMDATA",
	"LOCALAPPDATA",
	"APPDATA",
	"PUBLIC",
	"TEMP",
	"TMP",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"TERM",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
]);

export function agyProcessEnvironment(source = process.env): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(source).filter(
			([key, value]) => value !== undefined && AGY_ENV.has(key.toUpperCase()),
		),
	);
}

export class AgyTransportError extends Error {
	constructor(
		message: string,
		readonly code?: number,
		readonly data?: unknown,
	) {
		super(message);
		this.name = "AgyTransportError";
	}
}

export class AgyTransport {
	private proc?: Subprocess<"pipe", "pipe", "ignore">;
	private nextId = 1;
	private readonly pending = new Map<string, PendingRequest>();
	private buffer = "";
	private closed = false;
	private closing?: Promise<void>;
	private stdoutReader?: ReadableStreamDefaultReader<Uint8Array>;
	private stdoutDrain?: ReturnType<typeof setTimeout>;
	private notify?: (method: string, params: unknown) => void;
	private onIncomingRequest?: (method: string, params: unknown) => Promise<unknown>;

	constructor(private readonly options: AgyTransportOptions) {}

	get alive(): boolean {
		return Boolean(this.proc) && !this.closed;
	}

	async start(): Promise<void> {
		if (this.closed) throw new AgyTransportError("Antigravity 连接已关闭");
		if (this.proc) return;
		const { executable, args, cwd } = this.options;
		const proc = Bun.spawn([executable, ...args], {
			cwd,
			env: agyProcessEnvironment(),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
			windowsHide: true,
		});
		this.proc = proc;
		void this.pumpStdout(proc).finally(() => {
			this.shutdown("Antigravity 的 ACP 输出已关闭");
		});
		void proc.exited.then(
			(code) => {
				if (this.closed) return;
				if (code !== 0) this.shutdown(`Antigravity 进程异常退出（${code}）`);
				else {
					// 给最后一帧有限的读取时间，不无限等待 stdout 的 EOF。
					this.stdoutDrain = setTimeout(
						() => this.shutdown("Antigravity 进程已退出"),
						STDOUT_DRAIN_MS,
					);
				}
			},
			() => this.shutdown("无法确认 Antigravity 进程状态"),
		);
	}

	private async pumpStdout(proc: Subprocess<"pipe", "pipe", "ignore">): Promise<void> {
		const reader = proc.stdout.getReader();
		this.stdoutReader = reader;
		const decoder = new TextDecoder();
		try {
			while (!this.closed) {
				const { done, value } = await reader.read();
				if (done || this.closed) break;
				this.consume(decoder.decode(value, { stream: true }));
			}
		} catch (error) {
			this.shutdown(
				error instanceof AgyTransportError ? error.message : "Antigravity 的 ACP 输入无效",
			);
		} finally {
			this.stdoutReader = undefined;
			reader.releaseLock();
		}
	}

	private consume(chunk: string): void {
		this.buffer += chunk;
		let start = 0;
		for (let end = this.buffer.indexOf("\n"); end >= 0; end = this.buffer.indexOf("\n", start)) {
			if (end - start > MAX_FRAME_CHARS)
				throw new AgyTransportError("Antigravity 返回了超大的 ACP 帧");
			const line = this.buffer.slice(start, end).trim();
			start = end + 1;
			if (line) this.dispatch(line);
		}
		this.buffer = this.buffer.slice(start);
		if (this.buffer.length > MAX_FRAME_CHARS)
			throw new AgyTransportError("Antigravity 返回了超大的未结束 ACP 帧");
	}

	private dispatch(line: string): void {
		let envelope: AcpEnvelope | null;
		try {
			envelope = JSON.parse(line) as AcpEnvelope | null;
		} catch {
			return;
		}
		if (envelope?.jsonrpc !== "2.0") return;
		const { id, method, params } = envelope;
		if (typeof method === "string") {
			if (typeof id === "string" || typeof id === "number") void this.answer(id, method, params);
			else this.notify?.(method, params);
			return;
		}
		if (typeof id !== "string" && typeof id !== "number") return;
		const pending = this.pending.get(String(id));
		if (!pending) return;
		this.pending.delete(String(id));
		clearTimeout(pending.timer);
		if (envelope.error) {
			pending.reject(
				new AgyTransportError(
					typeof envelope.error.message === "string"
						? envelope.error.message.slice(0, 500)
						: "ACP 请求失败",
					envelope.error.code,
					envelope.error.data,
				),
			);
		} else pending.resolve(envelope.result);
	}

	private async answer(id: number | string, method: string, params: unknown): Promise<void> {
		let payload: AcpEnvelope;
		try {
			if (!this.onIncomingRequest) throw new Error("未注册 ACP 请求处理器");
			payload = { jsonrpc: "2.0", id, result: await this.onIncomingRequest(method, params) };
		} catch {
			payload = {
				jsonrpc: "2.0",
				id,
				error: { code: -32603, message: "ACP client could not answer" },
			};
		}
		await this.send(payload).catch(() => this.shutdown("无法应答 Antigravity 的 ACP 请求"));
	}

	private async send(payload: AcpEnvelope): Promise<void> {
		if (!this.proc || this.closed) throw new AgyTransportError("Antigravity 连接已关闭");
		const line = JSON.stringify(payload);
		if (line.length > MAX_FRAME_CHARS) throw new AgyTransportError("发往 Antigravity 的数据超限");
		this.proc.stdin.write(`${line}\n`);
		await this.proc.stdin.flush();
	}

	onRequest(handler: (method: string, params: unknown) => Promise<unknown>): void {
		this.onIncomingRequest = handler;
	}

	onNotification(handler: (method: string, params: unknown) => void): void {
		this.notify = handler;
	}

	request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
		if (!this.alive || this.pending.size >= MAX_PENDING_REQUESTS) {
			return Promise.reject(new AgyTransportError("Antigravity 连接不可用或待处理请求已满"));
		}
		const id = this.nextId++;
		const key = String(id);
		return new Promise((resolve, reject) => {
			const fail = (error: unknown) => {
				if (!this.pending.delete(key)) return;
				clearTimeout(timer);
				reject(error instanceof Error ? error : new AgyTransportError("ACP 请求发送失败"));
			};
			const timer =
				timeoutMs > 0
					? setTimeout(
							() => fail(new AgyTransportError(`Antigravity 请求超时：${method}`)),
							timeoutMs,
						)
					: undefined;
			this.pending.set(key, { resolve, reject, timer });
			void this.send({ jsonrpc: "2.0", id, method, params }).catch(fail);
		});
	}

	notification(method: string, params: unknown): Promise<void> {
		return this.send({ jsonrpc: "2.0", method, params });
	}

	close(): Promise<void> {
		this.shutdown("Antigravity 连接已关闭");
		this.closing ??= this.stopProcess();
		return this.closing;
	}

	private async stopProcess(): Promise<void> {
		const proc = this.proc;
		if (!proc) return;
		if (proc.exitCode === null) proc.kill();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				proc.exited,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new AgyTransportError("无法确认旧 Antigravity 进程已退出")),
						EXIT_TIMEOUT_MS,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	private shutdown(reason: string): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.stdoutDrain);
		void this.stdoutReader?.cancel().catch(() => undefined);
		this.buffer = "";
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new AgyTransportError(reason));
		}
		this.pending.clear();
	}
}
