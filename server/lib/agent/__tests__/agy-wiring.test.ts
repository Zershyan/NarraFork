/**
 * 模块装配冒烟测试。
 *
 * 只验证装配关系（导入可解析、关键导出存在、纯函数行为正确），不接触真实
 * `agy` 进程、系统钥匙串或网络。权限判定的细节见 `agy-permission-runtime.test.ts`。
 */

import { describe, expect, test } from "bun:test";
import type { AcpRequestPermissionParams } from "../agy/acp-protocol";
import { agyProcessEnvironment, AgyTransport } from "../agy/acp-transport";
import {
	acpPermissionOutcome,
	AgyAcpClient,
	type AgyPermissionDispatcher,
	AgyProtocolVersionError,
	type AgySessionEvent,
	type AgySessionState,
	translateAcpUpdate,
} from "../agy/agy-client";
import { agyEventStream, projectAgyActivity } from "../agy/agy-event-source";
import { findAgyAuthUrl, getAgyLogin, openAgyLogin, submitAgyLogin } from "../agy/agy-login";
import { AgySessionManager } from "../agy/agy-session-manager";
import { agyTurnEventStream, chooseAgyReplayAction, configureAgySession } from "../agy/agy-turn";
import type { AgentEvent } from "../types";
import { classifyAgyProbeFailure, extractCatalog } from "../agy/agy-models";
import { agyManifestUrl, resolveAgyExecutable } from "../agy/agy-locate";
import { bareAgyModel, isAgyModel } from "../agy/agy-provider";
import { AGY_PROVIDER_PREFIX } from "../agy/agy-settings";

describe("resolveAgyExecutable", () => {
	test("找不到时返回 null 而不是抛错", () => {
		expect(resolveAgyExecutable("/definitely/not/here/agy")).toBeNull();
	});
});

test("ACP 与登录子进程只继承必要环境，不继承 NF 或 Google 的凭据", () => {
	const allowed = {
		Path: "fixture-bin",
		UserProfile: "fixture-home",
		https_proxy: "http://fixture.invalid",
	};
	expect(
		agyProcessEnvironment({
			...allowed,
			SSH_CONNECTION: "fixture",
			Gemini_Force_File_Storage: "1",
			AGY_FORCE_FILE_STORAGE: "1",
			GOOGLE_APPLICATION_CREDENTIALS: "fixture.json",
			GOOGLE_API_KEY: "fixture",
			GEMINI_API_KEY: "fixture",
			NARRAFORK_API_KEY: "fixture",
		}),
	).toEqual(allowed);
});

describe("agyManifestUrl", () => {
	test("按平台给出分发清单地址", () => {
		expect(agyManifestUrl()).toContain("/manifests/");
	});
});

describe("模型前缀", () => {
	test("识别 antigravity 前缀并剥离", () => {
		expect(isAgyModel(`${AGY_PROVIDER_PREFIX}:gemini-4-neon`)).toBe(true);
		expect(isAgyModel("gemini:gemini-4-neon")).toBe(false);
		expect(bareAgyModel(`${AGY_PROVIDER_PREFIX}:gemini-4-neon`)).toBe("gemini-4-neon");
	});
});

test("目录探测只把确认的协议版本不匹配标为不兼容", () => {
	expect(classifyAgyProbeFailure(new AgyProtocolVersionError())).toBe("incompatible");
	expect(classifyAgyProbeFailure(new Error("Authentication required"))).toBe("login_required");
	expect(classifyAgyProbeFailure(new Error("No model choices"))).toBe("unavailable");
});

