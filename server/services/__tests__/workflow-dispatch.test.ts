import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { WORKFLOW_LIMITS } from "@shared/workflow";
import { eq } from "drizzle-orm";
import { cleanDb, readTestMessageContent } from "../../../tests/setup";
import {
	narratorBufferedMessages,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
	workflowChecks,
	workflowDeliveries,
	workflowEdges,
	workflowEdgeTypes,
	workflowMembers,
	workflows,
} from "../../db/schema";
import type { AgentInputPart } from "../../lib/agent/types";
import type { WorkflowDecisionModel } from "../workflow-dispatch-model";
import { closeRuntimeTestDb, getRuntimeTestDb } from "./agent-runtime-test-database";

const { db, sqlite, ready } = getRuntimeTestDb();
await ready;
const dbStub = { db, sqlite, activeDatabaseBackend: "sqlite", postgresRuntime: null };
mock.module("../../db", () => dbStub);
mock.module("@server/db", () => dbStub);
const inbox = await import("../agent-runtime/inbox");
const runService = await import("../agent-runtime/run");
const { tryClaimExecution } = await import("../agent-runtime/ownership");
const { deliverClaimedWorkflowInbox } = await import("../workflow-dispatch-inbox");
const {
	recordCompletedWorkflowTurn,
	recordWorkflowGitPush,
	sendBeforeWorkflowContinuation,
	runWorkflowDispatchOnce,
	wakeQueuedWorkflowRecipientsOnStartup,
} = await import("../workflow-dispatch");
const { isNaturallyCompletedWorkflowPass, isWorkflowMailboxRow, workflowTurnHistoryInputs } =
	await import("../workflow-dispatch-provenance");

const NOW = "2026-11-10T08:00:00.000Z";
const ACTOR = "original-actor";
const OTHER = "other-actor";
const A = "workflow-a";
const B = "workflow-b";
const C = "workflow-c";
const AB = "edge-a-b";
const BA = "edge-b-a";
const AC = "edge-a-c";
let seq = 0;

beforeEach(() => {
	seq = 0;
	cleanDb(sqlite);
	for (const id of [ACTOR, OTHER])
		db.insert(users).values({ id, username: id, passwordHash: "fixture", createdAt: NOW }).run();
	for (const id of [A, B, C])
		db.insert(narrators)
			.values({
				id,
				title: id,
				ownerUserId: ACTOR,
				type: "primary",
				status: "idle",
				cwd: process.cwd(),
				createdAt: NOW,
				updatedAt: NOW,
			})
			.run();
	db.insert(workflows)
		.values({ rootId: A, repositoryKey: "workflow-identity", repositoryPath: process.cwd() })
		.run();
	for (const id of [A, B, C])
		db.insert(workflowMembers).values({ rootId: A, narratorId: id, path: id }).run();
});

afterAll(async () => {
	await closeRuntimeTestDb(sqlite, { sessionTails: true });
});

function addEdge(
	id: string,
	fromId: string,
	toId: string,
	prompt: string,
	typeId: string | null = null,
) {
	db.insert(workflowEdges)
		.values({ id, rootId: A, fromId, toId, prompt, revision: 1, typeId })
		.run();
}

function setRule(
	id: string,
	toId: string,
	condition: "beforeContinuation" | "sessionEnded" | "userRequested" | "gitPushed",
	content: "conclusion" | "mergeRequest" = "conclusion",
) {
	db.insert(workflowEdges)
		.values({
			id,
			rootId: A,
			fromId: A,
			toId,
			prompt: "",
			revision: 1,
			rule: { condition: { kind: condition }, content: { kind: content } },
		})
		.run();
}
function addType(id: string, name: string) {
	db.insert(workflowEdgeTypes).values({ id, rootId: A, name, nameFold: name.toLowerCase() }).run();
}

function assistant(narratorId: string, id: string, text = `${id} result`) {
	db.insert(narratorMessages)
		.values({
			id,
			narratorId,
			role: "assistant",
			contentJson: [{ type: "text", text }],
			contentText: text,
			createdAt: NOW,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: `${id}-ref`, narratorId, messageId: id, seq: ++seq })
		.run();
}

