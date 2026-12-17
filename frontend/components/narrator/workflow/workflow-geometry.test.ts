import { expect, test } from "bun:test";
import { WORKFLOW_LIMITS } from "@shared/workflow";
import {
	alignWorkflowBounds,
	intersectsWorkflowViewport,
	workflowBounds,
	workflowCardRect,
	workflowLinkDetour,
	workflowLinkPorts,
} from "./workflow-geometry";

const card = (id: string, x: number, y: number, width = 248, height = 76) =>
	workflowCardRect({ id, position: { x, y }, measured: { width, height } });

test("实测边距决定斜排和横排端口，反向使用相对端口", () => {
	const source = card("source", 0, 0);
	const below = card("below", 155, 132, 210, 90);
	const right = card("right", 330, 24);
	expect(workflowLinkPorts(source, below)).toMatchObject({
		from: "bottom",
		to: "top",
		forward: true,
	});
	expect(workflowLinkPorts(below, source)).toMatchObject({
		from: "top",
		to: "bottom",
		forward: false,
	});
	expect(workflowLinkPorts(source, right)).toMatchObject({
		from: "right",
		to: "left",
		forward: true,
	});
	expect(workflowLinkPorts(right, source)).toMatchObject({
		from: "left",
		to: "right",
		forward: false,
	});
});

const horizontalLink = {
	sourceId: "source",
	targetId: "target",
	source: { x: 100, y: 40 },
	target: { x: 580, y: 40 },
	from: "right" as const,
	offset: 14,
	stepPosition: 0.5,
	lane: 0 as const,
};

const routingCards = (...obstacles: ReturnType<typeof card>[]) =>
	new Map(
		[card("source", 0, 2, 100), card("target", 580, 2), ...obstacles].map((rect) => [
			rect.id,
			rect,
		]),
	);

test("只有原折线附近的非端点卡片才触发绕行", () => {
	expect(
		workflowLinkDetour(horizontalLink, routingCards(card("elsewhere", 210, 125))),
	).toBeUndefined();
	const detour = workflowLinkDetour(horizontalLink, routingCards(card("between", 210, 2)));
	expect(detour?.path).toStartWith("M100,40");
	expect(detour?.path).toEndWith("L580,40");
	expect(Math.abs((detour?.label.y ?? 40) - 40)).toBeGreaterThan(38);
});

test("可在错落的障碍间换边通过，不局限于单侧绕路", () => {
	const detour = workflowLinkDetour(
		horizontalLink,
		routingCards(card("above", 175, -600, 130, 720), card("below", 365, 0, 130, 620)),
	);
	expect(detour?.path.match(/Q/g)?.length).toBeGreaterThanOrEqual(6);
});

test("卡片很近时缩小让距；端口被盖住或附近无路线时保留原线", () => {
	expect(
		workflowLinkDetour(horizontalLink, routingCards(card("narrow", 111, -10, 180, 100))),
	).toBeDefined();
	expect(
		workflowLinkDetour(horizontalLink, routingCards(card("covers-port", 90, 0, 180, 100))),
	).toBeUndefined();
	expect(
		workflowLinkDetour(horizontalLink, routingCards(card("wall", 180, -700, 130, 1500))),
	).toBeUndefined();
});

test("中心与边缘分别选择各轴最近的同类锚点", () => {
	const moving = card("moving", 0, 0, 100, 60);
	const below = card("below", -18, 150, 140, 60);
	const right = card("right", 180, 23, 100, 40);
	expect(alignWorkflowBounds(moving, [below, right], 1)).toEqual({
		offset: { x: 2, y: 3 },
		guides: [
			{ axis: "x", at: 52, from: 3, to: 210 },
			{ axis: "y", at: 63, from: 2, to: 280 },
		],
	});
	expect(alignWorkflowBounds(moving, [card("cross-anchor", 96, 150, 100, 60)], 1).guides).toEqual(
		[],
	);
});

test("按缩放换算吸附距离，不跨远处吸附，也不把卡片推过画布限制", () => {
	const moving = card("moving", 0, 0);
	const near = card("near", 6, 180);
	const far = card("far", 0, 700);
	expect(alignWorkflowBounds(moving, [near, far], 0.75).offset).toEqual({ x: 6, y: 0 });
	expect(alignWorkflowBounds(moving, [near, far], 2).guides).toEqual([]);
	const limit = WORKFLOW_LIMITS.coordinate;
	const atEdge = card("moving", limit - 250, 0);
	const beyond = card("beyond", limit - 246, 150, 248);
	expect(alignWorkflowBounds(atEdge, [beyond], 1).guides).toEqual([]);
});

test("按组计算包围盒并使用稳定顺序选择参考卡", () => {
	const first = card("first", 0, 100, 96, 40);
	const second = card("second", 116, 100, 96, 40);
	const bounds = workflowBounds([first, second]);
	expect(bounds).toEqual({ x: 0, y: 100, width: 212, height: 40 });
	if (!bounds) throw new Error("未计算组边界");
	const candidates = [card("z", 4, 0, 212, 40), card("a", -4, 0, 212, 40)];
	const result = alignWorkflowBounds(bounds, candidates, 1);
	expect(result.offset).toEqual({ x: -4, y: 0 });
	expect(alignWorkflowBounds(bounds, [...candidates].reverse(), 1)).toEqual(result);
	const viewport = { x: 0, y: 0, width: 300, height: 200 };
	expect(intersectsWorkflowViewport(candidates[1], viewport)).toBe(true);
	expect(intersectsWorkflowViewport(card("outside", 300, 0), viewport)).toBe(false);
});
