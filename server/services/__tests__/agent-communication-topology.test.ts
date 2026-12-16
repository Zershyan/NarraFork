import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { cleanDb } from "../../../tests/setup";
import { db, sqlite } from "../../db";
import {
	narratorBufferedMessages,
	narratorCommunicationNodes,
	narratorCommunicationPeers,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
	workflowEdges,
	workflowMembers,
	workflows,
} from "../../db/schema";
import { sendTool } from "../../lib/agent/tools/send";
import type { ToolContext } from "../../lib/agent/types";
import { executionPrincipalOf } from "../../lib/runtime-source";
import { delegationRegistration } from "../../lib/validators/runtime-registration";
import {
	resolveCommunicationSendTargets,
	resolveSubagentTargets,
	sendSubagentMessageDetailed,
} from "../agent-communication";
import { createAgentMessageDelivery } from "../agent-message-delivery";
import * as inbox from "../agent-runtime/inbox";
import * as communication from "../narrator-communication";
import { authorizeAgentControl } from "../narrator-control";
import { registerTaskAlias, resolveTaskAlias, unregisterTaskAlias } from "../subagent-alias";
import { captureWorkerRejectionThrower } from "./narrator-worker-fixture";

async function expectRejected(work: PromiseLike<unknown>, message?: string) {
	const thrower = await captureWorkerRejectionThrower(work);
	if (message) expect(thrower).toThrow(message);
	else expect(thrower).toThrow();
}

const time = "2026-09-09T00:00:00.000Z";
const parents: Record<string, string | null> = {
	root: null,
	"branch-a": "root",
	"grandchild-a": "branch-a",
	"branch-b": "root",
	"grandchild-b": "branch-b",
	peer: null,
	"peer-child": "peer",
	independent: null,
};
let serial = 0;
const wake = spyOn(inbox, "wakeInboxIfEligible").mockResolvedValue(false);
beforeEach(() => {
	wake.mockClear();
	cleanDb(sqlite);
	for (const id of ["sender-user", "recipient-user"])
		db.insert(users)
			.values({ id, username: id, passwordHash: "test", role: "user", createdAt: time })
			.run();
	for (const [id, parent] of Object.entries(parents)) {
		db.insert(narrators)
			.values({
				id,
				title: id,
				type: parent ? "subagent" : "primary",
				variant: parent ? "subagent:general" : "primary",
				parentNarratorId: parent,
				policySourceNarratorId: parent,
				runtimeRegistrationJson: parent ? delegationRegistration(parent, "general") : null,
				aclRootNarratorId: parent ? (id.startsWith("peer") ? "peer" : "root") : null,
				ownerUserId: id.startsWith("peer") ? "recipient-user" : "sender-user",
				visibility: "public",
				writeAudience: "public",
				status: "working",
				createdAt: time,
				updatedAt: time,
			})
			.run();
		db.insert(narratorCommunicationNodes)
			.values({
				narratorId: id,
				parentNarratorId: parent,
				originalParentNarratorId: parent,
				version: 1,
			})
			.run();
	}
	db.insert(narratorCommunicationPeers)
		.values({
			id: "root-peer-connection",
			endpointLo: "peer",
			endpointHi: "root",
			createdBy: "sender-user",
			source: "manual",
			createdAt: time,
		})
		.run();
});
afterAll(() => wake.mockRestore());

function request(callerNarratorId: string, ids: string[]) {
	const id = `topology-tool-${++serial}`;
	db.insert(narratorMessages)
		.values({
			id,
			narratorId: callerNarratorId,
			role: "assistant",
			contentJson: [],
			createdAt: time,
		})
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: `${id}-call`,
			narratorId: callerNarratorId,
			messageId: id,
			toolUseId: id,
			toolName: "Send",
			executionAttempt: 1,
			executionIdentityVersion: 1,
			status: "running",
			createdAt: time,
		})
		.run();
	return {
		callerNarratorId,
		ids,
		toolUseId: id,
		toolCallBinding: { toolCallId: `${id}-call`, attempt: 1 },
		message: "Relevant finding",
		locale: "en",
		signal: new AbortController().signal,
		// Untrusted authorship must not replace the source or recipient principal.
		userId: "recipient-user",
	};
}
function queued() {
	return db.select().from(narratorBufferedMessages).all();
}

