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
