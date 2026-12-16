import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	sameWorkflowPresetValue,
	WORKFLOW_LIMITS,
	type WorkflowBranchOptions,
	type WorkflowCreateInput,
	type WorkflowDutySettings,
	type WorkflowGlobalPresetUpdate,
	type WorkflowGraph,
	type WorkflowGraphMutation,
	type WorkflowNavigationMutation,
	type WorkflowNode,
	type WorkflowPreset,
	type WorkflowPresetInput,
	type WorkflowSummaryState,
	type WorkflowWorktreeInput,
	type WorkflowWorktreeTask,
	type WorkflowWorktreeTaskInput,
} from "@shared/workflow";
import puppeteer, { type Browser, type Page } from "puppeteer-core";

const longTitle =
	"Workflow root: an intentionally long title keeping marker and disclosure visible";
const root: WorkflowNode = {
	id: "root",
	title: longTitle,
	role: "root",
	model: "openai:root-model",
	status: "idle",
	branch: "main",
	x: 0,
	y: 0,
	available: true,
	canRename: false,
};
const emptyRoot: WorkflowNode = { ...root, id: "root-empty", title: "Workflow with no children" };
const child: WorkflowNode = {
	id: "child",
	title: "Worker session",
	role: "worktree",
	model: "openai:base-model",
	status: "idle",
	branch: "feature/full-branch",
	x: 300,
	y: 0,
	available: true,
	canRename: true,
};
const archived: WorkflowNode = {
	...child,
	id: "old",
	title: "Old worker",
	status: "archived",
	canRename: false,
};
const graph = (): WorkflowGraph => ({
	rootId: root.id,
	revision: 1,
	canWrite: true,
	gitState: "ready",
	nodes: [root, child],
	archived: [archived],
	types: [{ id: "done", name: "Done" }],
	edges: [
		{
			id: "to",
			fromId: root.id,
			toId: child.id,
			typeId: "done",
			prompt: "Send the report",
			revision: 1,
		},
		{
			id: "from",
			fromId: child.id,
			toId: root.id,
			typeId: null,
			prompt: "Send an answer",
			revision: 1,
		},
	],
	checks: [
		{
			id: "check",
			narratorId: root.id,
			status: "sent",
			sent: 1,
			error: null,
			createdAt: "2025-01-01T10:00:00.000Z",
		},
	],
	deliveries: [{ checkId: "check", edgeId: "to", recipientId: child.id, state: "delivered" }],
});
const executablePath =
	process.env.NF_TEST_CHROMIUM_PATH ??
	(process.platform === "win32"
		? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
		: "/home/fulcrum/.cache/puppeteer/chrome/linux-146.0.7680.31/chrome-linux64/chrome");
let browser: Browser | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let current: WorkflowGraph;
let summary: WorkflowSummaryState | null;
let failRename: boolean;
let failBranches: boolean;
let failGlobalPresets: boolean;
let worktreeTasks: Map<string, WorkflowWorktreeTask>;
let interruptEnqueue: boolean;
let interruptAttachment: boolean;
let branchOptions: WorkflowBranchOptions;
let orderRevision: number;
let childOrder: string[];
let pins: Set<string>;
let presets: WorkflowPreset[];
let duties: WorkflowDutySettings;
const defaultBranchOptions: WorkflowBranchOptions = {
	branches: [
		{ ref: "refs/heads/main", checkedOut: true },
		{ ref: "refs/heads/feature/ready", checkedOut: false },
		{ ref: "refs/remotes/origin/main", checkedOut: false },
	],
	truncated: false,
};
const requests: { pathname: string; body: unknown; search?: string }[] = [];
const titleTopic = (id: string) => `workflow-fixture-title:${id}`;
const inputField = (label: string) =>
	`xpath///input[@id=//label[normalize-space(text())=${JSON.stringify(label)}]/@for]`;

function patchMember(id: string, changes: Partial<WorkflowNode>) {
	current = {
		...current,
		nodes: current.nodes.map((node) => (node.id === id ? { ...node, ...changes } : node)),
	};
}
const locate = (page: Page, text: string, dialog = false) =>
	page.locator(
		`xpath///${dialog ? "*[@role='dialog' and not(@data-hidden)]//" : ""}button[normalize-space(.)=${JSON.stringify(text)}]`,
	);