describe("extractCatalog", () => {
	test("按 category 取出模型与思考档位，不用 availableModels", () => {
		const catalog = extractCatalog([
			{
				id: "model",
				category: "model",
				currentValue: "a",
				options: [{ value: "a", name: "Model A" }, { value: "b" }],
			},
			{
				id: "thought_level",
				category: "thought_level",
				options: [{ value: "low" }, { value: "high" }],
			},
		]);
		expect(catalog.models).toEqual([
			{ id: "a", name: "Model A" },
			// 没有 name 时回落到 id，不让列表出现空标签。
			{ id: "b", name: "b" },
		]);
		expect(catalog.thoughtLevels).toEqual(["low", "high"]);
	});

	test("缺少对应 option 时返回空数组", () => {
		expect(extractCatalog([])).toEqual({ models: [], thoughtLevels: [] });
	});
});

const session: AgySessionState = { sessionId: "session", configOptions: [] };
function permission(): AcpRequestPermissionParams {
	return {
		sessionId: session.sessionId,
		toolCall: { toolCallId: "tool", status: "pending" },
		options: [
			{ kind: "allow_once", optionId: "allow" },
			{ kind: "reject_once", optionId: "reject" },
		],
	};
}

function eventFixture(prompt: () => Promise<{ stopReason: string }>) {
	let listener: ((event: AgySessionEvent) => void) | undefined;
	let permissionHandler: AgyPermissionDispatcher | undefined;
	let cancels = 0;
	let closes = 0;
	return {
		client: {
			subscribe(_id: string, fn: typeof listener) {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
			setPermissionDispatcher(_id: string, fn: AgyPermissionDispatcher) {
				permissionHandler = fn;
				return () => {
					permissionHandler = undefined;
				};
			},
			prompt,
			cancel: async () => {
				cancels++;
			},
			close: async () => {
				closes++;
			},
		} as unknown as AgyAcpClient,
		emit(update: Parameters<typeof translateAcpUpdate>[0]) {
			const event = translateAcpUpdate(update);
			if (event) listener?.(event);
		},
		requestPermission: () => {
			if (!permissionHandler) throw new Error("没有注册 ACP 权限处理器");
			return permissionHandler(session.sessionId, permission());
		},
		stats: () => ({ cancels, closes, registered: Boolean(permissionHandler) }),
	};
}

test("扁平工具增量与权限请求合并，获得当前回执后才同意", async () => {
	const fixture = eventFixture(async () => {
		fixture.emit({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "正准备读取" },
		});
		fixture.emit({
			sessionUpdate: "tool_call",
			toolCallId: "tool",
			name: "read_file",
			status: "in_progress",
		});
		fixture.emit({
			sessionUpdate: "tool_call_update",
			toolCallId: "tool",
			rawInput: { Path: "a.txt" },
		});
		const decision = await fixture.requestPermission();
		expect(acpPermissionOutcome(permission(), decision)).toEqual({
			outcome: { outcome: "selected", optionId: "allow" },
		});
		fixture.emit({
			sessionUpdate: "tool_call_update",
			toolCallId: "tool",
			status: "completed",
			rawOutput: "工具结果",
		});
		return { stopReason: "end_turn" };
	});
	const events: AgentEvent[] = [];
	const binding = { toolCallId: "row", attempt: 1 };
	let toolUseId: string | undefined;
	for await (const event of agyEventStream({
		client: fixture.client,
		session,
		content: "读取项目中的文件",
		signal: new AbortController().signal,
		decidePermission: async (params, receipt) => {
			expect(receipt.binding).toBe(binding);
			if (!toolUseId) throw new Error("工具卡未持久化");
			expect(receipt.toolUseId).toBe(toolUseId);
			expect(params.toolCall.rawInput).toEqual({ Path: "a.txt" });
			return { allow: true };
		},
	})) {
		events.push(event);
		if (event.type === "block_complete" && event.block.type === "tool_use") {
			toolUseId = event.block.toolUseId;
			expect(event.block.name).toBe("Read");
			event.onToolPersisted?.(binding);
		}
	}
	expect(events.find((event) => event.type === "tool_result")).toMatchObject({
		toolUseId,
		toolCallBinding: binding,
		output: "工具结果",
		isError: false,
	});
	expect(events.find((event) => event.type === "assistant_message")).toMatchObject({
		toolUses: [],
	});
	expect(events.at(-1)?.type).toBe("done");
	expect(fixture.stats()).toEqual({ cancels: 0, closes: 0, registered: false });
});

