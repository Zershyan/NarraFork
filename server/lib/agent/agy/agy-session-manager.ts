import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getNarraforkHome } from "../../narrafork-home";
import { AgyAcpClient, type AgySessionState } from "./agy-client";
import { resolveAgyExecutable } from "./agy-locate";
import { discoverAgyModels, invalidateAgyModelCache, peekAgyProbe } from "./agy-models";
import type { AgyProviderSettings } from "./agy-settings";

interface SessionRecord {
	sessionId: string;
	cwd: string;
	workspace?: string;
}
export interface AgyBinding extends SessionRecord {
	client: AgyAcpClient;
	session: AgySessionState;
}
interface BindingStore {
	load(key: string): Promise<SessionRecord | undefined>;
	save(key: string, record: SessionRecord): Promise<void>;
}
interface AgySessionManagerOptions {
	settings?: AgyProviderSettings;
	resolveExecutable?: (configured?: string) => string | null;
	createClient?: (executable: string) => AgyAcpClient;
	store?: BindingStore;
}

function bindingFile(key: string): [string, string] {
	const root = join(getNarraforkHome(), "antigravity", "sessions");
	return [root, join(root, `${createHash("sha256").update(key).digest("hex")}.json`)];
}

const localBindings: BindingStore = {
	async load(key) {
		const [, file] = bindingFile(key);
		try {
			const record = JSON.parse(await readFile(file, "utf8")) as SessionRecord | null;
			if (!record?.sessionId || typeof record.cwd !== "string")
				throw new Error("Antigravity 的会话绑定无效");
			return record;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	},
	async save(key, record) {
		const [root, file] = bindingFile(key);
		await mkdir(root, { recursive: true });
		const temporary = `${file}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
			await rename(temporary, file);
		} finally {
			await rm(temporary, { force: true });
		}
	},
};

export class AgySessionManager {
	private current?: { executable: string; client: AgyAcpClient };
	private connecting?: Promise<AgyAcpClient>;
	private readonly bindings = new Map<string, AgyBinding>();
	private readonly active = new Set<string>();
	private readonly idleListeners = new Set<() => void>();
	private changing = false;
	private settings?: AgyProviderSettings;
	private readonly store: BindingStore;
	private readonly unknownTools = new Set<string>();

	constructor(private readonly options: AgySessionManagerOptions) {
		this.store = options.store ?? localBindings;
		this.settings = options.settings;
	}

	configure(settings?: AgyProviderSettings): void {
		this.settings = settings;
	}

	resolveExecutable(): string | null {
		return this.settings?.disabled
			? null
			: (this.options.resolveExecutable ?? resolveAgyExecutable)(this.settings?.executablePath);
	}

	isAvailable(): boolean {
		return Boolean(this.resolveExecutable());
	}

	async probe(signal: AbortSignal, force = false) {
		const executable = this.resolveExecutable();
		if (!executable || this.changing) return peekAgyProbe(executable);
		const release = this.acquireTurn(`catalog:${randomUUID()}`, signal);
		try {
			return await discoverAgyModels(executable, getNarraforkHome(), force);
		} finally {
			release();
		}
	}

	acquireTurn(key: string, signal: AbortSignal): () => void {
		signal.throwIfAborted();
		if (this.changing) throw new Error("Antigravity 正在登录或换号，请稍后重试");
		if (this.active.has(key)) throw new Error("这个 Antigravity 会话仍有轮次正在运行");
		this.active.add(key);
		return () => {
			this.active.delete(key);
			if (!this.active.size) for (const wake of this.idleListeners) wake();
		};
	}

	private async connect(executable: string): Promise<AgyAcpClient> {
		const current = this.current;
		if (current?.executable === executable && current.client.alive) return current.client;
		if (current && current.executable !== executable && this.active.size > 1) {
			throw new Error("Antigravity 路径已改动，等待原有轮次结束后再重新连接");
		}
		if (current) await this.stopClient();
		const client = this.options.createClient?.(executable) ?? new AgyAcpClient({ executable });
		this.current = { executable, client };
		try {
			await client.initialize();
			return client;
		} catch (error) {
			await this.stopClient();
			throw error;
		}
	}

	private async getClient(): Promise<AgyAcpClient> {
		const executable = this.resolveExecutable();
		if (!executable) throw new Error("Antigravity 未安装或已停用");
		this.connecting ??= this.connect(executable).finally(() => {
			this.connecting = undefined;
		});
		return this.connecting;
	}

	async bind(key: string, cwd: string, workspace?: string): Promise<AgyBinding> {
		const existing = this.bindings.get(key);
		const client = await this.getClient();
		if (existing?.client === client && existing.cwd === cwd && existing.workspace === workspace)
			return existing;
		const saved = existing ?? (await this.store.load(key));
		if (existing?.client === client) {
			if (!client.capabilities?.sessionCapabilities?.close)
				throw new Error("当前 Antigravity 版本不能安全地切换此会话的工作区");
			await client.closeSession(existing.sessionId);
			this.bindings.delete(key);
		}
		const session = saved
			? await client.loadSession(saved.sessionId, cwd)
			: await client.newSession(cwd);
		const record = { sessionId: session.sessionId, cwd, workspace };
		if (
			record.sessionId !== saved?.sessionId ||
			record.cwd !== saved?.cwd ||
			record.workspace !== saved?.workspace
		) {
			try {
				await this.store.save(key, record);
			} catch (error) {
				await client.closeSession(session.sessionId).catch(() => undefined);
				throw error;
			}
		}
		const binding = { ...record, session, client };
		this.bindings.set(key, binding);
		return binding;
	}

	async changeAccount<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (this.changing) throw new Error("Antigravity 已有正在进行的登录或换号");
		this.changing = true;
		try {
			await this.waitForIdle(signal);
			signal?.throwIfAborted();
			await this.stopClient();
			signal?.throwIfAborted();
			return await operation();
		} finally {
			invalidateAgyModelCache();
			this.changing = false;
		}
	}

	private async waitForIdle(signal?: AbortSignal): Promise<void> {
		const deadline = AbortSignal.timeout(5_000);
		const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
		stop.throwIfAborted();
		if (!this.active.size) return;
		await new Promise<void>((resolve, reject) => {
			const done = () => {
				detach();
				resolve();
			};
			const interrupted = () => {
				detach();
				reject(new Error("Antigravity 仍有正在运行的轮次，本次换号未执行"));
			};
			const detach = () => {
				this.idleListeners.delete(done);
				stop.removeEventListener("abort", interrupted);
			};
			this.idleListeners.add(done);
			stop.addEventListener("abort", interrupted, { once: true });
		});
	}

	private async stopClient(): Promise<void> {
		const current = this.current;
		if (current) await current.client.close();
		if (this.current === current) this.current = undefined;
		this.bindings.clear();
		if (current) invalidateAgyModelCache();
	}

	recordUnknownTool(name: string): void {
		if (name && this.unknownTools.size < 128) this.unknownTools.add(name.slice(0, 160));
	}

	listUnknownTools(): string[] {
		return [...this.unknownTools].sort();
	}
}

let manager: AgySessionManager | undefined;
export function getAgySessionManager(settings?: AgyProviderSettings): AgySessionManager {
	manager ??= new AgySessionManager({ settings });
	manager.configure(settings);
	return manager;
}
