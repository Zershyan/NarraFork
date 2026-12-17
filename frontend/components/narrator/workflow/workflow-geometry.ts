import { WORKFLOW_LIMITS } from "@shared/workflow";
import type { WorkflowPosition } from "../../../lib/workflow-ui";

export type WorkflowRect = WorkflowPosition & { width: number; height: number };
export type WorkflowCardRect = WorkflowRect & { id: string };
export type WorkflowSide = "left" | "right" | "top" | "bottom";
type Axis = keyof WorkflowPosition;

type CardGeometry = {
	id: string;
	position: WorkflowPosition;
	measured?: Partial<Pick<WorkflowRect, "width" | "height">>;
};

export const WORKFLOW_CARD_WIDTH = 248;
export const WORKFLOW_CARD_HEIGHT = 76;

export function workflowCardRect(node: CardGeometry, position = node.position): WorkflowCardRect {
	return {
		id: node.id,
		...position,
		width: node.measured?.width || WORKFLOW_CARD_WIDTH,
		height: node.measured?.height || WORKFLOW_CARD_HEIGHT,
	};
}

export function workflowLinkPorts(source: WorkflowCardRect, target: WorkflowCardRect) {
	const dx = target.x + target.width / 2 - (source.x + source.width / 2);
	const dy = target.y + target.height / 2 - (source.y + source.height / 2);
	const xGap = Math.abs(dx) - (source.width + target.width) / 2;
	const yGap = Math.abs(dy) - (source.height + target.height) / 2;
	const vertical = xGap >= 0 || yGap >= 0 ? yGap > xGap : Math.abs(dy) > Math.abs(dx);
	const delta = vertical ? dy : dx;
	const forward = delta === 0 ? source.id < target.id : delta > 0;
	const [from, to]: readonly [WorkflowSide, WorkflowSide] = vertical
		? forward
			? ["bottom", "top"]
			: ["top", "bottom"]
		: forward
			? ["right", "left"]
			: ["left", "right"];
	// 上下端口的正向线在左侧，左右端口的正向线在上方；错开折点以减少线路交叉。
	const bendsTowardOtherLane = (vertical ? dx : dy) * (forward ? 1 : -1) > 0;
	return { from, to, forward, stepPosition: bendsTowardOtherLane ? 0.64 : 0.36 };
}

export const WORKFLOW_LINK_RADIUS = 8;

type RoutingBox = { left: number; right: number; top: number; bottom: number };
type DirectionLane = -1 | 0 | 1;
type LinkRouting = {
	source: WorkflowPosition;
	target: WorkflowPosition;
	from: WorkflowSide;
	sourceId: string;
	targetId: string;
	offset: number;
	stepPosition: number;
	lane: DirectionLane;
};

type RouteStep = {
	key: number;
	col: number;
	row: number;
	axis: Axis;
	cost: number;
	remaining: number;
	previous?: RouteStep;
};

const bendCost = 20;
const routeSearchLimit = 224;
const maxSideDetour = WORKFLOW_CARD_WIDTH * 2;
const routeClearance = 16;
const narrowClearance = 3;
const laneSpacing = 10;

function crossesBox(a: WorkflowPosition, b: WorkflowPosition, box: RoutingBox, padding = 0) {
	return (
		Math.min(a.x, b.x) < box.right + padding &&
		Math.max(a.x, b.x) > box.left - padding &&
		Math.min(a.y, b.y) < box.bottom + padding &&
		Math.max(a.y, b.y) > box.top - padding
	);
}

function routeScoreOrder(a: RouteStep, b: RouteStep) {
	return a.cost + a.remaining - (b.cost + b.remaining) || a.remaining - b.remaining;
}

function addRouteStep(queue: RouteStep[], step: RouteStep) {
	let lo = 0;
	let hi = queue.length;
	while (lo < hi) {
		const middle = (lo + hi) >>> 1;
		if (routeScoreOrder(queue[middle], step) > 0) lo = middle + 1;
		else hi = middle;
	}
	queue.splice(lo, 0, step);
}

function sortedTracks(values: number[]) {
	return [...new Set(values)].sort((a, b) => a - b);
}