test("本地 ACP 替身走通回放去重、图片请求、单次审批和断线", async () => {
	const script = String.raw`
setTimeout(() => process.exit(1), 3000).unref();
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
const update = (fields) => send({ method: "session/update", params: { sessionId: "fixture", update: fields } });
let promptId;
function receive({ id, method, params, result }) {
	if (method === "initialize") {
		send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
	} else if (method === "session/load") {
		update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "past" } });
		update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "past reply" } });
		send({ id, result: {} });
	} else if (method === "session/prompt" && promptId !== undefined) {
		process.exit(0);
	} else if (method === "session/prompt") {
		const [image, extra] = params.prompt;
		if (params.sessionId !== "fixture" || extra || image?.type !== "image" || image.mimeType !== "image/png" || image.data !== "Zml4dHVyZQ==") throw Error("unexpected prompt");
		promptId = id;
		update({ sessionUpdate: "tool_call", toolCallId: "file", name: "read_file", rawInput: { Path: "fixture.txt" } });
		send({ id: "permission", method: "session/request_permission", params: { sessionId: "fixture", toolCall: { toolCallId: "file" }, options: [{ kind: "allow_once", optionId: "one" }, { kind: "allow_always", optionId: "all" }] } });
	} else if (id === "permission" && result?.outcome?.optionId === "one") {
		update({ sessionUpdate: "tool_call_update", toolCallId: "file", status: "completed", rawOutput: "fixture output" });
		send({ id: promptId, result: { stopReason: "end_turn" } });
	} else throw Error("unexpected request");
}
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	for (let end; (end = buffer.indexOf("\n")) >= 0;) {
		const frame = buffer.slice(0, end);
		buffer = buffer.slice(end + 1);
		receive(JSON.parse(frame));
	}
}
`;
	const options = { executable: process.execPath, cwd: process.env.HOME };
	const transport = new AgyTransport({ ...options, args: ["--no-env-file", "-e", script] });
	const client = new AgyAcpClient(options, transport);
	const deadline = setTimeout(() => void client.close().catch(() => undefined), 4000);
	try {
		const replayEvents: AgySessionEvent[] = [];
		const unsubscribe = client.subscribe("fixture", (event) => replayEvents.push(event));
		const loaded = await client.loadSession("fixture", options.cwd as string);
		unsubscribe();
		expect(loaded).toMatchObject({ promptHistoryCount: 1, lastReplayedUserText: "past" });
		expect(replayEvents).toEqual([]);

		const binding = { toolCallId: "wire-row", attempt: 1 };
		const events: AgentEvent[] = [];
		for await (const event of agyEventStream({
			client,
			session: loaded,
			content: "",
			images: [{ mimeType: "image/png", data: "Zml4dHVyZQ==" }],
			signal: AbortSignal.timeout(2500),
			decidePermission: async (params, receipt) => {
				expect(params.toolCall.rawInput).toEqual({ Path: "fixture.txt" });
				expect(receipt.binding).toBe(binding);
				return { allow: true };
			},
		})) {
			if (event.type === "block_complete") event.onToolPersisted?.(binding);
			events.push(event);
		}
		expect(events.find((event) => event.type === "tool_result")).toMatchObject({
			output: "fixture output",
			toolCallBinding: binding,
			isError: false,
		});
		expect(events.at(-1)?.type).toBe("done");
		expect(loaded.promptHistoryCount).toBe(2);
		await expect(client.prompt("fixture", "disconnect")).rejects.toThrow(
			/ACP 输出已关闭|进程已退出/,
		);
		expect(client.alive).toBe(false);
		expect(loaded.promptHistoryCount).toBeUndefined();
	} finally {
		clearTimeout(deadline);
		await client.close();
	}
});