function connectWorkflowPeer() {
	db.insert(workflows)
		.values({ rootId: "root", repositoryKey: "workflow", repositoryPath: process.cwd() })
		.run();
	db.insert(workflowMembers)
		.values(["root", "peer"].map((id) => ({ rootId: "root", narratorId: id, path: id })))
		.run();
	db.insert(workflowEdges)
		.values({ id: "forward", rootId: "root", fromId: "root", toId: "peer", prompt: "转交结论" })
		.run();
}

test("工作流连线和已有 peer 都不能用于普通直发，混合目标在首条入队前拒绝", async () => {
	connectWorkflowPeer();
	expect(communication.communicationReachableTx(db, "root", "peer")).toBe(true);
	const display = (await communication.listCommunicationTargets("root")).map(({ id }) => id);
	expect(display).not.toContain("peer");
	expect(display).toContain("branch-a");
	await expectRejected(
		resolveCommunicationSendTargets({ callerNarratorId: "root", id: "peer" }),
		"No direct message sent",
	);
	const onDeliveryResolved = spyOn({ capture: () => undefined }, "capture");
	await expectRejected(
		sendSubagentMessageDetailed({ ...request("root", ["branch-a", "peer"]), onDeliveryResolved }),
		"No direct message sent",
	);
	expect(queued()).toEqual([]);
	expect(onDeliveryResolved).not.toHaveBeenCalled();
	expect(wake).not.toHaveBeenCalled();
	const direct = await sendSubagentMessageDetailed(request("root", ["branch-a"]));
	expect(direct.targets[0]?.status).toBe("queued");
});

test("按名拒绝工作流普通消息，不能静默改投同名的工作流外会话", async () => {
	connectWorkflowPeer();
	db.update(narrators).set({ title: "验收" }).where(eq(narrators.id, "peer")).run();
	const input = request("root", []);
	const result = await sendTool.execute({ name: "验收", message: input.message }, {
		narratorId: "root",
		currentToolUseId: input.toolUseId,
		toolCallBinding: input.toolCallBinding,
		signal: input.signal,
		locale: "zh-CN",
	} as ToolContext);
	expect(result.isError).toBe(true);
	expect(result.output).toContain("未直发");
	expect(result.metadata).toBeUndefined();
	db.update(narrators).set({ title: "验收" }).where(eq(narrators.id, "branch-a")).run();
	await expectRejected(
		sendSubagentMessageDetailed({ ...request("root", []), name: "验收" }),
		"Ambiguous communication target",
	);
	expect(queued()).toEqual([]);
	expect(wake).not.toHaveBeenCalled();
});

test("预检后加入同一工作流，逐目标复核和收件箱写入均拒绝普通消息", async () => {
	const input = request("root", ["peer"]);
	const result = await sendSubagentMessageDetailed({
		...input,
		onTargetsResolved: connectWorkflowPeer,
	});
	expect(result.targets[0]).toMatchObject({
		status: "failed",
		error: expect.stringContaining("No direct message sent"),
	});
	const delivery = createAgentMessageDelivery(
		"peer",
		{ id: "root", label: "root", isParent: false },
		input.toolUseId,
		input.message,
		input.toolCallBinding,
	);
	await expect(
		inbox.enqueueInboxAgent(delivery, input.message, { channel: "team" }),
	).rejects.toMatchObject({
		code: "WORKFLOW_SYSTEM_DELIVERY_ONLY",
	});
	expect(queued()).toEqual([]);
	expect(wake).not.toHaveBeenCalled();
});

test("显式派单与回单仍按各自的连线方向鉴权", async () => {
	connectWorkflowPeer();
	db.update(narrators)
		.set({ handle: "Review", handleFold: "review" })
		.where(eq(narrators.id, "peer"))
		.run();
	const assigned = await sendSubagentMessageDetailed({
		...request("root", []),
		name: "@review",
		task: "核对结果",
	});
	const taskId = assigned.targets[0]?.taskId;
	if (!taskId) throw new Error("未生成任务 ID");
	const resolve = () => sendSubagentMessageDetailed({ ...request("peer", []), resolve: taskId });
	await expectRejected(resolve(), "unavailable or disconnected");
	db.insert(workflowEdges)
		.values({ id: "back", rootId: "root", fromId: "peer", toId: "root", prompt: "回报结论" })
		.run();
	const receipt = await resolve();
	const receiptMessageId = queued().find((row) => row.narratorId === "root")?.recipientMessageId;
	if (!receiptMessageId) throw new Error("入队的回单缺少收件消息 ID");
	expect(receipt.targets[0]).toMatchObject({ id: "root", taskId, receiptMessageId });
	expect((await resolve()).targets[0]?.receiptMessageId).toBe(receiptMessageId);
	expect(queued()).toHaveLength(2);
});