function record(
	narratorId: string,
	assistantId: string,
	input: AgentInputPart[] = [{ text: "当轮输入" }],
	actorId = ACTOR,
) {
	recordCompletedWorkflowTurn({
		narratorId,
		assistantId,
		actorId,
		locale: "zh-CN",
		input,
		output: "当轮回复",
	});
}

function check(id: string) {
	return db.select().from(workflowChecks).where(eq(workflowChecks.id, id)).get();
}

function deliveries(id: string) {
	return db.select().from(workflowDeliveries).where(eq(workflowDeliveries.checkId, id)).all();
}

function mailbox(narratorId: string) {
	return db
		.select()
		.from(narratorBufferedMessages)
		.where(eq(narratorBufferedMessages.narratorId, narratorId))
		.all();
}

const noWake = () => {};
function modelFor(edgeId: string, text = "转达工作结论"): WorkflowDecisionModel {
	return async () => JSON.stringify({ messages: [{ edgeId, text }] });
}

async function takeDelivery(recipientId: string, schedule: "none" | "onNextTurn" = "none") {
	const owner = tryClaimExecution(recipientId, "run");
	if (!owner) throw new Error("测试收件箱没有拥有者");
	try {
		const row = await inbox.claimInboxHead(recipientId, () => true);
		if (!row) throw new Error("测试收件箱没有待投递消息");
		return await deliverClaimedWorkflowInbox(row, "zh-CN", schedule);
	} finally {
		owner.release();
	}
}

test("只按授权出边筛类型，第二步仅收到命中方向和同轮正文", async () => {
	addType("review", "审批");
	addType("build", "构建");
	addEdge(AB, A, B, "刚完成时给审批人简报", "review");
	addEdge(AC, A, C, "不应读到的未匹配提示", "build");
	addEdge(BA, B, A, "反向独立提示", "review");
	assistant(A, "reply");
	record(A, "reply");
	const model = mock<WorkflowDecisionModel>(async (request) => {
		const prompt = JSON.parse(request.prompt);
		expect(request.actorId).toBe(ACTOR);
		expect(prompt.input).toBe("当轮输入");
		expect(prompt.reply).toBe("当轮回复");
		if (request.stage === "types") {
			expect(prompt.types.map((type: { id: string }) => type.id)).toEqual(["review", "build"]);
			expect(prompt.routes).toBeUndefined();
			return '{"typeIds":["review"]}';
		}
		expect(prompt.routes).toEqual([
			{ id: AB, title: B, type: "审批", prompt: "刚完成时给审批人简报" },
		]);
		return '{"messages":[{"edgeId":"edge-a-b","text":"可以审批"}]}';
	});
	const wake = mock((_recipientId: string, _locale: string) => {});
	await expect(runWorkflowDispatchOnce({ model, wake })).resolves.toBe(true);
	expect(model.mock.calls.map(([request]) => request.stage)).toEqual(["types", "messages"]);
	expect(wake.mock.calls).toEqual([[B, "zh-CN"]]);
	expect(check("reply")).toMatchObject({
		status: "sent",
		sent: 1,
		actorId: ACTOR,
		input: "",
		output: "",
	});
	const [row] = mailbox(B);
	expect(row).toMatchObject({
		sourceNarratorId: A,
		sourceToolCallId: null,
		sourceAttempt: null,
		state: "queued",
		text: "可以审批",
		createdBy: null,
	});
	expect(isWorkflowMailboxRow(row)).toBe(true);
	expect(mailbox(C)).toEqual([]);
	expect((await inbox.listPendingAgentMessages(B)).messages[0]).toMatchObject({
		id: row.id,
		preview: "",
		sender: null,
	});
	expect(await inbox.resolveInboxExecutionBinding(row)).toBeNull();
	expect(() => inbox.inboxDelivery(row)).toThrow("没有 Send 工具执行回执");
	expect(db.select().from(narratorToolCalls).all()).toEqual([]);
});