test("取消不会无限等待 prompt，已取消的轮次不发送请求", async () => {
	const pending = Promise.withResolvers<{ stopReason: string }>();
	const started = Promise.withResolvers<void>();
	const fixture = eventFixture(() => {
		started.resolve();
		return pending.promise;
	});
	const controller = new AbortController();
	const options = {
		client: fixture.client,
		session,
		content: "你好",
		signal: controller.signal,
		decidePermission: async () => ({ allow: false }),
	};
	const stream = agyEventStream(options);
	const next = stream.next();
	await started.promise;
	controller.abort();
	const outcome = await Promise.race([next, Bun.sleep(50).then(() => "timeout")]);
	pending.resolve({ stopReason: "cancelled" });
	await stream.return(undefined);
	expect(outcome).toMatchObject({ value: { type: "error", message: "Aborted" } });
	expect(fixture.stats()).toEqual({ cancels: 1, closes: 0, registered: false });
	const neverStarted = eventFixture(async () => {
		throw new Error("不应发送请求");
	});
	for await (const event of agyEventStream({ ...options, client: neverStarted.client })) {
		expect(event).toMatchObject({ type: "error", message: "Aborted" });
	}
	expect(neverStarted.stats().cancels).toBe(0);
});

test("上游未结算已批准的工具时，不把 end_turn 当作正常结束", async () => {
	const fixture = eventFixture(async () => {
		fixture.emit({ sessionUpdate: "tool_call", toolCallId: "tool", name: "read_file" });
		expect((await fixture.requestPermission()).allow).toBe(true);
		return { stopReason: "end_turn" };
	});
	const events: AgentEvent[] = [];
	const consume = async () => {
		for await (const event of agyEventStream({
			client: fixture.client,
			session,
			content: "测试未结算工具",
			signal: AbortSignal.timeout(2500),
			decidePermission: async () => ({ allow: true }),
		})) {
			if (event.type === "block_complete") {
				event.onToolPersisted?.({ toolCallId: "pending-row", attempt: 1 });
			}
			events.push(event);
		}
	};
	await expect(consume()).rejects.toMatchObject({ retrySafe: false });
	expect(events.at(-1)).toMatchObject({ type: "tool_result", isError: true });
	expect(events.every((event) => event.type !== "done")).toBe(true);
});

test("上游截断不会被当作正常结束", async () => {
	const fixture = eventFixture(async () => ({ stopReason: "max_tokens" }));
	const events = [];
	for await (const event of agyEventStream({
		client: fixture.client,
		session,
		content: "你好",
		signal: new AbortController().signal,
		decidePermission: async () => ({ allow: false }),
	}))
		events.push(event.type);
	expect(events).toEqual(["output_truncated"]);
});

test("选定模型、思考档位和计划模式分别读取 configOptions 并确认结果", async () => {
	const state: AgySessionState = {
		sessionId: "session",
		models: { availableModels: [{ modelId: "b-high" }] },
		configOptions: [
			{
				id: "model-config",
				category: "model",
				currentValue: "a",
				options: [{ group: "Gemini", options: [{ value: "b" }] }],
			},
			{ id: "thought_level", currentValue: "low", options: [{ value: "high" }] },
			{ id: "mode", currentValue: "default", options: [{ value: "plan" }] },
		],
	};
	const requests: string[] = [];
	const context = {
		model: "antigravity:b",
		reasoningEffort: "high" as const,
		planMode: true,
		signal: new AbortController().signal,
		settings: undefined,
	};
	await configureAgySession(
		{
			setConfigOption: async (_id, key, value) => {
				requests.push(`${key}=${value}`);
				const option = state.configOptions.find((option) => option.id === key);
				if (!option) throw new Error("不存在该模型选项");
				option.currentValue = value;
			},
		},
		state,
		context,
	);
	expect(requests).toEqual(["mode=plan", "model-config=b", "thought_level=high"]);
	await expect(
		configureAgySession({ setConfigOption: async () => {} }, state, {
			...context,
			model: "antigravity:unknown",
		}),
	).rejects.toThrow("不支持 model");
});