beforeAll(async () => {
	if (!existsSync(executablePath)) throw new Error(`Chromium unavailable: ${executablePath}`);
	const bundle = await Bun.build({
		entrypoints: [fileURLToPath(new URL("./workflow.browser-fixture.tsx", import.meta.url))],
		target: "browser",
		format: "esm",
		define: {
			"process.env.NODE_ENV": '"production"',
			"import.meta.env": '{"DEV":false,"PROD":true}',
		},
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const outputs = new Map(bundle.outputs.map((output) => [`/${basename(output.path)}`, output]));
	const script = [...outputs.keys()].find((path) => path.endsWith(".js"));
	const css = [...outputs.keys()].filter((path) => path.endsWith(".css"));
	if (!script || !css.length) throw new Error("Missing workflow fixture script or stylesheet");
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, http) {
			const url = new URL(request.url);
			const { pathname } = url;
			if (pathname === "/ws/narrator") {
				return http.upgrade(request, { data: undefined })
					? undefined
					: new Response(null, { status: 400 });
			}
			if (pathname.startsWith("/narrators/") || pathname === "/routines")
				return new Response(
					`<!doctype html><html><head><base href="/">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}<style>.fixture-shell{display:grid;grid-template-columns:185px minmax(0,1fr)}.fixture-main{padding:var(--mantine-spacing-md)}html{--app-shell-content-size:100vh}[data-workflow-view]{height:100vh !important}</style></head><body><div id="root"></div><script type="module" src="${script}"></script></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			if (pathname === "/api/auth/me") return Response.json({ id: "fixture-user" });
			if (pathname === "/api/user-preferences/recent-tabs" && request.method === "GET") {
				const items =
					url.searchParams.get("section") === "work"
						? [root, emptyRoot, { id: "plain", title: "Ordinary session" }].map((item) => ({
								type: "narrator",
								id: item.id,
								title: item.title,
								lastVisitedAt: 1,
							}))
						: [];
				return Response.json({ items, revision: 1, hasMore: false });
			}
			if (pathname === "/api/favorites") return Response.json([]);
			if (pathname === "/api/fs/browse")
				return Response.json({
					path: url.searchParams.get("path") ?? "/",
					entries: [],
					parent: null,
					sep: "/",
				});
			if (pathname.startsWith("/api/settings"))
				return Response.json({
					agent: {
						defaultModel: root.model,
						customModels: [{ value: "openai:manual-model", label: "Manual fixture model" }],
					},
					paths: {},
				});
			if (pathname === "/api/projects/resolve-directory")
				return Response.json({ status: "not_git" });
			const session = /^\/api\/narrators\/([\w-]+)(\/title)?$/.exec(pathname);
			if (session) {
				const [, id, titleRoute] = session;
				const member = current.nodes.find((node) => node.id === id);
				if (member && titleRoute && request.method === "PATCH") {
					const body = (await request.json()) as { title: string };
					requests.push({ pathname, body });
					if (failRename) return Response.json({ error: "Title save failed" }, { status: 500 });
					patchMember(id, { title: body.title });
					return Response.json({ ok: true, title: body.title });
				}
				if (!titleRoute && request.method === "GET")
					return Response.json({ id, title: member?.title ?? id });
			}
			if (pathname.startsWith("/api/workflows")) {
				const body: unknown = request.body && (await request.json());
				requests.push({ pathname, body, search: url.search });
				if (pathname === `/api/workflows/${root.id}/branches`) {
					return failBranches
						? Response.json({ error: "Branches unavailable" }, { status: 503 })
						: Response.json(branchOptions);
				}
				if (pathname.endsWith("/summary/retry")) {
					summary = { status: "succeeded", failure: null, canRetry: false, canSkip: false };
					return Response.json({ summary });
				}
				if (pathname.endsWith("/summary")) return Response.json({ summary });
				if (pathname.endsWith("/worktree-tasks")) {
					if (request.method === "GET")
						return Response.json({ tasks: [...worktreeTasks.values()] });
					const input = body as WorkflowWorktreeTaskInput;
					const task: WorkflowWorktreeTask = worktreeTasks.get(input.requestId) ?? {
						id: input.requestId,
						sourceId: input.sourceId,
						status: "queued",
						title: input.title ?? null,
						branch: null,
						createdId: null,
						failure: null,
						updatedAt: "2025-01-01T10:00:00.000Z",
						canRetry: false,
						canSetBranch: false,
					};
					worktreeTasks.set(task.id, task);
					if (interruptEnqueue) {
						interruptEnqueue = false;
						return Response.json({ error: "Response lost" }, { status: 503 });
					}
					return Response.json({ task }, { status: 202 });
				}
				const taskRetry = /\/worktree-tasks\/([\w-]+)\/retry$/u.exec(pathname);
				if (taskRetry) {
					const original = worktreeTasks.get(taskRetry[1]);
					if (!original) return Response.json({}, { status: 404 });
					const { branch } = body as { branch?: string };
					const task = {
						...original,
						branch: branch ?? original.branch,
						status: "queued" as const,
						failure: null,
						canRetry: false,
						canSetBranch: false,
					};
					worktreeTasks.set(task.id, task);
					return Response.json({ task }, { status: 202 });
				}
				if (pathname.endsWith("/worktrees") && request.method === "POST") {
					const input = body as WorkflowWorktreeInput;
					if (input.branchMode === "existing" && interruptAttachment) {
						interruptAttachment = false;
						branchOptions = {
							...branchOptions,
							branches: branchOptions.branches.map((branch) =>
								branch.ref === `refs/heads/${input.branch}`
									? { ...branch, checkedOut: true }
									: branch,
							),
						};
						return Response.json(
							{ code: "WORKFLOW_OPERATION_UNKNOWN", error: "Outcome unknown" },
							{ status: 409 },
						);
					}
					current = {
						...current,
						revision: current.revision + 1,
						nodes: [
							...current.nodes,
							{
								...child,
								id: "derived",
								title: input.title ?? input.branch,
								branch: input.branch,
								x: 600,
							},
						],
					};
					summary = { status: "running", failure: null, canRetry: false, canSkip: true };
					return Response.json({ ...current, createdId: "derived" });
				}
				if (pathname === "/api/workflows/presets/global" && request.method === "GET") {
					return failGlobalPresets
						? Response.json({ error: "Presets unavailable" }, { status: 503 })
						: Response.json({ presets: presets.filter(({ scope }) => scope === "global") });
				}
				const presetId = pathname.match(/^\/api\/workflows\/presets\/global\/([^/]+)$/u)?.[1];
				if (request.method === "PATCH" && presetId) {
					const preset = presets.find(({ id }) => id === decodeURIComponent(presetId));
					const { expected, ...change } = body as WorkflowGlobalPresetUpdate;
					if (!preset || preset.scope !== "global" || preset.kind !== change.kind)
						return Response.json({ code: "NOT_FOUND" }, { status: 404 });
					if (
						preset.name !== expected.name ||
						!sameWorkflowPresetValue(preset.value, expected.value)
					)
						return Response.json({ code: "WORKFLOW_PRESET_CHANGED" }, { status: 409 });
					const updated = { ...change, id: preset.id, scope: "global" } as const;
					presets = presets.map((item) => (item.id === preset.id ? updated : item));
					return Response.json(updated);
				}
				if (pathname.endsWith("/presets")) {
					if (request.method === "POST") {
						const item = { ...(body as WorkflowPresetInput), id: `preset-${presets.length}` };
						presets.push(item);
						return Response.json(item);
					}
					return Response.json({ presets });
				}
				if (pathname.endsWith("/duties")) {
					if (request.method === "PATCH") {
						const input = body as {
							expectedRevision: number;
							duties: WorkflowDutySettings["duties"];
						};
						if (input.expectedRevision !== duties.revision)
							return Response.json({ code: "WORKFLOW_CONFLICT" }, { status: 409 });
						duties = { revision: duties.revision + 1, duties: input.duties };
					}
					return Response.json(duties);
				}
				if (pathname.endsWith("/navigation")) {
					const navigation = () => ({
						id: root.id,
						canWrite: current.canWrite,
						orderRevision,
						children: current.nodes
							.filter((node) => node.id !== root.id)
							.map(({ id, title, status }) => ({ id, title, status, pinned: pins.has(id) }))
							.sort(
								(a, b) =>
									Number(b.pinned) - Number(a.pinned) ||
									(childOrder.indexOf(a.id) + 1 || 1000) - (childOrder.indexOf(b.id) + 1 || 1000),
							),
					});
					if (request.method === "PATCH") {
						const input = body as WorkflowNavigationMutation;
						if (input.expectedRevision !== orderRevision)
							return Response.json({ code: "WORKFLOW_CONFLICT" }, { status: 409 });
						childOrder = navigation()
							.children.map(({ id }) => id)
							.filter((id) => id !== input.childId);
						if (input.kind === "pin") {
							if (input.pinned) pins.add(input.childId);
							else pins.delete(input.childId);
							childOrder.unshift(input.childId);
						} else
							childOrder.splice(
								input.beforeId ? childOrder.indexOf(input.beforeId) : childOrder.length,
								0,
								input.childId,
							);
						orderRevision++;
						return Response.json(navigation());
					}
					return Response.json({
						roots: [navigation(), { id: emptyRoot.id, canWrite: true, children: [] }],
					});
				}
				if (pathname === `/api/workflows/${emptyRoot.id}`)
					return Response.json({
						...graph(),
						rootId: emptyRoot.id,
						nodes: [emptyRoot],
						archived: [],
						types: [],
						edges: [],
						checks: [],
						deliveries: [],
					});
				if (pathname.endsWith("/directory")) {
					const { cwd } = body as { cwd: string };
					return Response.json({
						state: cwd === "/empty" ? "empty" : cwd === "/repo" ? "repository" : "not_repository",
					});
				}
				if (pathname === "/api/workflows")
					return Response.json(
						{ code: "WORKFLOW_GIT_FAILED", error: "Git could not clone" },
						{ status: 409 },
					);
				if (pathname.endsWith("/archive")) {
					current = {
						...current,
						revision: current.revision + 1,
						nodes: [root],
						archived: [...current.archived, { ...child, status: "archived" }],
						edges: [],
					};
				}
				if (pathname.endsWith("/remove"))
					current = {
						...current,
						revision: current.revision + 1,
						archived: current.archived.filter((node) => node.id !== "old"),
					};
				if (request.method === "PATCH") {
					const input = body as WorkflowGraphMutation;
					if (input.kind === "positions")
						current = {
							...current,
							nodes: current.nodes.map((node) => ({
								...node,
								...input.positions.find((position) => node.id === position.id),
							})),
						};
					if (input.kind === "edges") {
						if (input.expectedRevision !== current.revision)
							return Response.json({ code: "WORKFLOW_CONFLICT" }, { status: 409 });
						const pair = new Set([input.firstId, input.secondId]);
						const existing = current.edges.filter(
							(edge) => pair.has(edge.fromId) && pair.has(edge.toId),
						);
						current = {
							...current,
							revision: current.revision + 1,
							edges: [
								...current.edges.filter((edge) => !existing.includes(edge)),
								...input.directions.map((edge) => {
									const prior = existing.find(
										({ fromId, toId }) => fromId === edge.fromId && toId === edge.toId,
									);
									return {
										...edge,
										id: prior?.id ?? `${edge.fromId}-to-${edge.toId}`,
										revision: prior
											? prior.revision +
												Number(
													prior.prompt !== edge.prompt ||
														prior.typeId !== edge.typeId ||
														JSON.stringify(prior.rule) !== JSON.stringify(edge.rule),
												)
											: 1,
									};
								}),
							],
						};
					}
					if (input.kind === "addType")
						current = {
							...current,
							revision: current.revision + 1,
							types: [...current.types, { id: "new-type", name: input.name }],
						};
				}
				return Response.json(current);
			}
			if (pathname.startsWith("/api/")) return Response.json({});
			const asset = outputs.get(pathname);
			return asset ? new Response(asset) : new Response("Not found", { status: 404 });
		},
		websocket: {
			message(socket, raw) {
				const frame = JSON.parse(String(raw)) as { type: string; narratorIds?: string[] };
				for (const id of frame.narratorIds ?? []) {
					if (frame.type === "subscribe") socket.subscribe(titleTopic(id));
					if (frame.type === "unsubscribe") socket.unsubscribe(titleTopic(id));
				}
			},
		},
	});
	browser = await puppeteer.launch({
		executablePath,
		headless: true,
		pipe: true,
		args: [
			"--no-sandbox",
			...(executablePath.toLowerCase().endsWith("msedge.exe")
				? ["--edge-skip-compat-layer-relaunch"]
				: []),
		],
		timeout: 15_000,
	});
}, 60_000);

afterAll(async () => {
	await browser?.close();
	server?.stop(true);
});

async function fixture<T>(
	run: (page: Page) => Promise<T>,
	initial = graph(),
	path = "narrators/root",
) {
	if (!browser || !server) throw new Error("Missing workflow fixture");
	current = initial;
	summary = null;
	failRename = false;
	failBranches = false;
	failGlobalPresets = false;
	worktreeTasks = new Map();
	interruptEnqueue = false;
	interruptAttachment = false;
	branchOptions = defaultBranchOptions;
	orderRevision = 0;
	childOrder = [];
	pins = new Set();
	presets = [];
	duties = { revision: 0, duties: [] };
	requests.length = 0;
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	const errors: unknown[] = [];
	page.on("pageerror", (error) => errors.push(error));
	page.setDefaultTimeout(5000);
	await page.setViewport({ width: 1100, height: 740 });
	await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
	try {
		await page.goto(`${server.url}${path}`);
		const result = await run(page);
		expect(errors).toEqual([]);
		return result;
	} catch (cause) {
		if (errors.length) throw new AggregateError(errors, "Workflow fixture raised a browser error");
		const visible = await page.evaluate(() => {
			const dialog = document.querySelector<HTMLElement>('[role="dialog"]:not([data-hidden])');
			return (dialog ?? document.body).innerText.slice(0, 750);
		});
		throw new Error(`Workflow fixture visible text: ${visible}`, { cause });
	} finally {
		await context.close();
	}
}

const rootRow = '[data-tab-sort-id="narrator:root"]';
const disclosure = `${rootRow} [aria-expanded]`;
const viewSelector = (view: string) => `[data-workflow-view="${view}"]`;
const fullViewControl = '[data-workflow-view-control="full"]';
async function visibleView(page: Page, view: "graph" | "session" | "split") {
	await page.waitForSelector(viewSelector(view));
}
async function clickView(page: Page, view: "graph" | "session" | "split") {
	const compact = '[data-workflow-view-control="compact"]';
	if (await page.$(compact)) {
		await page.click(compact);
		const text = { graph: "Graph", session: "Session", split: "Graph + session" }[view];
		await page
			.locator(`xpath///*[@role="menuitemradio"][normalize-space(.)=${JSON.stringify(text)}]`)
			.click();
	} else {
		const id = await page.$eval(
			`[data-workflow-view-control] input[value="${view}"]`,
			(input) => input.id,
		);
		await page.click(`label[for="${id}"]`);
	}
	await visibleView(page, view);
}

const divider = '[data-workflow-split] [role="separator"]';
const draftField = '[aria-label="Fixture chat draft"]';
const splitButtons = {
	rows: '[aria-label="Stack panes vertically"]',
	columns: '[aria-label="Place panes side by side"]',
	swap: '[aria-label="Swap graph and session"]',
};
const layoutKey = (id: string) =>
	`narrafork_workflow_layout:${JSON.stringify(["fixture-user", "root", id])}`;
const cachedLayout = (page: Page, id: string) =>
	page.evaluate((key) => localStorage.getItem(key), layoutKey(id));

async function waitForHitTarget(page: Page, selectors: string[], minTop = 0) {
	await page.waitForFunction(
		(selectors, minTop) =>
			selectors.every((selector) => {
				const target = document.querySelector(selector);
				const rect = target?.getBoundingClientRect();
				return (
					rect &&
					rect.top >= minTop &&
					target?.contains(
						document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
					)
				);
			}),
		{},
		selectors,
		minTop,
	);
}

async function splitStats(page: Page) {
	return page.$eval("[data-workflow-split]", (grid) => {
		const graph = grid.querySelector("[data-workflow-graph-pane]")?.getBoundingClientRect();
		const session = grid.querySelector("[data-workflow-session-pane]")?.getBoundingClientRect();
		const rail = grid.querySelector('[role="separator"]')?.getBoundingClientRect();
		if (!graph || !session || !rail) throw new Error("缺少分屏区域");
		const columns = grid.getAttribute("data-workflow-split") === "columns";
		const graphFirst = columns ? graph.right <= session.left : graph.bottom <= session.top;
		const full = grid.getBoundingClientRect();
		return {
			graphFirst,
			firstSize: columns ? rail.left - full.left : rail.top - full.top,
			span: columns ? full.width - rail.width : full.height - rail.height,
			x: rail.left + rail.width / 2,
			y: rail.top + rail.height / 2,
		};
	});
}

async function dragDivider(page: Page, dx: number, dy: number) {
	const { x, y } = await splitStats(page);
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + dx, y + dy, { steps: 6 });
}
function positionSaves() {
	return requests
		.map(({ body }) => body)
		.filter((body) => (body as { kind?: string } | null)?.kind === "positions");
}

function nextPositionSave(page: Page) {
	return page.waitForResponse(
		(response) =>
			response.request().method() === "PATCH" &&
			response.request().postData()?.includes('"kind":"positions"') === true,
	);
}

async function cardPoint(page: Page, id: string) {
	return page.$eval(`[data-workflow-card="${id}"]`, (card) => {
		const rect = card.getBoundingClientRect();
		return { x: rect.left + rect.width / 4, y: rect.top + rect.height / 3 };
	});
}

function waitForCardY(page: Page, id: string, y: number, aligned: boolean, x?: number) {
	return page.waitForFunction(
		(cardId, targetY, expected, targetX) => {
			const node = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${cardId}"]`);
			if (!node?.style.transform) return false;
			const matrix = new DOMMatrixReadOnly(node.style.transform);
			const near = Math.abs(matrix.m42 - targetY) < 0.1;
			return near === expected && (targetX === null || Math.abs(matrix.m41 - targetX) < 0.1);
		},
		{},
		id,
		y,
		aligned,
		x ?? null,
	);
}
async function dragRoot(page: Page, cancel: boolean) {
	const anchor = await page.$eval(`${rootRow} .mantine-NavLink-root`, (element) => {
		const rect = element.getBoundingClientRect();
		return { x: rect.x + 30, y: rect.y + rect.height / 2 };
	});
	await page.mouse.move(anchor.x, anchor.y);
	await page.mouse.down();
	await page.mouse.move(245, anchor.y, { steps: 8 });
	await page.waitForSelector(`${rootRow}[aria-pressed="true"]`);
	await page.waitForSelector(`${disclosure}[aria-expanded="false"]`);
	if (cancel) await page.keyboard.press("Escape");
	await page.mouse.up();
}

test(
	"sidebar: root stays sortable, title navigates, disclosure toggles, and children archive without a separate tab",
	async () =>
		fixture(async (page) => {
			await page.waitForSelector(`${disclosure}[aria-expanded="false"]`);
			expect(await page.$('[data-tab-sort-id="narrator:root-empty"] [aria-expanded]')).toBeNull();
			const titleFits = await page.$eval(rootRow, (row) => {
				const title = row.querySelector("[title]");
				const marker = row.querySelector('[role="img"]');
				const arrow = row.querySelector("button[aria-expanded]");
				return (
					!!title &&
					!!marker &&
					!!arrow &&
					title.scrollWidth > title.clientWidth &&
					marker.getBoundingClientRect().right <= arrow.getBoundingClientRect().left
				);
			});
			expect(titleFits).toBe(true);
			await page.click(disclosure);
			await page.waitForSelector(`${disclosure}[aria-expanded="true"]`);
			await dragRoot(page, true);
			await page.waitForSelector(`${disclosure}[aria-expanded="true"]`);
			await page.click(disclosure);
			await dragRoot(page, false);
			await page.waitForSelector(`${disclosure}[aria-expanded="true"]`);
			await page.waitForFunction(() => {
				const row = document.querySelector('[data-workflow-child="child"]');
				const rect = row?.getBoundingClientRect();
				return (
					rect &&
					row?.contains(
						document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
					)
				);
			});
			await page.click('[data-workflow-child="child"]');
			await page.waitForSelector('[data-chat-probe="child"]');
			expect(await page.$('[data-tab-sort-id="narrator:child"]')).toBeNull();
			await page.click(`${rootRow} .mantine-NavLink-root`);
			await visibleView(page, "graph");
			expect(new URL(page.url()).pathname).toBe("/narrators/root");
			await page.click('[data-workflow-child="child"]', { button: "right" });
			await page.click('[data-context-menu-item="archive"]');
			await locate(page, "Archive worktree session", true).click();
			await page.waitForSelector('[data-workflow-child="child"]', { hidden: true });
			expect(requests.find((entry) => entry.pathname.endsWith("/archive"))?.body).toMatchObject({
				requestId: expect.any(String),
			});
		}),
	25_000,
);

test(
	"creation validates Git URL and directory together, reports clone failure, and retries with the same receipt",
	async () =>
		fixture(async (page) => {
			await locate(page, "Create fixture narrator").click();
			const option = '[data-testid="create-mode"] input[value="workflow"]';
			await page.waitForSelector(option);
			const label = await page.$eval(option, (input) => input.id);
			await page.click(`label[for="${label}"]`);
			await page.waitForFunction(() =>
				document.querySelector('[role="dialog"] [role="status"]')?.textContent?.includes("root"),
			);
			const urlField = page.locator(
				'xpath///input[@id=//label[normalize-space(text())="Git repository URL (optional)"]/@for]',
			);
			await urlField.fill("https://git.example/test.git");
			await page.waitForFunction(() =>
				document
					.querySelector('[role="dialog"] [role="status"]')
					?.textContent?.includes("ready to clone"),
			);
			await locate(page, "Create workflow").click();
			await page.waitForSelector('[role="alert"]');
			await page.waitForFunction(() =>
				document
					.querySelector('[role="dialog"] [role="status"]')
					?.textContent?.includes("ready to clone"),
			);
			await Promise.all([
				page.waitForResponse(
					(res) => res.url().endsWith("/api/workflows") && res.request().method() === "POST",
				),
				locate(page, "Create workflow").click(),
			]);
			const submissions = requests
				.filter((entry) => entry.pathname === "/api/workflows")
				.map((entry) => entry.body as WorkflowCreateInput);
			expect(submissions).toHaveLength(2);
			expect(submissions[0]).toMatchObject({
				cwd: "/empty",
				gitUrl: "https://git.example/test.git",
			});
			expect(submissions[1].requestId).toBe(submissions[0].requestId);
		}),
	25_000,
);

test(
	"工作流首开默认流图，窗口标题栏内可同排切换三种视图",
	async () =>
		fixture(async (page) => {
			await visibleView(page, "graph");
			await page.evaluate(() => {
				const root = document.documentElement;
				root.setAttribute("data-nf-wco", "right");
				root.style.setProperty("--nf-wco-strip-height", "32px");
				root.style.setProperty("--nf-wco-inset-right", "140px");
			});
			const header = "[data-narrator-header-layout]";
			const control = "[data-workflow-view-control]";
			const assertRow = async (expectTools: boolean) => {
				const actual = await page.waitForFunction(
					(selector, control) => {
						const row = document.querySelector(selector);
						const title = row?.querySelector("[data-header-title-slot]");
						const switcher = row?.querySelector(control);
						const tool = row?.querySelector("[data-chat-tool]")?.getBoundingClientRect();
						if (!row || !title || !switcher) return false;
						const dragRect = row.getBoundingClientRect();
						const left = title.getBoundingClientRect();
						const right = switcher.getBoundingClientRect();
						if (
							right.top < dragRect.top ||
							right.bottom > dragRect.bottom ||
							right.right > innerWidth - 140
						)
							return false;
						const region = (element: Element) =>
							getComputedStyle(element).getPropertyValue("-webkit-app-region");
						return {
							rows: document.querySelectorAll("[data-workflow-view] [data-narrator-header-layout]")
								.length,
							controls: document.querySelectorAll(control).length,
							adjacent: title.nextElementSibling === switcher && right.left - left.right === 8,
							rowDrags: region(row) === "drag",
							controlDoesNotDrag: region(switcher) === "no-drag",
							toolsAfterControl: !!tool && right.right <= tool.left,
						};
					},
					{},
					`${header}[data-nf-titlebar-row]`,
					control,
				);
				expect(await actual.jsonValue()).toEqual({
					rows: 1,
					controls: 1,
					adjacent: true,
					rowDrags: true,
					controlDoesNotDrag: true,
					toolsAfterControl: expectTools,
				});
			};
			await assertRow(false);
			await clickView(page, "session");
			await assertRow(true);
			expect(new URL(page.url()).searchParams.get("workflowView")).toBe("session");
			await clickView(page, "split");
			await assertRow(true);
			const graphToolbar = ".nf-workflow-toolbar";
			await page.waitForSelector(`${graphToolbar}[data-nf-titlebar-row]`);
			await page.click(splitButtons.swap);
			await page.waitForSelector(`${graphToolbar}[data-nf-titlebar-end]`);
			await page.waitForFunction(
				(swap, handle) => {
					const button = document.querySelector(swap);
					const divider = document.querySelector(handle);
					return (
						button &&
						divider &&
						button.getBoundingClientRect().right < innerWidth - 140 &&
						[button, divider].every(
							(element) =>
								getComputedStyle(element).getPropertyValue("-webkit-app-region") === "no-drag",
						)
					);
				},
				{},
				splitButtons.swap,
				divider,
			);
			await page.click(splitButtons.swap);
			await assertRow(true);
			expect(new URL(page.url()).searchParams.get("workflowView")).toBe("split");
			expect(await page.$eval(".fixture-main", (el) => el.getAttribute("data-header-drags"))).toBe(
				"0",
			);
			await page.setViewport({ width: 780, height: 740 });
			await page.waitForSelector('[data-workflow-view-control="compact"]');
			await assertRow(true);
			await page.setViewport({ width: 470, height: 740 });
			const below = '[data-workflow-view="split"][data-nf-wco-titlebar-below]';
			await page.waitForSelector(below);
			await waitForHitTarget(page, Object.values(splitButtons), 32);
			await page.click(splitButtons.swap);
			await page.waitForSelector('[data-workflow-split][data-workflow-swapped="true"]');
			await page.setViewport({ width: 460, height: 740 });
			await page.click(splitButtons.rows);
			await page.waitForSelector('[data-workflow-split="rows"]');
			await page.waitForSelector(`${graphToolbar}[data-nf-titlebar-end]`);
			const beforeSwap = await splitStats(page);
			await page.click(splitButtons.swap);
			await page.waitForSelector(below);
			expect((await splitStats(page)).y).toBeCloseTo(beforeSwap.y, 1);
			await page.click(splitButtons.columns);
			await page.waitForSelector('[data-workflow-split="columns"][data-workflow-swapped="true"]');
			await page.setViewport({ width: 1100, height: 740 });
			await page.waitForSelector(`${graphToolbar}[data-nf-titlebar-end]`);
			await page.click(splitButtons.swap);
			await assertRow(true);
			await clickView(page, "graph");
			expect(new URL(page.url()).searchParams.get("workflowView")).toBe("graph");
			await page.goto(new URL("/narrators/root?workflowView=session", page.url()).href);
			await visibleView(page, "session");
			await page.reload();
			await visibleView(page, "session");
			await page.goto(new URL("/narrators/plain", page.url()).href);
			await page.waitForSelector('[data-chat-probe="plain"]');
			expect(await page.$(control)).toBeNull();
		}),
	30_000,
);

test(
	"工作流各自记住视图，显式链接不改写已记住的布局",
	async () =>
		fixture(async (page) => {
			const first = `${rootRow} .mantine-NavLink-root`;
			const second = `[data-tab-sort-id="narrator:${emptyRoot.id}"] .mantine-NavLink-root`;
			await visibleView(page, "graph");
			await clickView(page, "split");
			await page.click(second);
			await page.waitForSelector(`[data-workflow-card="${emptyRoot.id}"]`);
			await visibleView(page, "graph");
			await clickView(page, "session");
			await page.click(first);
			await visibleView(page, "split");
			expect(new URL(page.url()).searchParams.has("workflowView")).toBe(false);
			await page.reload();
			await visibleView(page, "split");

			await page.goto(new URL("/narrators/root?workflowView=graph", page.url()).href);
			await visibleView(page, "graph");
			await page.click(second);
			await visibleView(page, "session");
			await page.waitForSelector(`[data-chat-probe="${emptyRoot.id}"]`);
			await page.click(first);
			await visibleView(page, "split");
		}),
	30_000,
);

test("分屏支持鼠标、触摸和键盘；换位时保留分隔线、流图和会话草稿", async () => {
	await fixture(async (page) => {
		await page.setViewport({ width: 1100, height: 740, hasTouch: true });
		await visibleView(page, "graph");
		expect(await page.$(splitButtons.swap)).toBeNull();
		await clickView(page, "split");
		await page.waitForSelector(splitButtons.swap);
		await page.waitForSelector(".react-flow__viewport");
		const initial = await splitStats(page);
		expect(initial.graphFirst).toBe(true);
		expect(initial.firstSize / initial.span).toBeCloseTo(0.5, 2);
		expect(
			await page.$eval(splitButtons.columns, (button) => button.getAttribute("aria-pressed")),
		).toBe("true");
		expect(await page.$eval(divider, (element) => element.getAttribute("aria-orientation"))).toBe(
			"vertical",
		);
		const canvas = await page.$(".react-flow__viewport");
		if (!canvas) throw new Error("缺少画布");
		const transform = () => canvas.evaluate((element) => (element as HTMLElement).style.transform);
		const unzoomed = await transform();
		const point = await page.$eval(".react-flow__pane", (pane) => {
			const rect = pane.getBoundingClientRect();
			return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
		});
		await page.mouse.move(point.x, point.y);
		await page.keyboard.down("Control");
		await page.mouse.wheel({ deltaY: -100 });
		await page.keyboard.up("Control");
		await page.waitForFunction(
			(previous) =>
				document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform !== previous,
			{},
			unzoomed,
		);
		const zoomed = await transform();
		await page.locator(draftField).fill("Keep this unsent draft");
		const stored = await cachedLayout(page, "root");
		await dragDivider(page, 112, 0);
		expect((await splitStats(page)).firstSize).toBeGreaterThan(initial.firstSize + 80);
		expect(await cachedLayout(page, "root")).toBe(stored);
		await page.keyboard.press("Escape");
		await page.mouse.up();
		expect((await splitStats(page)).firstSize).toBeCloseTo(initial.firstSize, 1);
		expect(await cachedLayout(page, "root")).toBe(stored);
		await dragDivider(page, 108, 0);
		await page.mouse.up();
		const columns = await splitStats(page);
		expect(columns.firstSize).toBeGreaterThan(initial.firstSize + 80);
		expect(await cachedLayout(page, "root")).not.toBe(stored);
		await page.click(splitButtons.swap);
		expect((await splitStats(page)).graphFirst).toBe(false);
		expect((await splitStats(page)).firstSize).toBeCloseTo(columns.firstSize, 1);
		await page.click(splitButtons.rows);
		const rowStart = await splitStats(page);
		expect(rowStart.graphFirst).toBe(true);
		expect(rowStart.firstSize / rowStart.span).toBeCloseTo(0.5, 2);
		expect(await page.$eval(divider, (element) => element.getAttribute("aria-orientation"))).toBe(
			"horizontal",
		);
		const rowsBeforeDrag = await cachedLayout(page, "root");
		const touch = await page.touchscreen.touchStart(rowStart.x, rowStart.y);
		await touch.move(rowStart.x, rowStart.y - 80);
		expect((await splitStats(page)).firstSize).toBeLessThan(rowStart.firstSize - 60);
		expect(await cachedLayout(page, "root")).toBe(rowsBeforeDrag);
		await touch.end();
		const rows = await splitStats(page);
		expect(await cachedLayout(page, "root")).not.toBe(rowsBeforeDrag);
		expect(rows.firstSize).toBeLessThan(rowStart.firstSize - 60);
		await page.click(splitButtons.swap);
		expect((await splitStats(page)).graphFirst).toBe(false);
		expect((await splitStats(page)).firstSize).toBeCloseTo(rows.firstSize, 1);
		await page.click(splitButtons.swap);
		expect((await splitStats(page)).graphFirst).toBe(true);
		await page.focus(divider);
		await page.keyboard.press("ArrowDown");
		expect((await splitStats(page)).firstSize).toBeGreaterThan(rows.firstSize);
		await page.click(splitButtons.columns);
		expect((await splitStats(page)).graphFirst).toBe(false);
		expect((await splitStats(page)).firstSize).toBeCloseTo(columns.firstSize, 1);
		await page.click(splitButtons.swap);
		expect((await splitStats(page)).graphFirst).toBe(true);
		await page.focus(divider);
		await page.keyboard.press("ArrowLeft");
		expect((await splitStats(page)).firstSize).toBeLessThan(columns.firstSize);
		await page.keyboard.press("ArrowRight");
		expect((await splitStats(page)).firstSize).toBeCloseTo(columns.firstSize, 1);
		expect(await canvas.evaluate((element) => element.isConnected)).toBe(true);
		expect(await transform()).toBe(zoomed);
		expect(await page.$eval(draftField, (input) => (input as HTMLInputElement).value)).toBe(
			"Keep this unsent draft",
		);
		const wideStored = await cachedLayout(page, "root");
		await page.setViewport({ width: 500, height: 740 });
		await page.waitForFunction(
			() =>
				document
					.querySelector('[data-workflow-split] [role="separator"]')
					?.getAttribute("aria-valuemax") === "60",
		);
		const narrow = await splitStats(page);
		expect(narrow.firstSize / narrow.span).toBeLessThanOrEqual(0.601);
		expect(await cachedLayout(page, "root")).toBe(wideStored);
		await page.setViewport({ width: 1100, height: 740 });
		await page.reload();
		await visibleView(page, "split");
		expect((await splitStats(page)).firstSize).toBeCloseTo(columns.firstSize, 1);
	});
}, 25_000);

test("从侧栏和流图打开子会话时恢复各自的视图、分屏比例和顺序", async () => {
	const initial = graph();
	initial.nodes = [
		...initial.nodes,
		{ ...child, id: "child-two", title: "Second worker", x: 300, y: 160 },
	];
	await fixture(async (page) => {
		await visibleView(page, "graph");
		await clickView(page, "split");
		const originalRoot = await cachedLayout(page, "root");
		await page.click(disclosure);
		const openChild = async (id: string) => {
			const selector = `[data-workflow-child="${id}"]`;
			await waitForHitTarget(page, [selector]);
			await page.click(selector);
			await page.waitForSelector(`[data-chat-probe="${id}"]`);
			expect(new URL(page.url()).searchParams.has("workflowView")).toBe(false);
		};
		await openChild("child");
		await visibleView(page, "session");
		await clickView(page, "split");
		await page.locator(splitButtons.rows).click();
		await page.locator(splitButtons.swap).click();
		await dragDivider(page, 0, -78);
		await page.mouse.up();
		const first = await splitStats(page);
		const firstStored = await cachedLayout(page, "child");
		await openChild("child-two");
		await visibleView(page, "session");
		await clickView(page, "split");
		await dragDivider(page, 90, 0);
		await page.mouse.up();
		const second = await splitStats(page);
		const secondStored = await cachedLayout(page, "child-two");
		await page.click(`${rootRow} .mantine-NavLink-root`);
		await visibleView(page, "split");
		expect(await cachedLayout(page, "root")).toBe(originalRoot);
		await openChild("child");
		await page.waitForSelector('[data-workflow-split="rows"][data-workflow-swapped="true"]');
		expect((await splitStats(page)).firstSize).toBeCloseTo(first.firstSize, 1);
		await page.reload();
		await page.waitForSelector('[data-workflow-split="rows"][data-workflow-swapped="true"]');
		expect(await cachedLayout(page, "child")).toBe(firstStored);
		const disclosureOpen = `${disclosure}[aria-expanded="true"]`;
		if (!(await page.$(disclosureOpen))) await page.click(disclosure);
		await openChild("child-two");
		await page.waitForSelector('[data-workflow-split="columns"][data-workflow-swapped="false"]');
		expect((await splitStats(page)).firstSize).toBeCloseTo(second.firstSize, 1);
		expect(await cachedLayout(page, "child-two")).toBe(secondStored);
		await clickView(page, "session");
		const secondSession = await cachedLayout(page, "child-two");
		await page.click(`${rootRow} .mantine-NavLink-root`);
		await visibleView(page, "split");
		const openCard = async (id: string, title: string) => {
			await page.waitForSelector(`[data-workflow-card="${id}"]`);
			await page.click('[aria-label="Reset graph view"]');
			await page
				.locator(`[data-workflow-card="${id}"] [aria-label="Open session: ${title}"]`)
				.click();
			await page.waitForSelector(`[data-chat-probe="${id}"]`);
		};
		await openCard("child", child.title);
		await page.waitForSelector('[data-workflow-split="rows"][data-workflow-swapped="true"]');
		expect((await splitStats(page)).firstSize).toBeCloseTo(first.firstSize, 1);
		expect(await cachedLayout(page, "child")).toBe(firstStored);
		await openCard("child-two", "Second worker");
		await visibleView(page, "session");
		expect(await cachedLayout(page, "child-two")).toBe(secondSession);
		expect(await cachedLayout(page, "root")).toBe(originalRoot);
	}, initial);
}, 25_000);
test(
	"graph and split modes retain the viewport, edit individual directions, and guard archived deletion",
	async () =>
		fixture(async (page) => {
			await visibleView(page, "graph");
			await clickView(page, "session");
			expect(await page.$(".react-flow")).toBeNull();
			await clickView(page, "graph");
			await inspectWorkflowDirections(page, false);
			const placement = await page.$eval(".react-flow__pane", (element) => {
				const rect = element.getBoundingClientRect();
				return { x: rect.left + 40, y: rect.top + 95 };
			});
			const transform = () =>
				page.$eval(".react-flow__viewport", (element) => (element as HTMLElement).style.transform);
			const dragPane = async (button: "left" | "right") => {
				await page.mouse.move(placement.x, placement.y);
				await page.mouse.down({ button });
				await page.mouse.move(placement.x + 52, placement.y + 28, { steps: 4 });
				await page.mouse.up({ button });
			};
			const before = await transform();
			await dragPane("right");
			expect(await transform()).toBe(before);
			await page.keyboard.down("Alt");
			await page.waitForSelector(".react-flow__pane.draggable");
			await dragPane("left");
			const panned = await transform();
			expect(panned).not.toBe(before);
			await page.keyboard.up("Alt");
			await page.waitForSelector(".react-flow__pane:not(.draggable)");
			await dragPane("left");
			expect(await transform()).toBe(panned);
			await page.keyboard.down("Control");
			await page.mouse.wheel({ deltaY: -100 });
			await page.keyboard.up("Control");
			await page.waitForFunction(
				(prior) =>
					(document.querySelector(".react-flow__viewport") as HTMLElement).style.transform !==
					prior,
				{},
				panned,
			);
			const zoomed = await transform();
			await page.click(
				'[data-workflow-card="child"] button[aria-label="Open session: Worker session"]',
			);
			await visibleView(page, "split");
			await page.waitForSelector('[data-chat-probe="child"]');
			expect(await transform()).toBe(zoomed);
			expect(new URL(page.url()).searchParams.get("workflowView")).toBe("split");
			await page.setViewport({ width: 550, height: 740 });
			const order = await page.$eval("[data-workflow-view]", (element) => {
				const graph = element.querySelector("section")?.getBoundingClientRect();
				const session = element
					.querySelector("[data-workflow-session-pane]")
					?.getBoundingClientRect();
				return !!graph && !!session && graph.top === session.top && graph.right <= session.left;
			});
			expect(order).toBe(true);
			await page.setViewport({ width: 1100, height: 740 });
			await page.waitForSelector(fullViewControl);
			await clickView(page, "graph");
			const priorReset = await transform();
			await page.click('[aria-label="Reset graph view"]');
			await page.waitForFunction(
				(prior) =>
					(document.querySelector(".react-flow__viewport") as HTMLElement).style.transform !==
					prior,
				{},
				priorReset,
			);
			await page.click('[data-workflow-direction="to"]');
			const switches = await page.$$('fieldset input[type="checkbox"]');
			expect(switches).toHaveLength(2);
			await switches[0].evaluate((element) => (element as HTMLElement).click());
			await locate(page, "Save").click();
			await page.waitForSelector('[data-workflow-direction="to"]', { hidden: true });
			expect(await page.$('[data-workflow-direction="from"]')).not.toBeNull();
			const mutation = requests.find(
				(entry) => (entry.body as { kind?: string } | null)?.kind === "edges",
			)?.body;
			expect(mutation).toMatchObject({
				expectedRevision: 1,
				directions: [{ fromId: "child", toId: "root", prompt: "Send an answer" }],
			});
			await page.click('[aria-label="Recent delivery checks"]');
			await page.locator('::-p-text("Delivered")').wait();
			await page.keyboard.press("Escape");
			await page.click('[aria-label="Archived worktrees"]');
			await locate(page, "Delete archived worktree").click();
			expect(requests.some((entry) => entry.pathname.endsWith("/remove"))).toBe(false);
			await locate(page, "Delete archived worktree", true).click();
			await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
			expect(requests.find((entry) => entry.pathname.endsWith("/remove"))?.body).toMatchObject({
				requestId: expect.any(String),
			});
		}),
	35_000,
);

test(
	"拖动卡片只保存一次位置，拖接端口后可配置该方向的发送规则",
	async () =>
		fixture(async (page) => {
			await visibleView(page, "graph");
			await page.waitForSelector('[data-workflow-direction="to"]');
			const center = (selector: string) =>
				page.$eval(selector, (element) => {
					const r = element.getBoundingClientRect();
					return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
				});
			const card = await center('[data-workflow-card="child"] .nf-workflow-card-title');
			const menu = '[role="menu"][aria-label="Actions for Worker session"]';
			await page.mouse.click(card.x - 45, card.y, { button: "right" });
			await page.waitForSelector(menu, { visible: true });
			await page.keyboard.press("Escape");
			await page.waitForSelector(menu, { hidden: true });
			await page.mouse.move(card.x - 45, card.y);
			await page.mouse.down();
			await page.mouse.move(card.x - 20, card.y + 6, { steps: 6 });
			expect(await page.$("[data-workflow-guide]")).toBeNull();
			expect(positionSaves()).toHaveLength(0);
			await Promise.all([nextPositionSave(page), page.mouse.up()]);
			expect(positionSaves()).toEqual([
				{
					kind: "positions",
					positions: [{ id: "child", x: expect.any(Number), y: expect.any(Number) }],
				},
			]);
			expect(current.nodes.find((node) => node.id === "child")?.y).not.toBe(root.y);
			const source = await center('[data-workflow-card="root"] [data-handleid="out-right"]');
			const target = await center('[data-workflow-card="child"] [data-handleid="in-left"]');
			await page.mouse.move(source.x, source.y);
			await page.mouse.down();
			await page.mouse.move(target.x, target.y, { steps: 9 });
			await page.mouse.up();
			await page.waitForSelector('[role="dialog"]');
			await switchFirstWorkflowRule(page);
			await chooseWorkflowOption(page, "Send condition", "Before automatic continuation");
			await chooseWorkflowOption(page, "Message content", "Send a merge request");
			await page.click("[data-workflow-save-rule]");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			expect(edgeSaves()[0]).toMatchObject({
				expectedRevision: 1,
				directions: [
					{
						fromId: "root",
						typeId: null,
						rule: { condition: { kind: "beforeContinuation" }, content: { kind: "mergeRequest" } },
					},
					{ fromId: "child", prompt: "Send an answer", typeId: null },
				],
			});
		}),
	25_000,
);

const manualBranchField = 'input[aria-label="New branch name"]';
const autoBranchField = 'textarea[aria-label="Describe the task for this worktree"]';

async function chooseCustomBranchName(page: Page) {
	await page.locator('input[aria-label="Branch naming"]').click();
	await page.locator('xpath///*[@role="option"][normalize-space(.)="Custom branch name"]').click();
}
const taskButton = 'button[aria-label="Worktree tasks"]';
const visibleDialog = '[role="dialog"]:not([data-hidden])';
const autoSubmissions = () =>
	requests.filter(({ pathname, body }) => pathname.endsWith("/worktree-tasks") && body);

function submittedTask() {
	const [task] = worktreeTasks.values();
	if (!task) throw new Error("缺少工作树任务");
	return task;
}

test("自动命名立即转入后台，受理丢包复用原请求，刷新后可打开会话", async () => {
	await fixture(async (page) => {
		await visibleView(page, "graph");
		await locate(page, "New worktree").click();
		await page.waitForSelector(autoBranchField, { visible: true });
		expect(await page.$(manualBranchField)).toBeNull();
		for (const label of ["Tool list", "Permission mode"])
			await page.locator(`::-p-text(${JSON.stringify(label)})`).wait();
		const brief = "Validate the workflow form";
		await page.locator(autoBranchField).fill(brief);
		interruptEnqueue = true;
		await locate(page, "New worktree", true).click();
		await page.locator('::-p-text("The submission could not be confirmed.")').wait();
		await locate(page, "Retry creation", true).click();
		await page.waitForSelector(visibleDialog, { hidden: true });
		const task = submittedTask();
		expect(task.status).toBe("queued");
		expect(worktreeTasks.size).toBe(1);
		const [first, second] = autoSubmissions();
		expect(first.body).toMatchObject({
			sourceId: root.id,
			requirement: brief,
			inheritConfig: ["tools", "permissionMode"],
		});
		expect(second.body).toEqual(first.body);
		expect(
			requests.some(
				({ pathname }) => pathname.endsWith("/branch-name") || pathname.endsWith("/worktrees"),
			),
		).toBe(false);
		worktreeTasks.set(task.id, { ...task, status: "naming" });
		await page.locator(taskButton).click();
		await page.locator('::-p-text("Generating branch name")').wait();
		await page.reload();
		await visibleView(page, "graph");
		await page.click(rootRow, { button: "right" });
		await locate(page, "Worktree tasks").click();
		await page.locator('::-p-text("Generating branch name")').wait();
		const branch = "nf/validation-1234567890";
		current = {
			...current,
			revision: current.revision + 1,
			nodes: [...current.nodes, { ...child, id: "derived", branch, title: branch, x: 600 }],
		};
		worktreeTasks.set(task.id, { ...task, status: "succeeded", branch, createdId: "derived" });
		await page.locator('::-p-text("Completed")').wait();
		await locate(page, "Open session", true).click();
		await page.waitForFunction(() => location.pathname.endsWith("/derived"));
	});
}, 25_000);

test("工作树任务可重试命名，仍失败时可沿用表单手填分支名", async () => {
	await fixture(async (page) => {
		await visibleView(page, "graph");
		await locate(page, "New worktree").click();
		await page.locator(autoBranchField).fill("Try naming again");
		await locate(page, "New worktree", true).click();
		await page.waitForSelector(visibleDialog, { hidden: true });
		const task = submittedTask();
		const fail = () =>
			worktreeTasks.set(task.id, {
				...task,
				status: "failed",
				failure: "naming_truncated",
				canRetry: true,
				canSetBranch: true,
			});
		fail();
		await page.locator(taskButton).click();
		await page.locator('::-p-text("The model\'s response was truncated")').wait();
		await locate(page, "Retry naming", true).click();
		await page.locator('::-p-text("Queued")').wait();
		fail();
		await locate(page, "Use a custom branch name", true).click();
		await page.locator(inputField("New branch name")).fill("fix/manual-recovery");
		await locate(page, "Create with this branch", true).click();
		await page.locator('::-p-text("fix/manual-recovery")').wait();
		expect(
			requests
				.filter(({ pathname }) => pathname.endsWith(`/worktree-tasks/${task.id}/retry`))
				.map(({ body }) => body),
		).toEqual([{}, { branch: "fix/manual-recovery" }]);
		expect(autoSubmissions()).toHaveLength(1);
	});
}, 25_000);

test("关闭全部继承配置后可用自定义分支名创建", async () => {
	await fixture(async (page) => {
		await locate(page, "New worktree").click();
		const config = page.locator(inputField("Inherit session configuration"));
		for (const option of ["Tool list", "Permission mode"]) {
			await config.click();
			await page
				.locator(`xpath///*[@role="option"][normalize-space(.)=${JSON.stringify(option)}]`)
				.click();
			await page.keyboard.press("Tab");
		}
		await chooseCustomBranchName(page);
		await page.locator(manualBranchField).fill("test/manual");
		await locate(page, "New worktree", true).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(requests.find(({ pathname }) => pathname.endsWith("/worktrees"))?.body).toMatchObject({
			branch: "test/manual",
			inheritConfig: [],
		});
		expect(requests.some(({ pathname }) => pathname.endsWith("/branch-name"))).toBe(false);
	});
}, 20_000);
test("工具栏可选择已有分支，占用的分支只能作为新分支基准", async () => {
	await fixture(async (page) => {
		await visibleView(page, "graph");
		const branchReads = () =>
			requests.filter(({ pathname }) => pathname.endsWith("/branches")).length;
		expect(branchReads()).toBe(0);
		await locate(page, "New worktree").click();
		await chooseCustomBranchName(page);
		const newName = page.locator(manualBranchField);
		await newName.fill("draft/retain");
		const base = page.locator(inputField("Base branch"));
		await base.click();
		const localMain = 'xpath///*[@role="option"][normalize-space(.)="main"]';
		await page.locator(localMain).click();
		await locate(page, "Advanced options", true).click();
		const changeCheckoutMode = () =>
			page
				.locator('xpath///label[normalize-space(.)="Check out an existing local branch"]')
				.click();
		await changeCheckoutMode();
		await page.waitForSelector('[role="dialog"] button[type="submit"]:disabled');
		const existing = page.locator(inputField("Choose a local branch"));
		await existing.click();
		const occupied = await page
			.locator('xpath///*[@role="option"][normalize-space(.)="main (already checked out)"]')
			.waitHandle();
		expect(
			await occupied.evaluate((element) => element.hasAttribute("data-combobox-disabled")),
		).toBe(true);
		await existing.fill("ready");
		await page.locator('xpath///*[@role="option"][normalize-space(.)="feature/ready"]').click();
		await changeCheckoutMode();
		expect(await page.$eval(manualBranchField, (input) => input.value)).toBe("draft/retain");
		expect(
			await page.$eval(inputField("Base branch"), (input) => (input as HTMLInputElement).value),
		).toBe("main");
		await changeCheckoutMode();
		interruptAttachment = true;
		await locate(page, "New worktree", true).click();
		await page.waitForSelector('[role="dialog"] [role="alert"]');
		await page.waitForNetworkIdle({ idleTime: 100 });
		expect(branchReads()).toBe(2);
		await locate(page, "Retry creation", true).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		const submissions = requests.filter(({ pathname }) => pathname.endsWith("/worktrees"));
		expect(submissions).toHaveLength(2);
		const submitted = submissions[0].body;
		expect(submissions[1].body).toEqual(submitted);
		expect(submitted).toMatchObject({
			branch: "feature/ready",
			branchMode: "existing",
			sourceId: root.id,
		});
		expect(submitted).not.toHaveProperty("baseRef");
		expect(branchReads()).toBe(2);
	});
}, 25_000);

test("分支列表加载失败时仍可按来源提交创建新分支，并可重试列表", async () => {
	await fixture(async (page) => {
		await visibleView(page, "graph");
		failBranches = true;
		await locate(page, "New worktree").click();
		await page.locator('::-p-text("Could not load branches.")').wait();
		await chooseCustomBranchName(page);
		await page.locator(manualBranchField).fill("fallback/default");
		const submit = '[role="dialog"] button[type="submit"]';
		await page.waitForSelector(`${submit}:enabled`);
		failBranches = false;
		await locate(page, "Retry", true).click();
		await page.locator(inputField("Base branch")).click();
		await page.locator('xpath///*[@role="option"][normalize-space(.)="origin/main"]').wait();
		await page
			.locator(
				'xpath///*[@role="option"][normalize-space(.)="Current commit of the source session"]',
			)
			.click();
		await page.waitForSelector('[role="listbox"]', { hidden: true });
		await page.locator(submit).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		const submitted = requests.find(({ pathname }) => pathname.endsWith("/worktrees"))?.body;
		expect(submitted).toMatchObject({ branch: "fallback/default", sourceId: root.id });
		expect(submitted).not.toHaveProperty("baseRef");
		expect(submitted).not.toHaveProperty("branchMode");
	});
}, 25_000);

test(
	"派生工作树可独立命名，保留手选模型并在新会话重试摘要",
	async () =>
		fixture(async (page) => {
			await visibleView(page, "graph");
			const sourceLayout = await cachedLayout(page, "root");
			const modelField = inputField("Preset model");
			const inherit = (model: string) =>
				chooseWorkflowOption(page, "Preset model", `Inherit (${model})`);
			const model = async () => {
				const handle = await page.waitForSelector(modelField);
				if (!handle) throw new Error("Missing worktree model picker");
				return handle.evaluate((element) => {
					const input = element as HTMLInputElement;
					return { value: input.value, disabled: input.disabled };
				});
			};
			await page.waitForSelector('[data-workflow-card="child"]');
			await locate(page, "New worktree").click();
			await inherit(root.model);
			expect(await model()).toEqual({ value: `Inherit (${root.model})`, disabled: false });
			await locate(page, "Cancel", true).click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await page.click(
				'[data-workflow-card="child"] button[aria-label="Actions for Worker session"]',
			);
			await page
				.locator(
					'xpath///*[@role="menuitem"][normalize-space(.)="Create worktree from this session"]',
				)
				.click();
			await chooseCustomBranchName(page);
			await page.locator(manualBranchField).fill("feature/derived");
			const baseField = inputField("Base branch");
			expect(await page.$eval(baseField, (input) => (input as HTMLInputElement).value)).toBe(
				"Current commit of the source session",
			);
			await page.locator(baseField).click();
			await page.locator('xpath///*[@role="option"][normalize-space(.)="origin/main"]').click();
			await page.waitForSelector(inputField("Worktree directory name"), { hidden: true });
			await locate(page, "Advanced options", true).click();
			const directory = page.locator(inputField("Worktree directory name"));
			await directory.fill("../outside");
			await page.waitForSelector('[role="dialog"] button[type="submit"]:disabled');
			await directory.fill("derived-checkout");
			await page.locator(inputField("Session title")).fill("Derived review session");
			await locate(page, "Add a custom duty", true).click();
			await fillDutyForm(page, "Worktree reviewer", "Review the changed files");
			await locate(page, "Add", true).click();
			await page.waitForSelector(`${activeDialog} li [title="Worktree reviewer"]`);
			expect(requests.some(({ pathname }) => pathname.endsWith("/worktrees"))).toBe(false);
			await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1);
			await page.$eval(`${activeDialog} button[aria-expanded="true"][aria-controls]`, (button) =>
				button.scrollIntoView({ block: "center" }),
			);
			await locate(page, "Advanced options", true).click();
			await page.waitForSelector(inputField("Worktree directory name"), { hidden: true });
			await inherit(child.model);
			expect(await model()).toEqual({ value: `Inherit (${child.model})`, disabled: false });
			await chooseWorkflowOption(page, "Preset model", "Manual fixture model");
			expect(await model()).toEqual({ value: "Manual fixture model", disabled: false });
			await page.locator(inputField("Conversation context")).click();
			await page.locator('xpath///*[@role="option"][normalize-space(.)="Summary"]').click();
			await locate(page, "New worktree", true).click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await visibleView(page, "split");
			await page.waitForSelector('[data-chat-probe="derived"]');
			await page.waitForSelector('[data-workflow-card="derived"] [title="Derived review session"]');
			await page.locator('::-p-text("Generating the source session summary…")').wait();
			expect(await cachedLayout(page, "root")).toBe(sourceLayout);
			expect(await cachedLayout(page, "derived")).toBeNull();
			expect(requests.find((entry) => entry.pathname.endsWith("/worktrees"))?.body).toMatchObject({
				branch: "feature/derived",
				baseRef: "refs/remotes/origin/main",
				worktreeName: "derived-checkout",
				title: "Derived review session",
				sourceId: "child",
				inheritContext: "compressed",
				inheritConfig: ["tools", "permissionMode"],
				model: "openai:manual-model",
				duties: [{ name: "Worktree reviewer", text: "Review the changed files" }],
			});
			summary = { status: "failed", failure: "timeout", canRetry: true, canSkip: true };
			await page
				.locator('::-p-text("The summary request timed out. The worktree is ready to use.")')
				.wait();
			await locate(page, "Retry summary").click();
			await page.locator('::-p-text("The summary was added to this session")').wait();
			const closeNotice = 'button[aria-label="Dismiss summary notice"]';
			await page.click(closeNotice);
			await page.waitForSelector(closeNotice, { hidden: true });
			const summaryReads = () =>
				requests.filter(({ pathname }) => pathname.endsWith("/derived/summary")).length;
			const afterClose = summaryReads();
			const assertNoticeHidden = async () => {
				await page.waitForSelector('[data-chat-probe="derived"]');
				await page.waitForNetworkIdle({ idleTime: 100 });
				expect(await page.$(closeNotice)).toBeNull();
				expect(summaryReads()).toBe(afterClose);
			};
			await page.click(`${rootRow} .mantine-NavLink-root`);
			await visibleView(page, "graph");
			if (!(await page.$(`${disclosure}[aria-expanded="true"]`))) await page.click(disclosure);
			const derived = '[data-workflow-child="derived"]';
			await waitForHitTarget(page, [derived]);
			await page.click(derived);
			await assertNoticeHidden();
			await page.reload();
			await assertNoticeHidden();
			expect(requests.filter((entry) => entry.pathname.endsWith("/worktrees"))).toHaveLength(1);
			expect(requests.some(({ pathname }) => pathname.endsWith("/summary/skip"))).toBe(false);
		}),
	25_000,
);

test(
	"流图改名复用会话标题，保存失败保留输入并同步外部更名",
	async () =>
		fixture(async (page) => {
			const card = '[data-workflow-card="child"]';
			const label = (title: string) => `${card} [title=${JSON.stringify(title)}]`;
			const side = '[data-workflow-child="child"]';
			const menuItem = (title: string) =>
				`xpath///*[@role="menuitem"][normalize-space(.)=${JSON.stringify(title)}]`;
			await page.waitForSelector(label(child.title));
			await page.click(disclosure);
			await page.waitForSelector(side, { visible: true });
			await page.click(`${card} button[aria-label="Actions for Worker session"]`);
			await page.locator(menuItem("Rename session")).click();
			const input = inputField("Session title");
			const value = async () => {
				const inputHandle = await page.waitForSelector(input);
				return inputHandle?.evaluate((node) => (node as HTMLInputElement).value);
			};
			expect(await value()).toBe(child.title);
			await locate(page, "Cancel", true).click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await page.click(card, { button: "right" });
			await page.click('[data-context-menu-item="rename"]');
			const renamed = "Renamed worker session";
			await page.locator(input).fill(renamed);
			failRename = true;
			await locate(page, "Save", true).click();
			await page.waitForSelector('[role="dialog"] [role="alert"]');
			expect(await value()).toBe(renamed);
			expect(await page.$(label(renamed))).toBeNull();
			failRename = false;
			await locate(page, "Save", true).click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await page.waitForSelector(label(renamed));
			await page.waitForFunction(
				(selector, title) => document.querySelector(selector)?.textContent?.includes(title),
				{},
				side,
				renamed,
			);
			expect(
				requests.filter(({ pathname }) => pathname === "/api/narrators/child/title").at(-1)?.body,
			).toEqual({ title: renamed });
			expect(await page.$(`${card} [title=${JSON.stringify(child.branch)}]`)).not.toBeNull();
			await page.click(`${card} button[aria-label="Open session: ${renamed}"]`);
			await visibleView(page, "split");
			await page.waitForSelector(
				'[data-workflow-session-pane] [data-narrator-header-layout] [title="Renamed worker session"]',
			);

			await clickView(page, "session");
			const external = "Title from the session page";
			const requestStart = requests.length;
			patchMember(child.id, { title: external, canRename: false });
			const frame = JSON.stringify({
				type: "title_updated",
				narratorId: child.id,
				title: external,
			});
			const deadline = Date.now() + 5_000;
			while (!server?.publish(titleTopic(child.id), frame)) {
				if (Date.now() >= deadline) throw new Error("流图未订阅会话标题事件");
				await Bun.sleep(20);
			}
			await page.waitForSelector(
				`[data-workflow-session-pane] [title=${JSON.stringify(external)}]`,
			);
			await page.waitForFunction(
				(selector, title) => document.querySelector(selector)?.textContent?.includes(title),
				{},
				side,
				external,
			);
			await clickView(page, "split");
			await page.waitForSelector(label(external));
			expect(
				requests
					.slice(requestStart)
					.filter(({ pathname }) => pathname === "/api/workflows/root")
					.map(({ search }) => search),
			).toEqual(["?snapshot=1"]);
			await page.click(`${card} button[aria-label="Actions for ${external}"]`);
			await page.waitForSelector(menuItem("Create worktree from this session"));
			expect(await page.$(menuItem("Rename session"))).toBeNull();
			await page.keyboard.press("Escape");
			await page.click(card, { button: "right" });
			await page.waitForSelector('[data-context-menu-item="worktree"]');
			expect(await page.$('[data-context-menu-item="rename"]')).toBeNull();
		}),
	25_000,
);

test(
	"Ctrl 拖动可即时切换吸附，在放大画布上仅保存最终对齐坐标",
	async () =>
		fixture(async (page) => {
			await page.waitForSelector('[data-workflow-direction="to"]');
			const pane = await page.$eval(".react-flow__pane", (element) => {
				const rect = element.getBoundingClientRect();
				return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
			});
			await page.mouse.move(pane.x, pane.y);
			await page.keyboard.down("Control");
			await page.mouse.wheel({ deltaY: -280 });
			await page.waitForFunction(() => {
				const viewport = document.querySelector<HTMLElement>(".react-flow__viewport");
				return viewport && new DOMMatrixReadOnly(viewport.style.transform).m11 > 1.3;
			});
			await page.keyboard.up("Control");
			const card = await cardPoint(page, "child");
			const yGuide = '[data-workflow-guide="y"]';
			await page.mouse.move(card.x, card.y);
			await page.mouse.down();
			await page.mouse.move(card.x - 24, card.y + 6, { steps: 6 });
			await waitForCardY(page, "child", root.y, false);
			await page.keyboard.down("Control");
			await page.waitForSelector(yGuide);
			await waitForCardY(page, "child", root.y, true);
			await page.keyboard.up("Control");
			await page.waitForFunction((selector) => !document.querySelector(selector), {}, yGuide);
			await waitForCardY(page, "child", root.y, false);
			await page.keyboard.down("Control");
			await page.waitForSelector(yGuide);
			await page.evaluate(() => window.dispatchEvent(new Event("blur")));
			await page.waitForFunction((selector) => !document.querySelector(selector), {}, yGuide);
			await waitForCardY(page, "child", root.y, false);
			await page.keyboard.up("Control");
			await page.keyboard.down("Control");
			await page.waitForSelector(yGuide);
			const shots = process.env.NF_WORKFLOW_SHOTS_DIR;
			if (shots)
				await page.screenshot({ path: join(shots, "workflow-guides.png") as `${string}.png` });
			expect(positionSaves()).toHaveLength(0);
			await Promise.all([nextPositionSave(page), page.mouse.up()]);
			await page.keyboard.up("Control");
			await page.waitForFunction((selector) => !document.querySelector(selector), {}, yGuide);
			await waitForCardY(page, "child", root.y, true);
			expect(positionSaves()).toEqual([
				{ kind: "positions", positions: [{ id: "child", x: expect.any(Number), y: root.y }] },
			]);
			const aligned = current.nodes.find((node) => node.id === "child");
			if (!aligned) throw new Error("缺少已保存的卡片");
			expect(aligned.x).toBeLessThan(child.x);
			await waitForCardY(page, "child", root.y, true, aligned.x);
			await page.focus('.react-flow__node[data-id="child"]');
			await page.keyboard.press("Enter");
			await Promise.all([nextPositionSave(page), page.keyboard.press("ArrowDown")]);
			expect(positionSaves()).toHaveLength(2);
			expect(current.nodes.find((node) => node.id === "child")).toMatchObject({
				x: aligned.x,
				y: root.y + 5,
			});
		}),
	20_000,
);

test("Ctrl 拖动不吸附到不可用、归档或画布外的卡片", async () => {
	const initial = graph();
	initial.nodes = [
		{ ...root, available: false },
		child,
		{ ...child, id: "offscreen", x: -1400, y: child.y },
	];
	initial.archived = [{ ...archived, x: root.x, y: root.y }];
	await fixture(async (page) => {
		await page.waitForSelector('[data-workflow-direction="to"]');
		const point = await cardPoint(page, "child");
		await page.mouse.move(point.x, point.y);
		await page.keyboard.down("Control");
		await page.mouse.wheel({ deltaY: -510 });
		await page.keyboard.up("Control");
		await page.waitForFunction(() => {
			const offscreen = document
				.querySelector('[data-workflow-card="offscreen"]')
				?.getBoundingClientRect();
			const flow = document.querySelector(".nf-workflow-flow")?.getBoundingClientRect();
			return offscreen && flow && offscreen.right < flow.left;
		});
		await page.mouse.move(point.x, point.y);
		await page.keyboard.down("Control");
		await page.mouse.down();
		await page.mouse.move(point.x - 24, point.y + 4, { steps: 6 });
		await waitForCardY(page, "child", root.y, false);
		expect(await page.$("[data-workflow-guide]")).toBeNull();
		expect(positionSaves()).toHaveLength(0);
		await Promise.all([nextPositionSave(page), page.mouse.up()]);
		await page.keyboard.up("Control");
		expect(positionSaves()).toHaveLength(1);
		expect(current.nodes.find((node) => node.id === "child")?.y).toBeGreaterThan(0);
	}, initial);
}, 20_000);
async function inspectWorkflowDirections(page: Page, vertical: boolean) {
	await page.waitForSelector('[data-workflow-direction="to"]', { visible: true });
	await page.waitForSelector('[data-workflow-direction="from"]', { visible: true });
	const rendered = await page.evaluate((vertical) => {
		const card = (id: string) =>
			document.querySelector<HTMLElement>(`[data-workflow-card="${id}"]`);
		const a = card("root");
		const b = card("child");
		const label = (id: string) =>
			document.querySelector<HTMLElement>(`[data-workflow-direction="${id}"]`);
		const first = label("to");
		const second = label("from");
		const path = (id: string) =>
			document.querySelector<SVGPathElement>(
				`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`,
			);
		const outgoing = path("to");
		const returning = path("from");
		if (!a || !b || !first || !second || !outgoing || !returning) return null;
		const r = first.getBoundingClientRect();
		const s = second.getBoundingClientRect();
		const ar = a.getBoundingClientRect();
		const br = b.getBoundingClientRect();
		const onSide = (path: SVGPathElement, rect: DOMRect, start: boolean, positive: boolean) => {
			const matrix = path.getScreenCTM();
			if (!matrix) return false;
			const point = path
				.getPointAtLength(start ? 0 : path.getTotalLength())
				.matrixTransform(matrix);
			return vertical
				? Math.abs(point.y - (positive ? rect.bottom : rect.top)) < 10
				: Math.abs(point.x - (positive ? rect.right : rect.left)) < 10;
		};
		const accessible = (label: HTMLElement, rect: DOMRect) =>
			document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === label;
		return {
			separate: r.right <= s.left || s.right <= r.left || r.bottom <= s.top || s.bottom <= r.top,
			reachable: accessible(first, r) && accessible(second, s),
			facing:
				onSide(outgoing, ar, true, true) &&
				onSide(outgoing, br, false, false) &&
				onSide(returning, br, true, false) &&
				onSide(returning, ar, false, true),
			style: [
				getComputedStyle(outgoing).strokeDasharray,
				getComputedStyle(returning).strokeDasharray,
			],
		};
	}, vertical);
	expect(rendered).toEqual({
		separate: true,
		reachable: true,
		facing: true,
		style: ["none", "5px, 4px"],
	});
}

test("上下错位时走上下端口，双向长标签可点击，深浅主题和分栏保持清晰", async () => {
	const initial = graph();
	const session = {
		...child,
		title: "same-title-and-branch",
		branch: "same-title-and-branch",
		x: 110,
		y: 190,
	};
	initial.nodes = [root, session];
	initial.types = [
		{ id: "done", name: "Deliver the finished report for review" },
		{ id: "answer", name: "Reply with the suggested follow-up" },
	];
	initial.edges = initial.edges.map((edge) =>
		edge.id === "from" ? { ...edge, typeId: "answer" } : edge,
	);
	await fixture(async (page) => {
		await visibleView(page, "graph");
		await inspectWorkflowDirections(page, true);
		const rootCard = '[data-workflow-card="root"]';
		const childCard = '[data-workflow-card="child"]';
		expect(
			await page.$(
				`${rootCard}[data-role="root"][data-current="true"] .nf-workflow-card-branch[title="main"]`,
			),
		).not.toBeNull();
		expect(await page.$(`${childCard} .nf-workflow-card-branch`)).toBeNull();
		const shots = process.env.NF_WORKFLOW_SHOTS_DIR;
		if (shots)
			await page.screenshot({ path: join(shots, "workflow-light.png") as `${string}.png` });
		for (const [id, prompt] of [
			["to", "Send the report"],
			["from", "Send an answer"],
		]) {
			await page.click(`[data-workflow-direction="${id}"]`);
			await page.waitForFunction(
				(expected) =>
					document.querySelector('[role="dialog"] fieldset')?.textContent?.includes(expected),
				{},
				prompt,
			);
			await page.keyboard.press("Escape");
			await page.waitForSelector('[role="dialog"]', { hidden: true });
		}
		const surface = () => page.$eval(rootCard, (card) => getComputedStyle(card).backgroundColor);
		const light = await surface();
		await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
		await page.waitForSelector('html[data-mantine-color-scheme="dark"] .react-flow.dark');
		await clickView(page, "split");
		await page.click('[aria-label="Reset graph view"]');
		await page.waitForFunction(() => {
			const flow = document.querySelector(".nf-workflow-flow")?.getBoundingClientRect();
			const cards = document.querySelectorAll("[data-workflow-card]");
			return (
				flow &&
				cards.length === 2 &&
				Array.from(cards).every((card) => {
					const rect = card.getBoundingClientRect();
					return rect.left > flow.left && rect.right < flow.right;
				})
			);
		});
		expect(await surface()).not.toBe(light);
		await inspectWorkflowDirections(page, true);
		if (shots)
			await page.screenshot({ path: join(shots, "workflow-dark-split.png") as `${string}.png` });
		const card = await cardPoint(page, "child");
		await page.mouse.click(card.x, card.y);
		await page.waitForSelector(`${childCard}[data-selected="true"][data-current="false"]`);
		expect(await page.$(`${rootCard}[data-current="true"][data-selected="false"]`)).not.toBeNull();
	}, initial);
}, 20_000);

test("连线绕开中间会话，拖走卡片时恢复原线", async () => {
	const initial = graph();
	initial.nodes = [
		root,
		{ ...child, x: 0, y: 390 },
		{ ...child, id: "obstacle", title: "Blocking session", x: 0, y: 160 },
	];
	await fixture(async (page) => {
		const waitForRoutes = (detoured: boolean) =>
			page.waitForFunction(
				(detoured) => {
					const root = document
						.querySelector('[data-workflow-card="root"]')
						?.getBoundingClientRect();
					const obstacle = document
						.querySelector('[data-workflow-card="obstacle"]')
						?.getBoundingClientRect();
					if (!root || !obstacle || obstacle.left < root.right !== detoured) return false;
					return ["to", "from"].every((id) => {
						const path = document.querySelector<SVGPathElement>(
							`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`,
						);
						const matrix = path?.getScreenCTM();
						if (!path || !matrix) return false;
						const length = path.getTotalLength();
						let exitsColumn = false;
						for (let distance = 0; distance < length; distance += 4) {
							const { x, y } = path.getPointAtLength(distance).matrixTransform(matrix);
							if (
								x > obstacle.left &&
								x < obstacle.right &&
								y > obstacle.top &&
								y < obstacle.bottom
							)
								return false;
							if (x < root.left - 2 || x > root.right + 2) exitsColumn = true;
						}
						return length > 0 && exitsColumn === detoured;
					});
				},
				{},
				detoured,
			);
		await waitForRoutes(true);
		await waitForHitTarget(page, [
			'[data-workflow-direction="to"]',
			'[data-workflow-direction="from"]',
		]);
		const point = await cardPoint(page, "obstacle");
		await page.mouse.move(point.x, point.y);
		await page.mouse.down();
		await page.mouse.move(point.x + 310, point.y, { steps: 8 });
		await waitForRoutes(false);
		expect(positionSaves()).toHaveLength(0);
		await Promise.all([nextPositionSave(page), page.mouse.up()]);
		await waitForRoutes(false);
		expect(positionSaves()).toHaveLength(1);
	}, initial);
}, 20_000);

function edgeSaves() {
	return requests
		.map(({ body }) => body as WorkflowGraphMutation | null)
		.filter((body) => body?.kind === "edges");
}

async function workflowOption(page: Page, field: string, label: string, query = label) {
	const selector = `${inputField(field)}[not(ancestor::*[@role='dialog' and @data-hidden])]`;
	const locator = page.locator(selector);
	await locator.click();
	await locator.fill(query);
	const list = await page.$eval(selector, (input) => input.getAttribute("aria-controls"));
	if (!list) throw new Error(`下拉列表未打开：${field}`);
	const option = await page.waitForSelector(
		`xpath///div[@id=${JSON.stringify(list)}]//*[@role="option"][normalize-space(.)=${JSON.stringify(label)}]`,
		{ visible: true },
	);
	if (!option) throw new Error(`找不到选项：${label}`);
	return option;
}

async function chooseWorkflowOption(page: Page, field: string, label: string, query = label) {
	await (await workflowOption(page, field, label, query)).click();
}

function switchFirstWorkflowRule(page: Page) {
	return page
		.locator(
			'xpath///*[@role="dialog"]//fieldset[1]//button[normalize-space(.)="Switch to the new delivery rules"]',
		)
		.click();
}
test("窄窗口的发送规则弹窗能选择目标并保存", async () => {
	const initial = graph();
	initial.nodes.push({ ...child, id: "reviewer", title: "Reviewer session", x: 580 });
	await fixture(async (page) => {
		await page.click(disclosure);
		const row = '[data-workflow-child="child"]';
		await waitForHitTarget(page, [row]);
		await page.click(row, { button: "right" });
		await page.locator('[data-context-menu-item="connect"]').click();
		await page.setViewport({ width: 440, height: 330 });
		await page.locator('::-p-text("Choose another session to edit the delivery rule")').wait();
		const option = await workflowOption(page, "Other session", "Reviewer session");
		expect(await option.evaluate((element) => !element.closest('[role="dialog"]'))).toBe(true);
		await option.click();
		await chooseWorkflowOption(page, "Send condition", "After a Git push");
		await chooseWorkflowOption(page, "Message content", "Send a conclusion");
		await page.locator("[data-workflow-save-rule]").click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(edgeSaves()[0]).toMatchObject({ firstId: "child", secondId: "reviewer" });
	}, initial);
}, 20_000);

test("只有一个可用目标时，打开配置就显示双向规则", async () => {
	await fixture(async (page) => {
		await page.click(disclosure);
		const row = '[data-workflow-child="child"]';
		await waitForHitTarget(page, [row]);
		await page.click(row, { button: "right" });
		await page.locator('[data-context-menu-item="connect"]').click();
		await page.waitForSelector('[role="dialog"] fieldset:nth-of-type(2)');
		expect(
			await page.$eval(inputField("Other session"), (input) => (input as HTMLInputElement).value),
		).toBe(root.title);
		expect(edgeSaves()).toHaveLength(0);
	});
}, 20_000);
test("向触发来源回传结论可搭配结束条件，保存后回显在原方向", async () => {
	await fixture(async (page) => {
		const direction = '[data-workflow-direction="to"]';
		const label = "Send a conclusion to the triggering session";
		await page.waitForSelector(direction);
		await page.click(direction);
		await switchFirstWorkflowRule(page);
		await chooseWorkflowOption(page, "Send condition", "After the session ends");
		await chooseWorkflowOption(page, "Message content", label);
		await page.locator('::-p-text("Without a trigger, nothing is sent.")').wait();
		await page.click("[data-workflow-save-rule]");
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(current.edges.find(({ id }) => id === "to")?.rule).toEqual({
			condition: { kind: "sessionEnded" },
			content: { kind: "conclusionToTrigger" },
		});
		expect(current.edges.find(({ id }) => id === "from")?.prompt).toBe("Send an answer");
		await page.locator(direction).click();
		await page.locator('::-p-text("Without a trigger, nothing is sent.")').wait();
		expect(
			await page.$eval(inputField("Message content"), (input) => (input as HTMLInputElement).value),
		).toBe(label);
		await chooseWorkflowOption(page, "Send condition", "Custom");
		await page.locator('::-p-text("triggerSource.id")').wait();
	});
}, 20_000);

test("发送条件和内容默认选择预设，支持自定义并只迁移当前方向", async () => {
	await fixture(async (page) => {
		await page.waitForSelector('[data-workflow-direction="to"]');
		await page.click('[data-workflow-direction="to"]');
		await switchFirstWorkflowRule(page);
		expect(await page.$('[role="dialog"] textarea')).toBeNull();
		await chooseWorkflowOption(page, "Send condition", "After a Git push");
		await chooseWorkflowOption(page, "Message content", "Custom");
		await page.locator('[role="dialog"] textarea').fill("只给出变更摘要和验证结果");
		await page
			.locator(
				'xpath///*[@role="dialog"]//*[@data-workflow-rule-field="content"]//button[normalize-space(.)="Save as global preset"][not(@disabled)]',
			)
			.click();
		await page.locator(inputField("Preset name")).fill("交接摘要");
		await page
			.locator(
				'xpath///div[.//label[normalize-space(.)="Preset name"] and ./button[normalize-space(.)="Save"]]/button[normalize-space(.)="Save"]',
			)
			.click();
		await page.locator('::-p-text("Preset saved")').wait();
		expect(presets).toMatchObject([
			{
				kind: "content",
				scope: "global",
				name: "交接摘要",
				value: { kind: "custom", text: "只给出变更摘要和验证结果" },
			},
		]);
		await page.waitForSelector(inputField("Preset name"), { hidden: true });
		await page.click("[data-workflow-save-rule]");
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(edgeSaves()).toHaveLength(1);
		expect(current.edges.find(({ id }) => id === "to")?.rule).toEqual({
			condition: { kind: "gitPushed" },
			content: { kind: "custom", text: "只给出变更摘要和验证结果" },
		});
		expect(current.edges.find(({ id }) => id === "from")?.prompt).toBe("Send an answer");
	});
}, 20_000);

test("侧栏子工作树可以用键盘排序、置顶并跨刷新保留", async () => {
	const initial = graph();
	initial.nodes.push({ ...child, id: "second", title: "Second worker", x: 300, y: 200 });
	await fixture(async (page) => {
		const expectOrder = (ids: string) =>
			page.waitForFunction(
				(expected) =>
					Array.from(document.querySelectorAll("[data-workflow-child]"), (node) =>
						node.getAttribute("data-workflow-child"),
					).join(",") === expected,
				{},
				ids,
			);
		await page.click(disclosure);
		await expectOrder("child,second");
		const firstHandle = '[aria-label="Reorder Worker session"]';
		const secondHandle = '[aria-label="Reorder Second worker"]';
		await waitForHitTarget(page, [firstHandle, secondHandle]);
		await page.focus(firstHandle);
		await page.keyboard.press("ArrowDown");
		await expectOrder("second,child");
		const centers = await page.$$eval(`${firstHandle},${secondHandle}`, (handles) =>
			handles.map((handle) => {
				const { x, y, width, height } = handle.getBoundingClientRect();
				return { x: x + width / 2, y: y + height / 2 };
			}),
		);
		await page.mouse.move(centers[1].x, centers[1].y);
		await page.mouse.down();
		await page.mouse.move(centers[0].x, centers[0].y, { steps: 8 });
		await page.mouse.up();
		await expectOrder("child,second");
		await page.focus(firstHandle);
		await page.keyboard.press("ArrowDown");
		await expectOrder("second,child");
		await page.click('[data-workflow-child="child"]', { button: "right" });
		await page.click('[data-context-menu-item="pin"]');
		await expectOrder("child,second");
		await page.reload();
		await page.waitForSelector(`${disclosure}[aria-expanded="false"]`);
		await page.click(disclosure);
		await page.waitForSelector('[data-workflow-child="child"][data-workflow-pinned="true"]');
		await expectOrder("child,second");
	}, initial);
}, 20_000);

const activeDialog = '[role="dialog"]:not([data-hidden])';
const dutyNameInput = inputField("Duty name");
const dutyDescriptionInput = `${activeDialog} textarea`;

async function fillDutyForm(page: Page, name: string, description: string) {
	await page.locator(dutyNameInput).fill(name);
	await page.locator(dutyDescriptionInput).fill(description);
}

const editPreset = (page: Page, name: string) =>
	page.locator(`button[aria-label="Edit global preset: ${name}"]`).click();

function routinesFixture(run: (page: Page) => Promise<void>) {
	return fixture(run, graph(), "routines");
}

test("套路按需读取全局预设，失败可重试，没有个人预设时显示两类空状态", async () => {
	await routinesFixture(async (page) => {
		presets = [
			{
				id: "shared",
				kind: "duty",
				scope: "workflow",
				name: "Team duty",
				value: "Private to workflow",
			},
		];
		failGlobalPresets = true;
		await locate(page, "Workflow presets").wait();
		expect(requests).toHaveLength(0);
		await locate(page, "Workflow presets").click();
		await locate(page, "Retry loading presets").wait();
		failGlobalPresets = false;
		await locate(page, "Retry loading presets").click();
		await page.locator('::-p-text("No global delivery presets yet.")').wait();
		await page.locator('::-p-text("No global duty presets yet.")').wait();
		expect(await page.$('[title="Team duty"]')).toBeNull();
		expect(requests.map(({ pathname }) => pathname)).toEqual(
			Array(2).fill("/api/workflows/presets/global"),
		);
	});
}, 20_000);

test("套路可取消和原地编辑三类工作流预设，限制字节数，刷新后回显", async () => {
	await routinesFixture(async (page) => {
		presets = [
			{
				id: "when",
				kind: "condition",
				scope: "global",
				name: "On request",
				value: { kind: "userRequested" },
			},
			{
				id: "what",
				kind: "content",
				scope: "global",
				name: "Report",
				value: { kind: "custom", text: "A brief report" },
			},
			{ id: "task", kind: "duty", scope: "global", name: "Review", value: "Check code" },
		];
		const save = async () => {
			await locate(page, "Save", true).click();
			await page.waitForSelector(activeDialog, { hidden: true });
		};
		await locate(page, "Workflow presets").click();
		await editPreset(page, "On request");
		await page.locator(inputField("Preset name")).fill("Discarded");
		await chooseWorkflowOption(page, "Send condition", "After a Git push");
		await locate(page, "Cancel", true).click();
		await page.waitForSelector(activeDialog, { hidden: true });
		expect(requests.filter(({ body }) => body)).toHaveLength(0);
		await editPreset(page, "On request");
		await page.waitForSelector(inputField("Send condition"));
		expect(
			await page.$eval(inputField("Send condition"), (input) => (input as HTMLInputElement).value),
		).toBe("When the user requests it");
		await chooseWorkflowOption(page, "Send condition", "Custom");
		await page.locator(`${activeDialog} textarea`).fill("测".repeat(700));
		await page.locator('::-p-text("The text exceeds the length limit.")').wait();
		expect(
			await locate(page, "Save", true)
				.map((button) => button.hasAttribute("disabled"))
				.wait(),
		).toBe(true);
		await page.locator(`${activeDialog} textarea`).fill("When tests pass");
		await page.locator(inputField("Preset name")).fill("Tests passed");
		await save();
		await editPreset(page, "Report");
		await page.waitForSelector(`${activeDialog} textarea`);
		expect(await page.$eval(`${activeDialog} textarea`, (area) => area.value)).toBe(
			"A brief report",
		);
		await chooseWorkflowOption(
			page,
			"Message content",
			"Send a conclusion to the triggering session",
		);
		await save();
		await editPreset(page, "Review");
		await fillDutyForm(page, "QA", "Run tests");
		await save();
		expect(presets).toEqual([
			{
				id: "when",
				kind: "condition",
				scope: "global",
				name: "Tests passed",
				value: { kind: "custom", text: "When tests pass" },
			},
			{
				id: "what",
				kind: "content",
				scope: "global",
				name: "Report",
				value: { kind: "conclusionToTrigger" },
			},
			{ id: "task", kind: "duty", scope: "global", name: "QA", value: "Run tests" },
		]);
		expect(requests.filter(({ body }) => body).map(({ pathname }) => pathname)).toEqual(
			["when", "what", "task"].map((id) => `/api/workflows/presets/global/${id}`),
		);
		await page.reload();
		await locate(page, "Workflow presets").click();
		await page.locator('::-p-text("Send a conclusion to the triggering session")').wait();
		await page.locator('::-p-text("Run tests")').wait();
		await editPreset(page, "Tests passed");
		await page.waitForSelector(`${activeDialog} textarea`);
		expect(await page.$eval(`${activeDialog} textarea`, (area) => area.value)).toBe(
			"When tests pass",
		);
	});
}, 20_000);

test("连线中修改全局发送预设，冲突保留输入，现有配置及草稿直到重新选择才改变", async () => {
	await fixture(async (page) => {
		const original = {
			id: "when",
			kind: "condition",
			scope: "global",
			name: "Trigger",
			value: { kind: "gitPushed" },
		} as const;
		presets = [
			original,
			{
				id: "what",
				kind: "content",
				scope: "global",
				name: "Report",
				value: { kind: "conclusion" },
			},
			{
				id: "local",
				kind: "condition",
				scope: "workflow",
				name: "Local rule",
				value: { kind: "sessionEnded" },
			},
			{ id: "task", kind: "duty", scope: "global", name: "Review", value: "Check code" },
		];
		const before = structuredClone(current.edges);
		await page.locator('[data-workflow-direction="to"]').click();
		await switchFirstWorkflowRule(page);
		await chooseWorkflowOption(page, "Send condition", "Trigger");
		await chooseWorkflowOption(page, "Message content", "Custom");
		await page.locator(`${activeDialog} textarea`).fill("Unpublished draft");
		await locate(page, "Edit global presets", true).click();
		const option = await workflowOption(page, "Global delivery preset", "Trigger", "");
		expect(
			await page.$$eval(`${activeDialog} [role="option"]`, (items) =>
				items.map((item) => item.textContent?.trim()),
			),
		).toEqual(["Trigger", "Report"]);
		await option.click();
		await page.locator(inputField("Preset name")).fill("Rename");
		await chooseWorkflowOption(page, "Send condition", "Custom");
		await page.locator(`${activeDialog} textarea`).fill("Changed condition");
		presets[0] = { ...original, value: { kind: "custom", text: "Newer condition" } };
		await locate(page, "Save", true).click();
		await page.locator('::-p-text("This preset changed in another window.")').wait();
		expect(await page.$eval(`${activeDialog} textarea`, (area) => area.value)).toBe(
			"Changed condition",
		);
		await locate(page, "Load latest preset", true).click();
		await page.waitForFunction(
			(dialog) =>
				document.querySelector<HTMLTextAreaElement>(`${dialog} textarea`)?.value ===
				"Newer condition",
			{},
			activeDialog,
		);
		await page.locator(inputField("Preset name")).fill("New trigger");
		await page.locator(`${activeDialog} textarea`).fill("Changed condition");
		await locate(page, "Save", true).click();
		await page.waitForSelector(`${activeDialog} [data-workflow-save-rule]`);
		expect(current.edges).toEqual(before);
		expect(edgeSaves()).toHaveLength(0);
		expect(
			await page.$eval(inputField("Send condition"), (input) => (input as HTMLInputElement).value),
		).toBe("After a Git push");
		expect(await page.$eval(`${activeDialog} textarea`, (area) => area.value)).toBe(
			"Unpublished draft",
		);
		await chooseWorkflowOption(page, "Send condition", "New trigger");
		await page.locator("[data-workflow-save-rule]").click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(current.edges.find(({ id }) => id === "to")?.rule).toEqual({
			condition: { kind: "custom", text: "Changed condition" },
			content: { kind: "custom", text: "Unpublished draft" },
		});
	});
}, 20_000);

test("全局发送内容改名改值后仍可编辑旧的自定义草稿，取消连线不撤销预设", async () => {
	await fixture(async (page) => {
		const original = {
			id: "message",
			kind: "content",
			scope: "global",
			name: "Report",
			value: { kind: "custom", text: "Previous" },
		} as const;
		presets = [original];
		await page.locator('[data-workflow-direction="to"]').click();
		await switchFirstWorkflowRule(page);
		await chooseWorkflowOption(page, "Message content", "Report");
		await locate(page, "Edit global presets", true).click();
		await chooseWorkflowOption(page, "Global delivery preset", "Report");
		await page.locator(inputField("Preset name")).fill("New report");
		await page.locator(`${activeDialog} textarea`).fill("Updated");
		await locate(page, "Save", true).click();
		await page.waitForSelector(`${activeDialog} [data-workflow-save-rule]`);
		const draft = `${activeDialog} [data-workflow-rule-field="content"] textarea`;
		await page.waitForSelector(draft);
		expect(await page.$eval(draft, (area) => area.value)).toBe("Previous");
		await page.locator(draft).fill("Updated");
		await page.locator(draft).fill("Updated manually");
		await locate(page, "Cancel", true).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(edgeSaves()).toHaveLength(0);
		expect(presets).toEqual([
			{ ...original, name: "New report", value: { kind: "custom", text: "Updated" } },
		]);
	});
}, 20_000);

test("侧栏职责设置可多选工作流和全局职责", async () => {
	await fixture(async (page) => {
		presets = [
			{
				id: "review",
				name: "Explicit review",
				kind: "duty",
				scope: "workflow",
				value: "Only review changes",
			},
			{
				id: "test",
				name: "Testing guide",
				kind: "duty",
				scope: "global",
				value: "Run targeted tests",
			},
		];
		await page.click(disclosure);
		await waitForHitTarget(page, ['[data-workflow-child="child"]']);
		await page.waitForSelector('[data-workflow-child="child"]', { visible: true });
		await page.click('[data-workflow-child="child"]', { button: "right" });
		await page.waitForSelector('[data-context-menu-item="duties"]');
		for (const action of ["worktree", "connect", "rename", "archive", "pin"])
			expect(await page.$(`[data-context-menu-item="${action}"]`)).not.toBeNull();
		await page.click('[data-context-menu-item="duties"]');
		await chooseWorkflowOption(page, "Add a preset duty", "Explicit review");
		await chooseWorkflowOption(page, "Add a preset duty", "Testing guide");
		for (const name of ["Explicit review", "Testing guide"]) {
			await page.waitForSelector(`${activeDialog} li [title="${name}"]`);
		}
		expect(await page.$(dutyNameInput)).toBeNull();
		await locate(page, "Save", true).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(duties).toEqual({
			revision: 1,
			duties: [
				{ name: "Explicit review", text: "Only review changes" },
				{ name: "Testing guide", text: "Run targeted tests" },
			],
		});
	});
}, 20_000);

async function openGraphDutySettings(page: Page) {
	await page.waitForSelector('[data-workflow-card="child"]');
	const point = await cardPoint(page, "child");
	await page.mouse.click(point.x, point.y, { button: "right" });
	await page.locator('[data-context-menu-item="duties"]').click();
}

test("会话职责已满也能打开全局预设，未保存时显示空状态", async () => {
	await fixture(async (page) => {
		duties = {
			revision: 0,
			duties: Array.from({ length: WORKFLOW_LIMITS.duties }, (_, index) => ({
				name: `Duty ${index + 1}`,
				text: "Existing duty",
			})),
		};
		await openGraphDutySettings(page);
		await locate(page, "Edit global presets", true).click();
		await page.locator('::-p-text("No global duty presets yet.")').wait();
		await page.keyboard.press("Escape");
		await page.waitForSelector(`${activeDialog} li [title="Duty 1"]`);
		expect(await page.$$(`${activeDialog} li`)).toHaveLength(WORKFLOW_LIMITS.duties);
	});
}, 20_000);

test("可编辑个人全局职责预设，过期时保留输入，更新不改会话职责", async () => {
	await fixture(async (page) => {
		const original = { name: "Testing guide", text: "Run tests" };
		const newer = { ...original, text: "Run the smoke tests first" };
		const updated = { name: "Release checklist", text: "Run release checks" };
		const personal = { id: "personal", kind: "duty", scope: "global" } as const;
		presets = [
			{ ...personal, name: original.name, value: original.text },
			{ id: "shared", kind: "duty", scope: "workflow", name: "Team duty", value: "Shared text" },
			{
				id: "delivery",
				kind: "content",
				scope: "global",
				name: "Reply",
				value: { kind: "conclusion" },
			},
		];
		const previousDuties = { revision: 0, duties: [original] };
		duties = previousDuties;
		await openGraphDutySettings(page);
		await locate(page, "Edit global presets", true).click();
		const option = await workflowOption(page, "Global duty preset", original.name, "");
		expect(
			await page.$$eval(`${activeDialog} [role="option"]`, (items) =>
				items.map((item) => item.textContent?.trim()),
			),
		).toEqual([original.name]);
		await option.click();
		await page.waitForSelector(dutyDescriptionInput);
		expect(await page.$eval(dutyDescriptionInput, (area) => area.value)).toBe(original.text);

		presets[0] = { ...personal, name: newer.name, value: newer.text };
		await fillDutyForm(page, updated.name, updated.text);
		await locate(page, "Save", true).click();
		await page.locator('::-p-text("This preset changed in another window.")').wait();
		expect(await page.$eval(dutyDescriptionInput, (area) => area.value)).toBe(updated.text);
		await locate(page, "Load latest preset", true).click();
		await page.waitForFunction(
			(dialog, expected) =>
				document.querySelector<HTMLTextAreaElement>(`${dialog} textarea`)?.value === expected,
			{},
			activeDialog,
			newer.text,
		);
		await fillDutyForm(page, updated.name, updated.text);
		await locate(page, "Save", true).click();
		await page.waitForSelector(dutyNameInput, { hidden: true });
		expect(presets[0]).toEqual({ ...personal, name: updated.name, value: updated.text });
		expect(duties).toEqual(previousDuties);
		await chooseWorkflowOption(page, "Add a preset duty", updated.name);
		await page.waitForSelector(`${activeDialog} li [title="${updated.name}"]`);
		await locate(page, "Save", true).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(duties).toEqual({ revision: 1, duties: [original, updated] });
	});
}, 20_000);

test("职责通过独立弹窗新增和编辑，条目可删除且确认前不写入会话", async () => {
	await fixture(async (page) => {
		const original = { name: "Obsolete duty", text: "Old instructions" };
		duties = { revision: 0, duties: [original] };
		await page.waitForSelector('[data-workflow-card="child"]');
		const card = await cardPoint(page, "child");
		await page.mouse.click(card.x, card.y, { button: "right" });
		await page.locator('[data-context-menu-item="duties"]').click();
		await page.waitForSelector(`${activeDialog} li [title="Obsolete duty"]`);
		expect(await page.$(dutyNameInput)).toBeNull();
		const add = () => locate(page, "Add a custom duty", true).click();
		await add();
		await fillDutyForm(page, "Discarded duty", "Not confirmed");
		expect(await page.$$('[role="dialog"][data-hidden] li')).toHaveLength(1);
		await page.keyboard.press("Escape");
		await page.waitForSelector(dutyNameInput, { hidden: true });
		await page.waitForSelector(`${activeDialog} li [title="Obsolete duty"]`);
		expect(await page.$$(`${activeDialog} li`)).toHaveLength(1);

		await add();
		await page.waitForSelector(dutyNameInput);
		expect(await page.$eval(dutyNameInput, (input) => (input as HTMLInputElement).value)).toBe("");
		await fillDutyForm(page, "Review scope", "Review the change");
		await locate(page, "Add", true).click();
		await page.waitForSelector(`${activeDialog} li [title="Review scope"]`);
		await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 1);
		await page.click('button[aria-label="Edit duty: Review scope"]');
		await page.waitForSelector(dutyNameInput);
		expect(await page.$eval(dutyNameInput, (input) => (input as HTMLInputElement).value)).toBe(
			"Review scope",
		);
		expect(await page.$eval(dutyDescriptionInput, (area) => area.value)).toBe("Review the change");
		await fillDutyForm(page, "Release reviewer", "Check release notes");
		await locate(page, "Save", true).click();
		await page.waitForSelector(`${activeDialog} li [title="Release reviewer"]`);
		await page.click('button[aria-label="Delete duty: Obsolete duty"]');
		await page.waitForSelector(`${activeDialog} li [title="Obsolete duty"]`, { hidden: true });
		expect(duties).toEqual({ revision: 0, duties: [original] });
		await locate(page, "Save", true).click();
		await page.waitForSelector('[role="dialog"]', { hidden: true });
		expect(duties).toEqual({
			revision: 1,
			duties: [{ name: "Release reviewer", text: "Check release notes" }],
		});
	});
}, 20_000);
