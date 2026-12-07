import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { narrators, users, workflowMembers } from "../db/schema";
import { generateId } from "../lib/id";
import { safeSpawn } from "../lib/spawn";
import { transitionNarratorArchiveGroup } from "./narrator-archive";
import { listCommunicationTargets } from "./narrator-communication/reader";
import { communicationReachableTx } from "./narrator-communication/store";
import { narratorService } from "./narrator-service";
import {
	inspectWorkflowDirectory,
	readWorkflowRepository,
	validateWorkflowGitUrl,
} from "./workflow-git";
import { mutateWorkflowGraph, readWorkflowGraph, readWorkflowNavigation } from "./workflow-graph";
import {
	addWorkflowWorktree,
	changeWorkflowWorktree,
	createWorkflow,
	refreshWorkflow,
} from "./workflow-service";

const signal = () => AbortSignal.timeout(20_000);
const workspaceDir = join(process.cwd(), ".narrafork");
let parent: string;
let repoPath: string;
let actor: { userId: string; isAdmin: boolean };

async function git(cwd: string, ...args: string[]) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, ...args],
		timeout: 5000,
		maxOutputBytes: 8192,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

beforeEach(async () => {
	await mkdir(workspaceDir, { recursive: true });
	parent = await realpath(await mkdtemp(join(workspaceDir, "test-workflow-")));
	repoPath = join(parent, "project");
	await mkdir(repoPath);
	await git(repoPath, "init", "-q", "-b", "main");
	await git(
		repoPath,
		"-c",
		"user.email=test@example.invalid",
		"-c",
		"user.name=Test",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"initial",
	);
	actor = { userId: generateId(), isAdmin: false };
	db.insert(users)
		.values({
			id: actor.userId,
			username: actor.userId,
			passwordHash: "unused",
			role: "user",
			createdAt: new Date().toISOString(),
		})
		.run();
});

afterEach(async () => {
	if (parent) await rm(parent, { recursive: true, force: true });
});