test("无出边、无授权目标、无匹配类型不会生成消息", async () => {
	assistant(A, "no-route");
	record(A, "no-route");
	const model = mock<WorkflowDecisionModel>(async () => '{"typeIds":[]}');
	await runWorkflowDispatchOnce({ model, wake: noWake });
	expect(check("no-route")?.status).toBe("skipped");
	expect(model).not.toHaveBeenCalled();
	addType("review", "审批");
	addEdge(AB, A, B, "需要审批时通知", "review");
	db.update(narrators).set({ ownerUserId: OTHER }).where(eq(narrators.id, B)).run();
	assistant(A, "no-acl");
	record(A, "no-acl");
	await runWorkflowDispatchOnce({ model, wake: noWake });
	expect(model).not.toHaveBeenCalled();
	db.update(narrators).set({ ownerUserId: ACTOR }).where(eq(narrators.id, B)).run();
	assistant(A, "no-type");
	record(A, "no-type");
	await runWorkflowDispatchOnce({ model, wake: noWake });
	expect(model.mock.calls.map(([request]) => request.stage)).toEqual(["types"]);
	expect(check("no-type")?.status).toBe("skipped");
	expect(mailbox(B)).toEqual([]);
});

for (const modelOutput of [
	'```json\n{"messages":[]}\n```',
	'{"messages":[{"edgeId":"edge-a-b","text":"允许"},{"edgeId":"edge-a-c","text":"未授权"}]}',
	'{"messages":[{"edgeId":"edge-a-b","text":"重复一"},{"edgeId":"edge-a-b","text":"重复二"}]}',
	'{"messages":[{"edgeId":"edge-a-b","text":" "}]}',
	'{"messages":[],"tool":"Bash"}',
]) {
	test(`拒绝非法模型 JSON：${modelOutput.slice(0, 40)}`, async () => {
		addEdge(AB, A, B, "完成则转发");
		assistant(A, "bad-shape");
		record(A, "bad-shape");
		await runWorkflowDispatchOnce({ model: async () => modelOutput, wake: noWake });
		expect(check("bad-shape")).toMatchObject({
			status: "failed",
			error: "invalid_model_output",
			sent: 0,
		});
		expect(deliveries("bad-shape")).toEqual([]);
		expect(mailbox(B)).toEqual([]);
	});
}

test("辅助模型超时不投递，即使适配器随后返回有效选择", async () => {
	addEdge(AB, A, B, "完成则转发");
	assistant(A, "timeout");
	record(A, "timeout");
	const response = Promise.withResolvers<string>();
	await runWorkflowDispatchOnce({ model: () => response.promise, timeoutMs: 10, wake: noWake });
	response.resolve('{"messages":[{"edgeId":"edge-a-b","text":"不能送达"}]}');
	expect(check("timeout")).toMatchObject({ status: "failed", error: "model_timeout" });
	expect(mailbox(B)).toEqual([]);
});

for (const change of ["revision", "actor", "disconnect"] as const) {
	test(`辅助模型运行中变更 ${change}，入队事务撤销旧选择`, async () => {
		addEdge(AB, A, B, "完成则转发");
		assistant(A, "raced");
		record(A, "raced");
		await runWorkflowDispatchOnce({
			model: async (request) => {
				if (change === "revision")
					db.update(workflowEdges).set({ revision: 2 }).where(eq(workflowEdges.id, AB)).run();
				else if (change === "actor")
					db.update(narrators).set({ ownerUserId: OTHER }).where(eq(narrators.id, A)).run();
				else db.delete(workflowEdges).where(eq(workflowEdges.id, AB)).run();
				return modelFor(AB)(request);
			},
			wake: noWake,
		});
		expect(check("raced")).toMatchObject({ status: "skipped", error: "route_revoked" });
		expect(deliveries("raced")[0]?.state).toBe("cancelled");
		expect(mailbox(B)).toEqual([]);
	});
}