test("进程退出后用原会话标识恢复，不自动新建", async () => {
	const operations: string[] = [];
	function client() {
		return {
			alive: true,
			initialize: async () => {},
			close: async () => {
				operations.push("close");
			},
			newSession: async () => {
				operations.push("new");
				return session;
			},
			loadSession: async (id: string) => {
				operations.push(`load:${id}`);
				return session;
			},
		};
	}
	const first = client();
	const clients = [first, client()];
	let saved: { sessionId: string; cwd: string } | undefined;
	const manager = new AgySessionManager({
		resolveExecutable: () => "mock",
		createClient: () => clients.shift() as unknown as AgyAcpClient,
		store: {
			load: async () => saved,
			save: async (_key, record) => {
				saved = record;
			},
		},
	});
	const binding = await manager.bind("nf", "D:/workspace");
	first.alive = false;
	const restored = await manager.bind("nf", "D:/workspace");
	expect(restored.sessionId).toBe(binding.sessionId);
	expect(operations).toEqual(["new", "close", "load:session"]);
});

test("登录链接只接受 Google 的 OAuth URL", () => {
	expect(
		findAgyAuthUrl(
			"诊断 https://example.test/ 然后 https://accounts.google.com/o/oauth2/v2/auth?client_id=fake",
		),
	).toContain("accounts.google.com/o/oauth2/");
	expect(
		findAgyAuthUrl("https://accounts.google.com.example.test/o/oauth2/v2/auth?client_id=fake"),
	).toBeUndefined();
});

test("回放只在可核验时续接，不能把先前相同文本或图片误认作本轮", () => {
	const same = { ...session, lastReplayedUserText: "相同的文本", replayedUserTurns: 3 };
	expect(chooseAgyReplayAction(same, 3, { content: "相同的文本" })).toBe("resend");
	expect(chooseAgyReplayAction(same, 2, { content: "相同的文本" })).toBe("continue");
	expect(() =>
		chooseAgyReplayAction(same, 2, {
			content: "相同的文本",
			images: [{ format: "png", base64: "fake" }],
		}),
	).toThrow("无法确认");
});

test("计划、子会话、压缩和累计成本只作为展示数据投影", () => {
	const started = projectAgyActivity(
		{},
		{
			type: "plan",
			update: { sessionUpdate: "plan", entries: [{ content: "完成检查", status: "in_progress" }] },
		},
	);
	const child = projectAgyActivity(started, {
		type: "subagent",
		update: { sessionUpdate: "subagent_update", sessionId: "child", title: "检查员" },
	});
	const compact = projectAgyActivity(child, {
		type: "compaction",
		update: { sessionUpdate: "compaction_update", status: "completed" },
	});
	const usage = projectAgyActivity(compact, {
		type: "usage",
		cost: { amount: 0.25, currency: "credits" },
	});
	expect(usage).toMatchObject({
		plans: [{ entries: [{ text: "完成检查", status: "in_progress" }] }],
		children: [{ id: "child", label: "检查员" }],
		compaction: "completed",
		cost: { amount: 0.25, unit: "credits" },
	});
});