test("无权访问对端时不暴露工作流连接", async () => {
	connectWorkflowPeer();
	db.update(narrators)
		.set({ visibility: "private", writeAudience: "owner" })
		.where(eq(narrators.id, "peer"))
		.run();
	await expectRejected(
		sendSubagentMessageDetailed(request("root", ["peer"])),
		"Narrator not found",
	);
	expect(queued()).toEqual([]);
});

test("Send reaches all levels and branches while the generic team resolver stays unchanged", async () => {
	for (const [callerNarratorId, ids] of [
		["root", ["grandchild-a", "grandchild-b"]],
		["grandchild-a", ["root", "grandchild-b"]],
	] as const) {
		const targets = await resolveCommunicationSendTargets({ callerNarratorId, ids: [...ids] });
		expect(targets.map((target) => target.id)).toEqual([...ids]);
	}
	await expectRejected(
		resolveSubagentTargets({ callerNarratorId: "root", id: "grandchild-a" }),
		"subagent team",
	);
});

test("exact peers are not inherited by their descendants or other members of a group", async () => {
	expect(
		(await resolveCommunicationSendTargets({ callerNarratorId: "root", id: "peer" }))[0]?.id,
	).toBe("peer");
	for (const [source, target] of [
		["root", "peer-child"],
		["branch-a", "peer"],
		["peer", "branch-a"],
	])
		await expectRejected(resolveCommunicationSendTargets({ callerNarratorId: source, id: target }));
});

test("cross-level and peer deliveries have neutral provenance and retain recipient execution identity", async () => {
	const before = executionPrincipalOf(
		(await db.query.narrators.findFirst({ where: eq(narrators.id, "peer") })) ?? {},
	);
	const delivered = await sendSubagentMessageDetailed(
		request("root", ["grandchild-a", "peer", "branch-a"]),
	);
	expect(delivered.targets.map((target) => target.status)).toEqual(["queued", "queued", "queued"]);
	for (const row of queued()) {
		const metadata = JSON.parse(row.metadataJson ?? "{}");
		expect(metadata.delivery.sender.isParent).toBe(row.narratorId === "branch-a");
		expect(row.createdBy).toBe("sender-user");
		if (row.narratorId !== "branch-a") {
			expect(metadata.projection.prefix).toContain("Message from session");
			expect(metadata.projection.prefix).not.toContain("Message from the parent");
		}
	}
	const after = executionPrincipalOf(
		(await db.query.narrators.findFirst({ where: eq(narrators.id, "peer") })) ?? {},
	);
	expect(after).toEqual(before);
	expect(after).toEqual({ userId: "recipient-user" });
});

test("a split blocks manual parent/main without changing controller or generic visibility", async () => {
	db.update(narratorCommunicationNodes)
		.set({ parentNarratorId: null, version: 2 })
		.where(eq(narratorCommunicationNodes.narratorId, "branch-a"))
		.run();
	for (const id of ["parent", "main", "root"])
		await expectRejected(resolveCommunicationSendTargets({ callerNarratorId: "branch-a", id }));
	expect((await resolveSubagentTargets({ callerNarratorId: "root", id: "branch-a" }))[0]?.id).toBe(
		"branch-a",
	);
	expect(
		(
			await authorizeAgentControl({
				callerNarratorId: "root",
				targetNarratorId: "branch-a",
				action: "steer",
				userId: "sender-user",
			})
		).id,
	).toBe("branch-a");
});

test("communication reachability never grants interrupt, resume or model control", async () => {
	for (const target of ["grandchild-a", "peer"])
		for (const extra of [{ doInterrupt: true }, { resume: true }, { model: "parent" }])
			await expectRejected(
				sendSubagentMessageDetailed({ ...request("root", ["branch-a", target]), ...extra }),
				"not a direct child",
			);
	expect(queued()).toHaveLength(0);
});

