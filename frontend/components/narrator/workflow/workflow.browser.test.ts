import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	WorkflowCreateInput,
	WorkflowGraph,
	WorkflowGraphMutation,
	WorkflowNode,
	WorkflowSummaryState,
	WorkflowWorktreeInput,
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
};
const archived: WorkflowNode = { ...child, id: "old", title: "Old worker", status: "archived" };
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
const requests: { pathname: string; body: unknown }[] = [];
const locate = (page: Page, text: string, dialog = false) =>
	page.locator(
		`xpath///${dialog ? "*[@role='dialog']//" : ""}button[normalize-space(.)=${JSON.stringify(text)}]`,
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
		async fetch(request) {
			const url = new URL(request.url);
			const { pathname } = url;
			if (pathname.startsWith("/narrators/"))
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
			if (pathname.startsWith("/api/workflows")) {
				const body: unknown = request.body && (await request.json());
				requests.push({ pathname, body });
				if (pathname.endsWith("/summary/retry")) {
					summary = { status: "succeeded", failure: null, canRetry: false, canSkip: false };
					return Response.json({ summary });
				}
				if (pathname.endsWith("/summary")) return Response.json({ summary });
				if (pathname.endsWith("/worktrees") && request.method === "POST") {
					const input = body as WorkflowWorktreeInput;
					current = {
						...current,
						revision: current.revision + 1,
						nodes: [
							...current.nodes,
							{ ...child, id: "derived", title: input.branch, branch: input.branch, x: 600 },
						],
					};
					summary = { status: "running", failure: null, canRetry: false, canSkip: true };
					return Response.json({ ...current, createdId: "derived" });
				}
				if (pathname.endsWith("/navigation"))
					return Response.json({
						roots: [
							{
								id: root.id,
								canWrite: true,
								children: current.nodes
									.filter((node) => node.id !== root.id)
									.map(({ id, title, status }) => ({ id, title, status })),
							},
							{ id: emptyRoot.id, canWrite: true, children: [] },
						],
					});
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
						current = {
							...current,
							revision: current.revision + 1,
							edges: input.directions.map((edge) => ({
								id: edge.fromId === child.id ? "from" : "to",
								revision: 2,
								...edge,
							})),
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

async function fixture<T>(run: (page: Page) => Promise<T>) {
	if (!browser || !server) throw new Error("Missing workflow fixture");
	current = graph();
	summary = null;
	requests.length = 0;
	const context = await browser.createBrowserContext();
	const page = await context.newPage();
	const errors: unknown[] = [];
	page.on("pageerror", (error) => errors.push(error));
	page.setDefaultTimeout(5000);
	await page.setViewport({ width: 1100, height: 740 });
	try {
		await page.goto(`${server.url}narrators/root`);
		const result = await run(page);
		expect(errors).toEqual([]);
		return result;
	} catch (cause) {
		if (errors.length) throw new AggregateError(errors, "Workflow fixture raised a browser error");
		const visible = await page.evaluate(() => document.body.innerText.slice(0, 500));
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
			await page.click('[data-context-menu-item="archive-workflow-child"]');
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
			expect(new URL(page.url()).searchParams.get("workflowView")).toBe("split");
			expect(await page.$eval(".fixture-main", (el) => el.getAttribute("data-header-drags"))).toBe(
				"0",
			);
			await page.setViewport({ width: 780, height: 740 });
			await page.waitForSelector('[data-workflow-view-control="compact"]');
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
test(
	"graph and split modes retain the viewport, edit individual directions, and guard archived deletion",
	async () =>
		fixture(async (page) => {
			await visibleView(page, "graph");
			await clickView(page, "session");
			expect(await page.$(".react-flow")).toBeNull();
			await clickView(page, "graph");
			await page.waitForSelector('[data-workflow-direction="from"]', { visible: true });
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
	"card drag persists once, and connecting handles edits a direction with a newly created type",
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
			await page.mouse.move(card.x - 20, card.y + 55, { steps: 6 });
			expect(
				requests.some((entry) => (entry.body as { kind?: string } | null)?.kind === "positions"),
			).toBe(false);
			await Promise.all([
				page.waitForResponse(
					(res) => res.request().postData()?.includes('"kind":"positions"') === true,
				),
				page.mouse.up(),
			]);
			expect(
				requests.filter((entry) => (entry.body as { kind?: string } | null)?.kind === "positions"),
			).toHaveLength(1);
			const source = await center('[data-workflow-card="root"] [data-handleid="out-right"]');
			const target = await center('[data-workflow-card="child"] [data-handleid="in-left"]');
			await page.mouse.move(source.x, source.y);
			await page.mouse.down();
			await page.mouse.move(target.x, target.y, { steps: 9 });
			await page.mouse.up();
			await page.waitForSelector('[role="dialog"]');
			await locate(page, "Add type", true).click();
			await page
				.locator('xpath///input[@id=//label[normalize-space(text())="Type name"]/@for]')
				.fill("Reviewed");
			await page.keyboard.press("Enter");
			await page.waitForSelector('[role="dialog"] input[value="Reviewed"]');
			await locate(page, "Save", true).click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			const saved = requests.find(
				(entry) => (entry.body as { kind?: string } | null)?.kind === "edges",
			)?.body;
			expect(saved).toMatchObject({
				expectedRevision: 2,
				directions: [
					{ fromId: "root", typeId: "new-type" },
					{ fromId: "child", typeId: null },
				],
			});
		}),
	25_000,
);

test(
	"a derived worktree shows the inherited model, restores the manual choice, and retries its summary in the new session",
	async () =>
		fixture(async (page) => {
			await visibleView(page, "graph");
			const layoutKey = `narrafork_workflow_view:${JSON.stringify(["fixture-user", "root"])}`;
			await page.evaluate((key) => localStorage.setItem(key, "graph"), layoutKey);
			const field = (label: string) =>
				`xpath///input[@id=//label[normalize-space(text())=${JSON.stringify(label)}]/@for]`;
			const inherit = () =>
				page.locator('xpath///label[normalize-space(.)="Inherit model settings"]').click();
			const modelField = field("Model");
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
			await inherit();
			expect(await model()).toEqual({ value: root.model, disabled: true });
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
			await page.locator(field("New branch name")).fill("feature/derived");
			await page.locator(modelField).click();
			await page
				.locator('xpath///*[@role="option"][normalize-space(.)="Manual fixture model"]')
				.click();
			await inherit();
			expect(await model()).toEqual({ value: child.model, disabled: true });
			await inherit();
			expect(await model()).toEqual({ value: "Manual fixture model", disabled: false });
			await page.locator(field("Conversation context")).click();
			await page.locator('xpath///*[@role="option"][normalize-space(.)="Summary"]').click();
			await locate(page, "New worktree", true).click();
			await page.waitForSelector('[role="dialog"]', { hidden: true });
			await visibleView(page, "split");
			await page.waitForSelector('[data-chat-probe="derived"]');
			await page.locator('::-p-text("Generating the source session summary…")').wait();
			expect(await page.evaluate((key) => localStorage.getItem(key), layoutKey)).toBe("graph");
			expect(requests.find((entry) => entry.pathname.endsWith("/worktrees"))?.body).toMatchObject({
				branch: "feature/derived",
				sourceId: "child",
				inheritContext: "compressed",
				inheritModel: false,
				model: "openai:manual-model",
			});
			summary = { status: "failed", failure: "timeout", canRetry: true, canSkip: true };
			await page
				.locator('::-p-text("The summary request timed out. The worktree is ready to use.")')
				.wait();
			await locate(page, "Retry summary").click();
			await page.locator('::-p-text("The summary was added to this session")').wait();
			expect(requests.filter((entry) => entry.pathname.endsWith("/worktrees"))).toHaveLength(1);
		}),
	25_000,
);