function findLinkRoute(
	source: WorkflowPosition,
	target: WorkflowPosition,
	lead: number,
	boxes: readonly RoutingBox[],
	lane: DirectionLane,
) {
	const entry = { x: source.x + lead, y: source.y };
	const exit = { x: target.x - lead, y: target.y };
	const blocks = (a: WorkflowPosition, b: WorkflowPosition) =>
		boxes.some((box) => crossesBox(a, b, box));
	if (blocks(source, entry) || blocks(exit, target)) return;

	// 只在卡片边缘形成的通道搜索，步数封顶，避免拥挤画布在拖动时卡住。
	const xs = [entry.x, exit.x];
	const ys = [entry.y, exit.y];
	const low = Math.min(entry.y, exit.y) - maxSideDetour;
	const high = Math.max(entry.y, exit.y) + maxSideDetour;
	for (const { left, right, top, bottom } of boxes) {
		if (left > entry.x && left < exit.x) xs.push(left);
		if (right > entry.x && right < exit.x) xs.push(right);
		if (top > low && top < high) ys.push(top);
		if (bottom > low && bottom < high) ys.push(bottom);
	}
	const columns = sortedTracks(xs);
	const rows = sortedTracks(ys);
	const startRow = rows.indexOf(entry.y);
	const endRow = rows.indexOf(exit.y);
	const endCol = columns.length - 1;
	const keyFor = (col: number, row: number, axis: Axis) =>
		(col * rows.length + row) * 2 + Number(axis === "y");
	const start: RouteStep = {
		key: keyFor(0, startRow, "x"),
		col: 0,
		row: startRow,
		axis: "x",
		cost: 0,
		remaining: exit.x - entry.x + Math.abs(exit.y - entry.y),
	};
	const best = new Map([[start.key, start]]);
	const frontier = [start];
	const side = lane > 0 ? 1 : -1;
	const moves = [
		[1, 0],
		[0, side],
		[0, -side],
		[-1, 0],
	] as const;
	for (let visited = 0; visited < routeSearchLimit; visited++) {
		const step = frontier.pop();
		if (!step) return;
		if (best.get(step.key) !== step) continue;
		if (step.col === endCol && step.row === endRow) {
			const points = [target];
			let axis: Axis = "x";
			for (let part: RouteStep | undefined = step; part; part = part.previous) {
				if (part.axis !== axis) points.push({ x: columns[part.col], y: rows[part.row] });
				axis = part.axis;
			}
			points.push(source);
			return points.reverse();
		}
		const a = { x: columns[step.col], y: rows[step.row] };
		for (const [dx, dy] of moves) {
			const col = step.col + dx;
			const row = step.row + dy;
			if (col < 0 || col > endCol || row < 0 || row >= rows.length) continue;
			const axis = dx ? "x" : "y";
			const key = keyFor(col, row, axis);
			const b = { x: columns[col], y: rows[row] };
			const cost =
				step.cost +
				Math.abs(a[axis] - b[axis]) +
				(axis === step.axis ? 0 : bendCost) +
				(axis === "y" && col === endCol && row === endRow ? bendCost : 0);
			if (cost >= (best.get(key)?.cost ?? Infinity) || blocks(a, b)) continue;
			const next: RouteStep = {
				key,
				col,
				row,
				axis,
				cost,
				previous: step,
				remaining: exit.x - b.x + Math.abs(exit.y - b.y),
			};
			best.set(key, next);
			addRouteStep(frontier, next);
		}
	}
}

function roundLinkPath(points: readonly WorkflowPosition[], radius: number) {
	let path = `M${points[0].x},${points[0].y}`;
	for (let i = 1; i < points.length - 1; i++) {
		const a = points[i - 1];
		const b = points[i];
		const c = points[i + 1];
		const cut = Math.min(
			radius,
			(Math.abs(a.x - b.x) + Math.abs(a.y - b.y)) / 2,
			(Math.abs(c.x - b.x) + Math.abs(c.y - b.y)) / 2,
		);
		const before = `${b.x + Math.sign(a.x - b.x) * cut},${b.y + Math.sign(a.y - b.y) * cut}`;
		const after = `${b.x + Math.sign(c.x - b.x) * cut},${b.y + Math.sign(c.y - b.y) * cut}`;
		path += `L${before}Q${b.x},${b.y} ${after}`;
	}
	const last = points[points.length - 1];
	return `${path}L${last.x},${last.y}`;
}

export function workflowLinkDetour(
	link: LinkRouting,
	cards: ReadonlyMap<string, WorkflowCardRect>,
) {
	if (cards.size <= 2) return;
	const { from, offset, stepPosition, lane } = link;
	const vertical = from === "top" || from === "bottom";
	const sign = from === "top" || from === "left" ? -1 : 1;
	// x 始终沿出发端口方向，y 始终向画布右侧或下方。
	const project = ({ x, y }: WorkflowPosition) =>
		vertical ? { x: y * sign, y: x } : { x: x * sign, y };
	const unproject = ({ x, y }: WorkflowPosition) =>
		vertical ? { x: y, y: x * sign } : { x: x * sign, y };
	const source = project(link.source);
	const target = project(link.target);
	const span = target.x - source.x;
	if (span <= 0) return;
	const bend = source.x + offset + (span - 2 * offset) * stepPosition;
	const a = { x: bend, y: source.y };
	const b = { x: bend, y: target.y };
	const range = maxSideDetour + routeClearance + laneSpacing;
	const low = Math.min(source.y, target.y) - range;
	const high = Math.max(source.y, target.y) + range;
	const boxes: RoutingBox[] = [];
	for (const card of cards.values()) {
		if (card.id === link.sourceId || card.id === link.targetId) continue;
		const start = project(card);
		const end = project({ x: card.x + card.width, y: card.y + card.height });
		const left = Math.min(start.x, end.x);
		const right = Math.max(start.x, end.x);
		if (right <= source.x - routeClearance || left >= target.x + routeClearance) continue;
		if (end.y <= low || start.y >= high) continue;
		boxes.push({ left, right, top: start.y, bottom: end.y });
	}
	const blocked = boxes.some(
		(box) =>
			crossesBox(source, a, box, WORKFLOW_LINK_RADIUS) ||
			crossesBox(a, b, box, WORKFLOW_LINK_RADIUS) ||
			crossesBox(b, target, box, WORKFLOW_LINK_RADIUS),
	);
	if (!blocked) return;

	for (const [padding, laneGap, lead] of [
		[routeClearance, laneSpacing, offset],
		[narrowClearance, 0, Math.min(4, offset)],
	]) {
		const padded = boxes.map((box) => ({
			left: box.left - padding,
			right: box.right + padding,
			top: box.top - padding - (lane < 0 ? laneGap : 0),
			bottom: box.bottom + padding + (lane > 0 ? laneGap : 0),
		}));
		const points = findLinkRoute(source, target, lead, padded, lane);
		if (!points) continue;
		let label = source;
		let labelSpan = 0;
		for (let i = 1; i < points.length; i++) {
			const length = Math.abs(points[i].x - points[i - 1].x);
			if (length <= labelSpan) continue;
			labelSpan = length;
			label = { x: (points[i].x + points[i - 1].x) / 2, y: points[i].y };
		}
		return {
			path: roundLinkPath(points.map(unproject), Math.min(WORKFLOW_LINK_RADIUS, padding)),
			label: unproject(label),
			labelSpan,
		};
	}
}