test("ambiguous titles are rejected with full stable IDs instead of choosing the first", async () => {
	db.update(narrators)
		.set({ title: "Repeated title" })
		.where(eq(narrators.id, "grandchild-a"))
		.run();
	db.update(narrators)
		.set({ title: "Repeated title" })
		.where(eq(narrators.id, "grandchild-b"))
		.run();
	await expectRejected(
		resolveCommunicationSendTargets({ callerNarratorId: "root", name: "Repeated title" }),
		"Ambiguous communication target",
	);
	expect(
		(await resolveCommunicationSendTargets({ callerNarratorId: "root", id: "grandchild-b" }))[0]
			?.id,
	).toBe("grandchild-b");
});

function seedPastDisplayLimit() {
	const fillers = Array.from({ length: 205 }, (_, index) => ({
		id: `a-filler-${index}`,
		title: "Some other title",
		ownerUserId: "sender-user",
		status: "idle" as const,
		createdAt: time,
		updatedAt: time,
	}));
	db.insert(narrators).values(fillers).run();
	db.insert(narratorCommunicationNodes)
		.values(fillers.map(({ id }) => ({ narratorId: id, parentNarratorId: "root", version: 1 })))
		.run();
}

test.each([
	"title",
	"persisted nested alias",
] as const)("a bare handle and %s conflict before any delivery even beyond the prompt listing", async (match) => {
	seedPastDisplayLimit();
	const nested = "grandchild-a"; // Belongs to branch-a, not root's task alias registry.
	const named = "peer"; // Different execution user; exactly connected and publicly writable.
	db.update(narrators)
		.set(
			match === "title"
				? { title: "release", titleSlug: "release" }
				: { aliasSelector: "release", traits: ["subagent-alias:release"] },
		)
		.where(eq(narrators.id, nested))
		.run();
	expect(resolveTaskAlias("root", "release")).toBe("release");
	db.update(narrators)
		.set({ handle: "Release", handleFold: "release" })
		.where(eq(narrators.id, named))
		.run();
	db.update(narrators).set({ title: "@release" }).where(eq(narrators.id, "grandchild-b")).run();
	const display = await communication.listCommunicationTargets("root", { limit: 200 });
	expect(display).toHaveLength(200);
	expect(display.some(({ id }) => id === nested || id === named)).toBe(false);

	const state = () =>
		db
			.select({ id: narrators.id, inboxSequence: narrators.inboxSequence, model: narrators.model })
			.from(narrators)
			.where(inArray(narrators.id, [nested, named]))
			.orderBy(narrators.id)
			.all();
	const before = state();
	const onDeliveryResolved = spyOn({ capture: () => undefined }, "capture");
	await expectRejected(
		sendSubagentMessageDetailed({ ...request("root", []), name: "release", onDeliveryResolved }),
		"Ambiguous communication target",
	);
	expect(state()).toEqual(before);
	expect(queued()).toHaveLength(0);
	for (const id of [nested, named])
		expect(await inbox.listInboxRows(id, ["agent_message"])).toEqual([]);
	expect(onDeliveryResolved).not.toHaveBeenCalled();
	expect(wake).not.toHaveBeenCalled();

	const explicit = await sendSubagentMessageDetailed({ ...request("root", []), name: "@release" });
	expect(explicit.targets.map(({ id, status }) => [id, status])).toEqual([[named, "queued"]]);
	expect(queued().map(({ narratorId }) => narratorId)).toEqual([named]);
	const byId = await sendSubagentMessageDetailed(request("root", [nested]));
	expect(byId.targets.map(({ id, status }) => [id, status])).toEqual([[nested, "queued"]]);
	expect(
		queued()
			.map(({ narratorId }) => narratorId)
			.sort(),
	).toEqual([nested, named]);

	// A distinct active alias also conflicts with a bare handle. Without the
	// handle, active aliases still outrank other aliases or title-only matches.
	const active = "branch-a";
	expect(registerTaskAlias("root", active, "release").alias).toBe("release");
	try {
		const beforeActive = queued();
		const wakesBeforeActive = wake.mock.calls.length;
		await expectRejected(
			sendSubagentMessageDetailed({ ...request("root", []), name: "release" }),
			"Ambiguous communication target",
		);
		expect(queued()).toEqual(beforeActive);
		expect(wake).toHaveBeenCalledTimes(wakesBeforeActive);

		db.update(narrators)
			.set({ handle: null, handleFold: null })
			.where(eq(narrators.id, named))
			.run();
		const activeSend = await sendSubagentMessageDetailed({
			...request("root", []),
			name: "release",
		});
		expect(activeSend.targets.map(({ id, status }) => [id, status])).toEqual([[active, "queued"]]);
	} finally {
		unregisterTaskAlias("root", active);
	}
});