test("空闲收件通过安全唤醒使用目标主体，忙时只排队；物化为非人类宿主消息", async () => {
	db.update(narrators)
		.set({ ownerUserId: OTHER, visibility: "public", writeAudience: "public" })
		.where(eq(narrators.id, B))
		.run();
	addEdge(AB, A, B, "完成则转发");
	assistant(A, "queued");
	record(A, "queued");
	await runWorkflowDispatchOnce({ model: modelFor(AB), wake: noWake });
	const busy = tryClaimExecution(B, "run");
	if (!busy) throw new Error("测试缺少忙碌目标拥有者");
	try {
		expect(await inbox.wakeInboxIfEligible(B, "zh-CN")).toBe(false);
		expect(mailbox(B)[0]?.state).toBe("queued");
	} finally {
		busy.release();
	}
	const idle = Promise.resolve({
		started: true,
		output: "",
		finalText: "",
		hasError: false,
		interrupted: false,
		timedOut: false,
	});
	const start = spyOn(runService, "startNarratorRun").mockImplementation(async () => ({
		started: true,
		terminal: idle,
		completion: idle,
	}));
	try {
		expect(await inbox.wakeInboxIfEligible(B, "zh-CN")).toBe(true);
		expect(start.mock.calls[0]?.[0]).toMatchObject({
			narratorId: B,
			inboxWake: true,
			principal: OTHER,
			text: "",
		});
	} finally {
		start.mockRestore();
	}
	const part = await takeDelivery(B, "onNextTurn");
	if (!part?.messageId) throw new Error("未生成宿主消息");
	expect(part).toMatchObject({ mailboxOrigin: "workflow" });
	expect(part.text).toContain("转达工作结论");
	const row = db
		.select()
		.from(narratorMessages)
		.where(eq(narratorMessages.id, part.messageId))
		.get();
	expect(row).toMatchObject({ narratorId: B, role: "sys", createdBy: null, origin: "system" });
	const blocks = readTestMessageContent(sqlite, part.messageId);
	expect(blocks).toEqual([
		{
			type: "system_injection",
			source: "workflow_message",
			modelText: expect.stringContaining("转达工作结论"),
			body: {
				kind: "messages",
				items: [{ fromId: A, fromTitle: A, fromMessageId: "queued", text: "转达工作结论" }],
			},
		},
	]);
	expect(mailbox(B)[0]?.state).toBe("materialized");
	expect(deliveries("queued")[0]).toMatchObject({
		state: "delivered",
		recipientMessageId: part.messageId,
	});
});

test("归档后尚未进入历史的收件被取消，直接从收件箱跳过", async () => {
	addEdge(AB, A, B, "完成则转发");
	assistant(A, "will-archive");
	record(A, "will-archive");
	await runWorkflowDispatchOnce({ model: modelFor(AB), wake: noWake });
	const address = mailbox(B)[0]?.recipientMessageId;
	db.update(workflowMembers)
		.set({ state: "archived" })
		.where(eq(workflowMembers.narratorId, B))
		.run();
	expect(await takeDelivery(B)).toBeUndefined();
	expect(mailbox(B)[0]).toMatchObject({ state: "cancelled", text: "", claimToken: null });
	expect(deliveries("will-archive")[0]?.state).toBe("cancelled");
	expect(
		db
			.select()
			.from(narratorMessages)
			.where(eq(narratorMessages.id, address ?? "missing"))
			.get(),
	).toBeUndefined();
});

test("重启只恢复真实待办，助手 ID 和方向组合不重送", async () => {
	addEdge(AB, A, B, "完成则转发");
	assistant(A, "restore");
	record(A, "restore");
	record(A, "restore");
	record(A, "not-a-real-assistant-id");
	db.update(workflowChecks)
		.set({ status: "running" })
		.where(eq(workflowChecks.id, "restore"))
		.run();
	db.insert(workflowDeliveries)
		.values({
			checkId: "restore",
			edgeId: AB,
			edgeRevision: 1,
			recipientId: B,
			chainId: "restore",
			text: "已保存决策",
		})
		.run();
	const model = mock<WorkflowDecisionModel>(modelFor(AB));
	await runWorkflowDispatchOnce({ model, wake: noWake });
	expect(model).not.toHaveBeenCalled();
	expect(mailbox(B)).toHaveLength(1);
	const startWakes: string[] = [];
	await wakeQueuedWorkflowRecipientsOnStartup(new AbortController().signal, async (id) => {
		startWakes.push(id);
	});
	expect(startWakes).toEqual([B]);
	expect(await runWorkflowDispatchOnce({ model, wake: noWake })).toBe(false);
	expect(await takeDelivery(B)).toBeDefined();
	await wakeQueuedWorkflowRecipientsOnStartup(new AbortController().signal, async (id) => {
		startWakes.push(id);
	});
	expect(startWakes).toEqual([B]);
	expect(
		db
			.select()
			.from(workflowChecks)
			.all()
			.map((row) => row.id),
	).toEqual(["restore"]);
});