describe("工作流 Git 生命周期", () => {
	test("目录规则只接受空目录配地址或现有 Git 根", async () => {
		const empty = join(parent, "empty");
		const nested = join(repoPath, "nested");
		const nonGit = join(parent, "non-git");
		for (const name of [empty, nested, nonGit]) await mkdir(name);
		for (const name of [nested, nonGit]) await writeFile(join(name, ".hidden"), "data");
		expect((await inspectWorkflowDirectory(empty, signal())).state).toBe("empty");
		expect((await inspectWorkflowDirectory(repoPath, signal())).state).toBe("repository");
		expect((await inspectWorkflowDirectory(nested, signal())).state).toBe("not_repository");
		expect((await inspectWorkflowDirectory(nonGit, signal())).state).toBe("not_repository");
		await expect(
			createWorkflow({ cwd: empty, requestId: generateId() }, actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_REPOSITORY_REQUIRED" });
		await expect(
			createWorkflow(
				{ cwd: repoPath, gitUrl: "https://example.invalid/x.git", requestId: generateId() },
				actor,
				signal(),
			),
		).rejects.toMatchObject({ code: "WORKFLOW_CLONE_REQUIRES_EMPTY" });
		await expect(
			createWorkflow(
				{ cwd: repoPath, deviceId: "remote", requestId: generateId() },
				actor,
				signal(),
			),
		).rejects.toMatchObject({ code: "WORKFLOW_UNSUPPORTED" });
		for (const url of [
			"ext::program",
			"file:///secret",
			"https://user:secret@example.invalid/x.git",
			"http://example.invalid/x.git",
		]) {
			expect(() => validateWorkflowGitUrl(url)).toThrow();
		}
		expect(validateWorkflowGitUrl("git@example.invalid:team/project.git")).toBe(
			"git@example.invalid:team/project.git",
		);
	}, 25_000);

	test("克隆失败且目录仍为空时，不发布会话并允许用新请求重试", async () => {
		const empty = join(parent, "clone");
		await mkdir(empty);
		using blocker = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response(null, { status: 503 }),
		});
		const input = {
			cwd: empty,
			gitUrl: `https://127.0.0.1:${blocker.port}/repo.git`,
			requestId: generateId(),
		};
		await expect(createWorkflow(input, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_GIT_FAILED",
		});
		expect(await readdir(empty)).toEqual([]);
		await expect(createWorkflow(input, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_REQUEST_FAILED",
		});
		await expect(
			createWorkflow({ ...input, requestId: generateId() }, actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_GIT_FAILED" });
	}, 25_000);

	test("发现既有工作树，分支名与目录名独立，刷新不重复创建", async () => {
		const directory = join(repoPath, ".worktree");
		await mkdir(directory);
		await mkdir(join(directory, "not-git"));
		const original = join(directory, "opaque-name");
		await git(repoPath, "worktree", "add", "-b", "feature/existing", original);
		const rootInput = { cwd: repoPath, title: "工作流", requestId: generateId() };
		const root = await createWorkflow(rootInput, actor, signal());
		expect(await createWorkflow(rootInput, actor, signal())).toEqual(root);
		const graph = await refreshWorkflow(root.id, actor, signal(), true);
		const child = graph.nodes.find((node) => node.role === "worktree");
		if (!child) throw new Error("Missing discovered workflow child");
		expect(child.title).toBe("feature/existing");
		expect(readWorkflowNavigation([root.id], actor)[0]?.children).toEqual([
			{ id: child.id, title: "feature/existing", status: "idle" },
		]);
		expect((await refreshWorkflow(root.id, actor, signal(), true)).nodes).toEqual(graph.nodes);
		const moved = join(directory, "moved");
		await git(repoPath, "worktree", "move", original, moved);
		const refreshed = await refreshWorkflow(root.id, actor, signal(), true);
		expect(refreshed.nodes.find((node) => node.id === child.id)).toEqual(child);
		const row = db
			.select({ cwd: narrators.cwd, revision: narrators.workspaceRevision })
			.from(narrators)
			.where(eq(narrators.id, child.id))
			.get();
		expect(row).toEqual({ cwd: await realpath(moved), revision: 1 });
	}, 25_000);

	test("建支、禁止独立删除、允许仓库上层目录有会话时归档，脏目录拒删并保留分支", async () => {
		const now = new Date().toISOString();
		db.insert(narrators)
			.values({
				id: generateId(),
				cwd: parent,
				ownerUserId: actor.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const existing = { branch: "main", requestId: generateId() };
		await expect(addWorkflowWorktree(root.id, existing, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_WORKTREE_EXISTS",
		});
		await expect(addWorkflowWorktree(root.id, existing, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_REQUEST_FAILED",
		});
		const input = { branch: "feature/child", requestId: generateId() };
		const graph = await addWorkflowWorktree(root.id, input, actor, signal());
		const child = graph.nodes.find((node) => node.role === "worktree");
		if (!child) throw new Error("Missing workflow child");
		expect(child.title).toBe(input.branch);
		expect((await addWorkflowWorktree(root.id, input, actor, signal())).nodes).toEqual(graph.nodes);
		await expect(narratorService.remove(child.id)).rejects.toMatchObject({
			code: "WORKFLOW_MANAGED",
		});
		await expect(transitionNarratorArchiveGroup(actor, child.id, "archived")).rejects.toMatchObject(
			{ code: "WORKFLOW_MANAGED" },
		);
		await expect(
			changeWorkflowWorktree(root.id, child.id, "remove", generateId(), actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_MEMBER_INACTIVE" });
		const archiveRequest = generateId();
		const archived = await changeWorkflowWorktree(
			root.id,
			child.id,
			"archive",
			archiveRequest,
			actor,
			signal(),
		);
		expect(archived.nodes.map((node) => node.id)).toEqual([root.id]);
		expect(archived.archived.map((node) => node.id)).toEqual([child.id]);
		expect(
			(await changeWorkflowWorktree(root.id, child.id, "archive", archiveRequest, actor, signal()))
				.archived,
		).toEqual(archived.archived);
		const path = db
			.select({ path: workflowMembers.path })
			.from(workflowMembers)
			.where(eq(workflowMembers.narratorId, child.id))
			.get()?.path;
		expect(path && basename(path)).toBe(child.id);
		if (!path) throw new Error("Missing archived path");
		const untracked = join(path, "unsaved");
		await writeFile(untracked, "unsaved");
		await expect(
			changeWorkflowWorktree(root.id, child.id, "remove", generateId(), actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_WORKTREE_DIRTY" });
		expect(readWorkflowGraph(root.id, actor).archived).toHaveLength(1);
		await rm(untracked);
		const deleteRequest = generateId();
		await changeWorkflowWorktree(root.id, child.id, "remove", deleteRequest, actor, signal());
		await changeWorkflowWorktree(root.id, child.id, "remove", deleteRequest, actor, signal());
		expect(await git(repoPath, "branch", "--list", input.branch)).toContain(input.branch);
		expect(
			db.select({ id: narrators.id }).from(narrators).where(eq(narrators.id, child.id)).get(),
		).toBeUndefined();
	}, 45_000);

	test("其他会话使用工作树内的目录时拒绝归档且不移动工作树", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const graph = await addWorkflowWorktree(
			root.id,
			{ branch: "feature/occupied", requestId: generateId() },
			actor,
			signal(),
		);
		const child = graph.nodes.find((node) => node.role === "worktree");
		if (!child) throw new Error("工作流未创建子工作树");
		const checkout = db
			.select({ path: workflowMembers.path })
			.from(workflowMembers)
			.where(eq(workflowMembers.narratorId, child.id))
			.get();
		if (!checkout) throw new Error("缺少工作树目录");
		const cwd = join(checkout.path, "occupied");
		await mkdir(cwd);
		const other = await narratorService.create({ cwd, ownerUserId: actor.userId });
		await expect(
			changeWorkflowWorktree(root.id, child.id, "archive", generateId(), actor, signal()),
		).rejects.toMatchObject({
			code: "RESOURCE_PROTECTED",
			inspection: { claims: [{ kind: "narrator", id: other.id }] },
		});
		expect(await readdir(checkout.path)).toContain("occupied");
		expect(readWorkflowGraph(root.id, actor).nodes.map((node) => node.id)).toContain(child.id);
	}, 25_000);

	test("连线对精确发送和按名选人都是单向且非传递", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		await addWorkflowWorktree(
			root.id,
			{ branch: "first", requestId: generateId() },
			actor,
			signal(),
		);
		let graph = await addWorkflowWorktree(
			root.id,
			{ branch: "second", requestId: generateId() },
			actor,
			signal(),
		);
		const [first, second] = graph.nodes
			.filter((node) => node.role === "worktree")
			.map((node) => node.id);
		graph = mutateWorkflowGraph(root.id, actor, { kind: "addType", name: "业务" });
		const type = graph.types[0];
		graph = mutateWorkflowGraph(root.id, actor, {
			kind: "edges",
			expectedRevision: graph.revision,
			firstId: root.id,
			secondId: first,
			directions: [{ fromId: root.id, toId: first, prompt: "有需求就派单", typeId: type.id }],
		});
		graph = mutateWorkflowGraph(root.id, actor, {
			kind: "edges",
			expectedRevision: graph.revision,
			firstId: first,
			secondId: second,
			directions: [{ fromId: first, toId: second, prompt: "处理后通知", typeId: null }],
		});
		expect(communicationReachableTx(db, root.id, first)).toBe(true);
		expect(communicationReachableTx(db, first, root.id)).toBe(false);
		expect(communicationReachableTx(db, root.id, second)).toBe(false);
		expect((await listCommunicationTargets(root.id)).map((target) => target.id)).toEqual([first]);
		mutateWorkflowGraph(root.id, actor, {
			kind: "edges",
			expectedRevision: graph.revision,
			firstId: root.id,
			secondId: first,
			directions: [],
		});
		expect(communicationReachableTx(db, root.id, first)).toBe(false);
		expect(await listCommunicationTargets(root.id)).toEqual([]);
		expect(await readWorkflowRepository(repoPath, signal())).not.toBeNull();
	}, 45_000);
});