test("names match before the display limit and a current alias outranks title-only matches", async () => {
	seedPastDisplayLimit();
	db.update(narrators)
		.set({ title: "Previously shared", titleSlug: "shared" })
		.where(eq(narrators.id, "grandchild-a"))
		.run();
	db.update(narrators)
		.set({ traits: ["subagent-alias:shared"], aliasSelector: "shared" })
		.where(eq(narrators.id, "grandchild-b"))
		.run();
	const display = await communication.listCommunicationTargets("root", { limit: 200 });
	expect(display).toHaveLength(200);
	expect(display.some(({ id }) => id === "grandchild-b")).toBe(false);
	const resolve = async (name: string) =>
		(await resolveCommunicationSendTargets({ callerNarratorId: "root", name }))[0]?.id;
	expect(registerTaskAlias("root", "branch-a", "shared").alias).toBe("shared");
	try {
		expect(await resolve("shared")).toBe("branch-a");
	} finally {
		unregisterTaskAlias("root", "branch-a");
	}
	expect(await resolve("shared")).toBe("grandchild-b");
	expect(await resolve("Previously shared")).toBe("grandchild-a");

	// A handle and alias on one row are one recipient, not two matches. Its
	// persisted alias still outranks the other session's title-only match.
	db.update(narrators)
		.set({ handle: "Shared", handleFold: "shared" })
		.where(eq(narrators.id, "grandchild-b"))
		.run();
	const sameRecipient = await sendSubagentMessageDetailed({
		...request("root", []),
		name: "shared",
	});
	expect(sameRecipient.targets.map(({ id, status }) => [id, status])).toEqual([
		["grandchild-b", "queued"],
	]);
	expect(queued().map(({ narratorId }) => narratorId)).toEqual(["grandchild-b"]);

	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "grandchild-b")).run();
	expect(await resolve("shared")).toBe("grandchild-a");
});

test("disconnected archived IDs and historical parent names never gain Send authority", async () => {
	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "independent")).run();
	await expectRejected(sendSubagentMessageDetailed(request("root", ["branch-a", "independent"])));
	expect(queued()).toHaveLength(0);

	db.update(narrators).set({ status: "archived" }).where(eq(narrators.id, "root")).run();
	await expectRejected(
		resolveCommunicationSendTargets({ callerNarratorId: "branch-a", id: "main" }),
	);
	await expectRejected(resolveCommunicationSendTargets({ callerNarratorId: "root", name: "peer" }));
});

test("parent aliases name the original delegator, never a different run result recipient", async () => {
	db.update(narrators)
		.set({
			runtimeRegistrationJson: {
				version: 1,
				run: {
					logicalRunId: "rerouted-run",
					deliverTo: { narratorId: "peer", toolUseId: "result-tool" },
					principal: { userId: "sender-user" },
				},
			},
		})
		.where(eq(narrators.id, "branch-a"))
		.run();
	const targets = await resolveCommunicationSendTargets({
		callerNarratorId: "branch-a",
		ids: ["parent", "main"],
	});
	expect(targets.map((target) => target.id)).toEqual(["root"]);
});

test("an input user cannot lend the recipient's ACL to the source's persisted principal", async () => {
	db.update(narrators)
		.set({ visibility: "private", writeAudience: "owner" })
		.where(eq(narrators.id, "peer"))
		.run();
	await expectRejected(sendSubagentMessageDetailed(request("root", ["peer"])));
	expect(queued()).toHaveLength(0);
});

test("aliases and full IDs deduplicate and self-targets are rejected", async () => {
	db.update(narrators)
		.set({ traits: ["subagent-alias:unique-helper"] })
		.where(eq(narrators.id, "grandchild-a"))
		.run();
	const targets = await resolveCommunicationSendTargets({
		callerNarratorId: "root",
		ids: ["unique-helper", "grandchild-a", "grandchild-a"],
	});
	expect(targets.map((target) => target.id)).toEqual(["grandchild-a"]);
	await expectRejected(
		resolveCommunicationSendTargets({ callerNarratorId: "root", id: "root" }),
		"themselves",
	);
});