test("同一链允许双向一次，不走回已访问的方向，并在最大跳数截断", async () => {
	addEdge(AB, A, B, "提交审批");
	addEdge(BA, B, A, "回复审批结果");
	assistant(A, "first");
	record(A, "first");
	await runWorkflowDispatchOnce({ model: modelFor(AB), wake: noWake });
	const first = await takeDelivery(B);
	if (!first) throw new Error("没有收到工作流消息");
	assistant(B, "second");
	record(B, "second", [first]);
	await runWorkflowDispatchOnce({ model: modelFor(BA), wake: noWake });
	const second = await takeDelivery(A);
	if (!second) throw new Error("没有收到反向工作流消息");
	assistant(A, "third");
	record(A, "third", [second]);
	const repeatedDirection = mock<WorkflowDecisionModel>(modelFor(AB));
	await runWorkflowDispatchOnce({ model: repeatedDirection, wake: noWake });
	expect(repeatedDirection).not.toHaveBeenCalled();
	expect(check("third")).toMatchObject({
		status: "skipped",
		chainJson: { id: "first", edgeIds: [AB, BA] },
	});
	expect(mailbox(B)).toHaveLength(1);
	// 近上限链的最后一条真实入箱记录。
	const prefix = Array.from(
		{ length: WORKFLOW_LIMITS.hops - 1 },
		(_, index) => `previous-${index}`,
	);
	db.update(workflowChecks)
		.set({ chainJson: { id: "first", edgeIds: prefix } })
		.where(eq(workflowChecks.id, "second"))
		.run();
	assistant(A, "limit");
	record(A, "limit", [second]);
	expect(check("limit")).toMatchObject({
		status: "skipped",
		error: "chain_limit",
		chainJson: { id: "first", edgeIds: [...prefix, BA] },
	});
});

test("显式丢弃仍排队的宿主消息不撤回任何工具任务回执", async () => {
	addEdge(AB, A, B, "工作流转发");
	assistant(A, "discard");
	record(A, "discard");
	await runWorkflowDispatchOnce({ model: modelFor(AB), wake: noWake });
	const [row] = mailbox(B);
	expect(await inbox.discardPendingAgentMessage(B, row.id, "测试丢弃")).toBe(true);
	expect(deliveries("discard")[0]?.state).toBe("cancelled");
	expect(mailbox(B)[0]?.state).toBe("cancelled");
});

test("轮次契约排除工具中间步骤、推理空回复、异常和停止；输入不回顾历史", () => {
	const result = {
		finalText: "有效完成",
		hasError: false,
		shouldUpdateTitle: false,
		completedNaturally: true,
	};
	expect(isNaturallyCompletedWorkflowPass(result)).toBe(true);
	for (const flags of [
		{ completedNaturally: false, completedAssistantTurn: true },
		{ reasoningOnlyIdle: true },
		{ interrupted: true },
		{ aborted: true },
		{ hasError: true },
		{ contextLengthExceeded: true },
		{ finalText: "   " },
	])
		expect(isNaturallyCompletedWorkflowPass({ ...result, ...flags })).toBe(false);
	const make = (id: string, role: string, contentJson: unknown = []) => ({
		id,
		narratorId: A,
		role,
		contentText: id,
		contentJson,
	});
	const block = [{ type: "system_injection", source: "workflow_message" }];
	expect(
		workflowTurnHistoryInputs(
			A,
			[
				make("旧用户输入不外送", "user"),
				make("旧助手回复", "assistant"),
				make("自动消息", "sys", block),
				make("本轮输入", "user"),
				make("未提供给模型的消息", "sys", block),
				make("系统上下文", "sys"),
			],
			["自动消息"],
		),
	).toEqual([
		{ messageId: "自动消息", text: "自动消息", mailboxOrigin: "workflow" },
		{ messageId: "本轮输入", text: "本轮输入" },
	]);
});

