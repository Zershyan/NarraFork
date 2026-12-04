import { randomUUID } from "node:crypto";
import { agyProcessEnvironment } from "./acp-transport";
import { agyAccounts } from "./agy-accounts";
import type { AgySessionManager } from "./agy-session-manager";

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const MAX_LOGIN_LINE = 8192;

type LoginState = "starting" | "waiting" | "submitted" | "success" | "failed" | "cancelled";
export interface AgyLoginStatus {
	id: string;
	state: LoginState;
	authUrl?: string;
	error?: string;
}

export function findAgyAuthUrl(line: string): string | undefined {
	for (const match of line.matchAll(/https:\/\/[^\s"'<>]+/g)) {
		try {
			const url = new URL(match[0]);
			if (
				url.origin === "https://accounts.google.com" &&
				!url.username &&
				!url.password &&
				(url.pathname.startsWith("/o/oauth2/") || url.pathname.startsWith("/signin/oauth")) &&
				url.searchParams.get("client_id")
			)
				return url.toString();
		} catch {
			/* 略过非 OAuth 链接。 */
		}
	}
}

function startAgyLogin(executable: string, onUrl: (url: string) => void, signal: AbortSignal) {
	signal.throwIfAborted();
	const proc = Bun.spawn([executable, "acp", "--login"], {
		env: agyProcessEnvironment(),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	const cancel = () => {
		try {
			proc.kill();
		} catch {
			/* 进程已经退出。 */
		}
	};
	signal.addEventListener("abort", cancel, { once: true });
	const pump = async (stream: ReadableStream<Uint8Array>) => {
		const decoder = new TextDecoder();
		const reader = stream.getReader();
		let line = "";
		try {
			while (!signal.aborted) {
				const { value, done } = await reader.read();
				line += done ? decoder.decode() : decoder.decode(value, { stream: true });
				const lines = line.split(/\r?\n/);
				line = lines.pop() ?? "";
				if (done && line) lines.push(line);
				for (const item of lines) {
					const url = item.length <= MAX_LOGIN_LINE ? findAgyAuthUrl(item) : undefined;
					if (url) onUrl(url);
				}
				if (done) break;
				if (line.length > MAX_LOGIN_LINE) line = "";
			}
		} finally {
			reader.releaseLock();
		}
	};
	const settleRead = (stream: ReadableStream<Uint8Array>) =>
		pump(stream).catch(() => {
			if (!signal.aborted) cancel();
		});
	const finished = Promise.all([
		proc.exited,
		settleRead(proc.stdout),
		settleRead(proc.stderr),
	]).finally(() => {
		signal.removeEventListener("abort", cancel);
	});
	return {
		async submit(code: string) {
			signal.throwIfAborted();
			proc.stdin.write(`${code}\n`);
			await proc.stdin.flush();
		},
		finished,
	};
}

interface AgyLoginFlow extends AgyLoginStatus {
	owner: string;
	controller: AbortController;
	process?: ReturnType<typeof startAgyLogin>;
}
let flow: AgyLoginFlow | undefined;

function publicStatus(state: AgyLoginFlow): AgyLoginStatus {
	return { id: state.id, state: state.state, authUrl: state.authUrl, error: state.error };
}

function isPending(state: LoginState): boolean {
	return state === "starting" || state === "waiting" || state === "submitted";
}

interface AgyLoginDependencies {
	platform: NodeJS.Platform;
	accounts: Pick<typeof agyAccounts, "captureCurrent" | "currentFingerprint">;
	start: typeof startAgyLogin;
}

export function openAgyLogin(
	owner: string,
	manager: AgySessionManager,
	deps: AgyLoginDependencies = {
		platform: process.platform,
		accounts: agyAccounts,
		start: startAgyLogin,
	},
): AgyLoginStatus {
	if (deps.platform !== "win32") throw new Error("Antigravity 图形登录当前仅支持 Windows");
	if (flow && isPending(flow.state)) {
		if (flow.owner === owner) return publicStatus(flow);
		throw new Error("已有管理员正在登录 Antigravity");
	}
	const executable = manager.resolveExecutable();
	if (!executable) throw new Error("请先安装并启用 Antigravity");
	const current: AgyLoginFlow = {
		id: randomUUID(),
		owner,
		state: "starting",
		controller: new AbortController(),
	};
	flow = current;
	const expiry = AbortSignal.timeout(LOGIN_TIMEOUT_MS);
	const signal = AbortSignal.any([current.controller.signal, expiry]);
	void manager
		.changeAccount(async () => {
			await deps.accounts.captureCurrent();
			const before = await deps.accounts.currentFingerprint();
			current.process = deps.start(
				executable,
				(authUrl) => {
					if (current.state === "starting" && !signal.aborted) {
						current.state = "waiting";
						current.authUrl = authUrl;
					}
				},
				signal,
			);
			await current.process.finished;
			signal.throwIfAborted();
			const after = await deps.accounts.currentFingerprint();
			if (current.state !== "submitted" || !after || before === after)
				throw new Error("没有收到新的 Antigravity 登录凭据");
			await deps.accounts.captureCurrent();
			current.state = "success";
		}, signal)
		.catch(() => {
			current.state = current.controller.signal.aborted ? "cancelled" : "failed";
			current.error =
				current.state === "failed"
					? expiry.aborted
						? "Antigravity 登录超时"
						: "Antigravity 登录未完成，请确认授权或重试"
					: undefined;
		})
		.finally(() => {
			current.process = undefined;
			current.authUrl = undefined;
		});
	return publicStatus(current);
}

function ownedFlow(owner: string, id: string): AgyLoginFlow {
	if (!flow || flow.owner !== owner || flow.id !== id)
		throw new Error("此 Antigravity 登录会话不存在或已失效");
	return flow;
}

export function getAgyLogin(owner: string, id: string): AgyLoginStatus {
	return publicStatus(ownedFlow(owner, id));
}

export async function submitAgyLogin(
	owner: string,
	id: string,
	value: string,
): Promise<AgyLoginStatus> {
	const current = ownedFlow(owner, id);
	if (current.state !== "waiting" || !current.process || !current.authUrl)
		throw new Error("Antigravity 登录尚未就绪");
	const code = value.trim();
	if (!code || code.length > 4096 || !/^[!-~]+$/.test(code))
		throw new Error("请输入单行授权码或回调地址");
	if (code.includes("://")) {
		const callback = new URL(code);
		const authorization = new URL(current.authUrl);
		const redirect = authorization.searchParams.get("redirect_uri");
		const expected = redirect ? new URL(redirect) : undefined;
		if (
			!expected ||
			expected.origin !== callback.origin ||
			expected.pathname !== callback.pathname ||
			!callback.searchParams.get("code") ||
			(authorization.searchParams.has("state") &&
				callback.searchParams.get("state") !== authorization.searchParams.get("state"))
		) {
			throw new Error("回调地址不匹配，请核对当前登录或仅粘贴授权码");
		}
	}
	current.state = "submitted";
	current.authUrl = undefined;
	try {
		await current.process.submit(code);
	} catch {
		current.controller.abort();
		throw new Error("无法向 Antigravity 提交授权");
	}
	return publicStatus(current);
}

export function cancelAgyLogin(owner: string, id: string): AgyLoginStatus {
	const current = ownedFlow(owner, id);
	if (isPending(current.state)) {
		current.authUrl = undefined;
		current.controller.abort();
	}
	return publicStatus(current);
}
