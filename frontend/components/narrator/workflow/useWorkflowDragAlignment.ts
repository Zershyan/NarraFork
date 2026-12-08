import {
	type NodeChange,
	type NodePositionChange,
	type OnNodeDrag,
	useStoreApi,
} from "@xyflow/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type WorkflowPosition, workflowPosition } from "../../../lib/workflow-ui";
import type { CanvasCard, CanvasDirection } from "./WorkflowCanvasElements";
import {
	alignWorkflowBounds,
	intersectsWorkflowViewport,
	type WorkflowCardRect,
	type WorkflowGuide,
	workflowBounds,
	workflowCardRect,
} from "./workflow-geometry";

type Drag = {
	initial: ReadonlyMap<string, WorkflowPosition>;
	raw: Map<string, WorkflowPosition>;
	ctrl: boolean;
	blurred: boolean;
	moved: boolean;
};

type Preview = { positions: ReadonlyMap<string, WorkflowPosition>; guides: WorkflowGuide[] };

export function useWorkflowDragAlignment(
	writable: boolean,
	commit: (changes: NodePositionChange[]) => void,
) {
	const store = useStoreApi<CanvasCard, CanvasDirection>();
	const current = useRef<Drag | null>(null);
	const [preview, setPreview] = useState<Preview | null>(null);
	const project = useCallback(
		(drag: Drag): Preview => {
			if (!drag.ctrl) return { positions: new Map(drag.raw), guides: [] };
			const {
				nodes,
				nodeLookup,
				transform: [viewX, viewY, zoom],
				width,
				height,
			} = store.getState();
			const viewport = {
				x: -viewX / zoom,
				y: -viewY / zoom,
				width: width / zoom,
				height: height / zoom,
			};
			const moving: WorkflowCardRect[] = [];
			const neighbors: WorkflowCardRect[] = [];
			for (const node of nodes) {
				const raw = drag.raw.get(node.id);
				if (
					!raw &&
					(!node.data.member.available || node.data.member.status === "archived" || node.hidden)
				)
					continue;
				const rect = workflowCardRect(nodeLookup.get(node.id) ?? node, raw);
				if (raw) moving.push(rect);
				else if (intersectsWorkflowViewport(rect, viewport)) neighbors.push(rect);
			}
			const bounds = workflowBounds(moving);
			if (!bounds) return { positions: new Map(drag.raw), guides: [] };
			const { offset, guides } = alignWorkflowBounds(bounds, neighbors, zoom);
			return {
				positions: new Map(
					Array.from(drag.raw, ([id, point]) => [
						id,
						{ x: point.x + offset.x, y: point.y + offset.y },
					]),
				),
				guides,
			};
		},
		[store],
	);

	useEffect(() => {
		if (!writable) {
			current.current = null;
			setPreview(null);
			return;
		}
		const setCtrl = (ctrl: boolean, blurred: boolean) => {
			const drag = current.current;
			if (!drag) return;
			drag.blurred = blurred;
			if (drag.ctrl === ctrl) return;
			drag.ctrl = ctrl;
			if (drag.moved) setPreview(project(drag));
		};
		const onControl = (event: KeyboardEvent) => {
			if (event.key === "Control") setCtrl(event.ctrlKey, false);
		};
		const onBlur = () => setCtrl(false, true);
		window.addEventListener("keydown", onControl, true);
		window.addEventListener("keyup", onControl, true);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("keydown", onControl, true);
			window.removeEventListener("keyup", onControl, true);
			window.removeEventListener("blur", onBlur);
		};
	}, [project, writable]);

	const start: OnNodeDrag<CanvasCard> = (event, node, nodes) => {
		if (!writable) return;
		const initial = new Map(
			(nodes.length ? nodes : [node]).map(({ id, position }) => [id, workflowPosition(position)]),
		);
		current.current = {
			initial,
			raw: new Map(initial),
			ctrl: event.ctrlKey === true,
			blurred: false,
			moved: false,
		};
		setPreview(null);
	};

	const trackModifier: OnNodeDrag<CanvasCard> = (event) => {
		const drag = current.current;
		const ctrl = event.ctrlKey === true;
		if (!drag || drag.blurred || drag.ctrl === ctrl) return;
		drag.ctrl = ctrl;
		if (drag.moved) setPreview(project(drag));
	};

	const onChanges = (changes: NodeChange<CanvasCard>[]) => {
		const drag = current.current;
		const standalone: NodePositionChange[] = [];
		let changed = false;
		for (const change of changes) {
			if (change.type !== "position" || !change.position) continue;
			if (drag?.raw.has(change.id)) {
				drag.raw.set(change.id, workflowPosition(change.position));
				drag.moved = true;
				changed = changed || !!change.dragging;
			} else if (!change.dragging && !drag) {
				standalone.push(change);
			}
		}
		if (drag && changed) setPreview(project(drag));
		return standalone;
	};

	const stop: OnNodeDrag<CanvasCard> = (event) => {
		const drag = current.current;
		current.current = null;
		setPreview(null);
		if (!writable || !drag?.moved) return;
		// React Flow 先发结束坐标，再触发停止事件；只有这里保存本次拖拽。
		if (event.type === "touchcancel") return;
		drag.ctrl = !drag.blurred && event.ctrlKey === true;
		const changes: NodePositionChange[] = [];
		for (const [id, position] of project(drag).positions) {
			const old = drag.initial.get(id);
			if (old?.x !== position.x || old?.y !== position.y)
				changes.push({ type: "position", id, position, dragging: false });
		}
		if (changes.length) commit(changes);
	};

	return { preview: writable ? preview : null, start, onChanges, trackModifier, stop };
}