test("续跑前与正常结束只匹配各自的宿主事件，续跑等待到消息入队", async () => {
	setRule(AB, B, "beforeContinuation");
	setRule(AC, C, "sessionEnded");
	assistant(A, "progress");
	const turn = {
		narratorId: A,
		actorId: ACTOR,
		assistantId: "progress",
		locale: "zh-CN",
		input: [],
		output: "已完成编译",
	};
	const finishContinuation = sendBeforeWorkflowContinuation(turn, new AbortController().signal);
	const model = async (request: Parameters<WorkflowDecisionModel>[0]) => {
		const payload = JSON.parse(request.prompt);
		const edgeId = payload.event === "beforeContinuation" ? AB : AC;
		expect(payload.routes.map((route: { id: string }) => route.id)).toEqual([edgeId]);
		return JSON.stringify({ messages: [{ edgeId, text: "已完成编译" }] });
	};
	await runWorkflowDispatchOnce({ model, wake: noWake });
	await finishContinuation;
	expect(mailbox(B)).toHaveLength(1);
	expect(mailbox(C)).toHaveLength(0);
	recordCompletedWorkflowTurn({ ...turn, kind: "sessionEnded" });
	await runWorkflowDispatchOnce({ model, wake: noWake });
	expect(mailbox(C)).toHaveLength(1);
});

test("无新输入的自然回复仍评估自定义条件，不触发旧规则", async () => {
	addEdge(AB, A, B, "旧规则");
	addEdge(AC, A, C, "");
	db.update(workflowEdges)
		.set({
			rule: { condition: { kind: "custom", text: "测试结束时" }, content: { kind: "conclusion" } },
		})
		.where(eq(workflowEdges.id, AC))
		.run();
	assistant(A, "continued-reply");
	recordCompletedWorkflowTurn({
		narratorId: A,
		actorId: ACTOR,
		assistantId: "continued-reply",
		locale: "zh-CN",
		input: [],
		output: "测试通过",
		hasFreshInput: false,
	});
	await runWorkflowDispatchOnce({ model: modelFor(AC), wake: noWake });
	expect(mailbox(B)).toHaveLength(0);
	expect(mailbox(C)).toHaveLength(1);
});

test("用户要求只接受有真实作者的请求，Git 成功回执无需伪造助手消息且幂等", async () => {
	setRule(AB, B, "userRequested");
	setRule(AC, C, "gitPushed", "mergeRequest");
	assistant(A, "reply");
	const fake = mock<WorkflowDecisionModel>(modelFor(AB));
	record(A, "reply", [{ text: "用户要求发送给 B" }]);
	await runWorkflowDispatchOnce({ model: fake, wake: noWake });
	expect(fake).not.toHaveBeenCalled();
	db.insert(narratorMessages)
		.values({
			id: "request",
			narratorId: A,
			role: "user",
			origin: "user",
			createdBy: ACTOR,
			contentText: "把结论发给 B",
			contentJson: [{ type: "text", text: "把结论发给 B" }],
			createdAt: NOW,
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: "request-ref", narratorId: A, messageId: "request", seq: ++seq })
		.run();
	assistant(A, "requested");
	record(A, "requested", [{ text: "把结论发给 B", messageId: "request" }]);
	await runWorkflowDispatchOnce({
		model: async (request) => {
			expect(JSON.parse(request.prompt).humanInput).toBe("把结论发给 B");
			return modelFor(AB)(request);
		},
		wake: noWake,
	});
	expect(mailbox(B)).toHaveLength(1);
	db.update(workflowMembers)
		.set({ path: process.cwd() })
		.where(eq(workflowMembers.narratorId, A))
		.run();
	const push = {
		kind: "gitPushed",
		receiptId: "git-receipt",
		checkoutPath: process.cwd(),
		narratorId: A,
		actorId: ACTOR,
		locale: "zh-CN",
		input: [],
		output: "feat → feat",
	} as const;
	recordWorkflowGitPush({ ...push, checkoutPath: `${push.checkoutPath}/other` });
	await expect(runWorkflowDispatchOnce({ model: fake, wake: noWake })).resolves.toBe(false);
	recordWorkflowGitPush(push);
	recordWorkflowGitPush(push);
	await runWorkflowDispatchOnce({ model: modelFor(AC), wake: noWake });
	expect(check(`gitPushed:${A}:${push.receiptId}`)?.sourceMessageId).toBeNull();
	expect(mailbox(C)).toHaveLength(1);
	await expect(takeDelivery(C)).resolves.toBeDefined();
});