export function workflowBounds(rects: readonly WorkflowRect[]): WorkflowRect | undefined {
	let left = Infinity;
	let top = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	for (const rect of rects) {
		left = Math.min(left, rect.x);
		top = Math.min(top, rect.y);
		right = Math.max(right, rect.x + rect.width);
		bottom = Math.max(bottom, rect.y + rect.height);
	}
	if (rects.length) return { x: left, y: top, width: right - left, height: bottom - top };
}

export function intersectsWorkflowViewport(rect: WorkflowRect, viewport: WorkflowRect): boolean {
	return (
		rect.x < viewport.x + viewport.width &&
		rect.x + rect.width > viewport.x &&
		rect.y < viewport.y + viewport.height &&
		rect.y + rect.height > viewport.y
	);
}

export type WorkflowGuide = { axis: Axis; at: number; from: number; to: number };

const SNAP_PX = 8;
const NEIGHBOR_PX = 264;
const anchors = [0, 0.5, 1];
const axisSize = { x: "width", y: "height" } as const;

function closestAlignment(
	axis: Axis,
	moving: WorkflowRect,
	targets: readonly WorkflowCardRect[],
	zoom: number,
) {
	const cross = axis === "x" ? "y" : "x";
	const size = axisSize[axis];
	const crossSize = axisSize[cross];
	const movingEnd = moving[cross] + moving[crossSize];
	let best:
		| { target: WorkflowCardRect; delta: number; distance: number; gap: number; anchor: number }
		| undefined;
	for (const target of targets) {
		const gap = Math.max(
			0,
			target[cross] - movingEnd,
			moving[cross] - target[cross] - target[crossSize],
		);
		if (gap * zoom > NEIGHBOR_PX) continue;
		for (const anchor of anchors) {
			const delta = target[axis] - moving[axis] + (target[size] - moving[size]) * anchor;
			const distance = Math.abs(delta);
			if (distance * zoom > SNAP_PX) continue;
			const shifted = moving[axis] + Math.round(delta);
			if (
				shifted < -WORKFLOW_LIMITS.coordinate ||
				shifted + moving[size] > WORKFLOW_LIMITS.coordinate
			)
				continue;
			if (
				!best ||
				distance < best.distance ||
				(distance === best.distance &&
					(gap < best.gap ||
						(gap === best.gap &&
							(anchor < best.anchor || (anchor === best.anchor && target.id < best.target.id)))))
			) {
				best = { target, delta, distance, gap, anchor };
			}
		}
	}
	return best;
}

export function alignWorkflowBounds(
	moving: WorkflowRect,
	targets: readonly WorkflowCardRect[],
	zoom: number,
) {
	const x = closestAlignment("x", moving, targets, zoom);
	const y = closestAlignment("y", moving, targets, zoom);
	const offset = { x: Math.round(x?.delta ?? 0) || 0, y: Math.round(y?.delta ?? 0) || 0 };
	const guides: WorkflowGuide[] = [];
	if (x) {
		guides.push({
			axis: "x",
			at: x.target.x + x.target.width * x.anchor,
			from: Math.min(moving.y + offset.y, x.target.y),
			to: Math.max(moving.y + offset.y + moving.height, x.target.y + x.target.height),
		});
	}
	if (y) {
		guides.push({
			axis: "y",
			at: y.target.y + y.target.height * y.anchor,
			from: Math.min(moving.x + offset.x, y.target.x),
			to: Math.max(moving.x + offset.x + moving.width, y.target.x + y.target.width),
		});
	}
	return { offset, guides };
}