test("图形登录绑定发起者且以凭据变化判定，不采信进程退出码", async () => {
	for (const changed of [true, false]) {
		let submitted = false;
		const completed = Promise.withResolvers<[number, undefined, undefined]>();
		const ready = Promise.withResolvers<void>();
		const manager = new AgySessionManager({ resolveExecutable: () => "fake-agy" });
		const login = openAgyLogin("admin", manager, {
			platform: "win32",
			accounts: {
				captureCurrent: async () => null,
				currentFingerprint: async () => (changed && submitted ? "new" : "old"),
			},
			start: (_exe, onUrl) => {
				onUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=fake");
				ready.resolve();
				return {
					finished: completed.promise,
					submit: async () => {
						submitted = true;
						completed.resolve([changed ? 9 : 0, undefined, undefined]);
					},
				};
			},
		});
		await ready.promise;
		expect(() => getAgyLogin("other-admin", login.id)).toThrow("不存在");
		await expect(
			submitAgyLogin("admin", login.id, "https://example.test/?code=fake"),
		).rejects.toThrow("不匹配");
		await submitAgyLogin("admin", login.id, "mock-code");
		const deadline = Date.now() + 500;
		while (getAgyLogin("admin", login.id).state === "submitted" && Date.now() < deadline)
			await Bun.sleep(1);
		const state = getAgyLogin("admin", login.id);
		expect(state.state).toBe(changed ? "success" : "failed");
		expect(state.authUrl).toBeUndefined();
	}
});

test.each([
	"无进展",
	"已有输出",
	"已有工具",
] as const)("耗尽额度后恢复同一会话，只在安全时续跑：%s", async (progress) => {
	const calls: string[] = [];
	const options = [{ id: "mode", currentValue: "default", options: [{ value: "default" }] }];
	const before = { sessionId: "keep-this-id", configOptions: options, promptHistoryCount: 0 };
	const first = eventFixture(async () => {
		if (progress === "已有输出") {
			first.emit({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "部分结果" },
			});
		}
		if (progress === "已有工具") {
			first.emit({ sessionUpdate: "tool_call", toolCallId: "pending-read", name: "read_file" });
		}
		throw new Error("quota exhausted");
	});
	Object.assign(first.client, {
		alive: true,
		initialize: async () => ({}),
		newSession: async () => before,
		close: async () => {
			calls.push("close");
		},
	});
	const second = eventFixture(async () => ({ stopReason: "end_turn" })).client;
	Object.assign(second, {
		alive: true,
		initialize: async () => ({}),
		loadSession: async (id: string) => {
			calls.push(`load:${id}`);
			return { ...before, replayedUserTurns: 1, lastReplayedUserText: "测试消息" };
		},
		prompt: async (_id: string, input: string) => {
			calls.push(input);
			return { stopReason: "end_turn" };
		},
	});
	let persisted: { sessionId: string; cwd: string } | undefined;
	const clients = [first.client, second];
	const manager = new AgySessionManager({
		resolveExecutable: () => "fake-agy",
		createClient: () => {
			const client = clients.shift();
			if (!client) throw new Error("不应创建更多进程");
			return client;
		},
		store: {
			load: async () => persisted,
			save: async (_id, value) => {
				persisted = value;
			},
		},
	});
	const settings = { autoSwitchAccount: true };
	manager.configure(settings);
	const accounts = [
		{ id: "first", updatedAt: "" },
		{ id: "second", updatedAt: "" },
	];
	const events = [];
	for await (const event of agyTurnEventStream(
		{
			model: "antigravity:default",
			cwd: "D:/fixture",
			nfSessionId: "nf",
			content: "测试消息",
			signal: new AbortController().signal,
			settings,
			resolvePermission: async () => ({ allow: false }),
		},
		{
			platform: "win32",
			getManager: () => manager,
			accounts: {
				state: async () => ({ accounts, activeId: "first" }),
				captureCurrent: async () => accounts[0],
				switchTo: async (id) => {
					calls.push(`switch:${id}`);
				},
			},
		},
	))
		events.push(event);
	const switched = ["close", "switch:second", "load:keep-this-id"];
	if (progress === "无进展") {
		expect(calls).toEqual([...switched, "继续处理刚才的用户请求。"]);
		expect(events).toEqual([{ type: "done" }]);
	} else {
		expect(calls).toEqual(switched);
		expect(events.at(-1)).toMatchObject({
			type: "error",
			message: expect.stringContaining("未自动重做"),
		});
	}
	if (progress === "已有输出") {
		expect(events[1]).toMatchObject({
			type: "block_complete",
			block: { text: "部分结果", completed: false },
		});
	}
});
