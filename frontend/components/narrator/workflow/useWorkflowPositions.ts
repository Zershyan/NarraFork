import { WORKFLOW_LIMITS } from "@shared/workflow";
import type { Node, NodeChange } from "@xyflow/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { type WorkflowPosition, workflowPosition } from "../../../lib/workflow-ui";

const KEYBOARD_SAVE_DELAY = 180;

export function useWorkflowPositions<NodeType extends Node>(
	rootId: string,
	scope: RecentTabsScope,
) {
	const { mutateAsync } = useWorkflowAction(rootId, scope);
	const local = useRef(new Map<string, WorkflowPosition>());
	const dirty = useRef(new Map<string, WorkflowPosition>());
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const busy = useRef(false);
	const active = useRef(false);
	const [save, setSave] = useState<{ error: unknown; version: number }>({
		error: null,
		version: 0,
	});
	const flush = useCallback(
		async function flushPositions() {
			if (timer.current) {
				clearTimeout(timer.current);
				timer.current = null;
			}
			if (busy.current || !dirty.current.size) return;
			busy.current = true;
			const changes = Array.from(dirty.current).slice(0, WORKFLOW_LIMITS.members);
			for (const [id] of changes) dirty.current.delete(id);
			let error: unknown = null;
			try {
				await mutateAsync({
					kind: "patch",
					input: {
						kind: "positions",
						positions: changes.map(([id, position]) => ({ id, ...position })),
					},
				});
			} catch (cause) {
				error = cause;
			} finally {
				for (const [id, position] of changes)
					if (local.current.get(id) === position) local.current.delete(id);
				busy.current = false;
				if (active.current) setSave((prev) => ({ error, version: prev.version + 1 }));
				if (dirty.current.size) void flushPositions();
			}
		},
		[mutateAsync],
	);

	useEffect(() => {
		active.current = true;
		return () => {
			active.current = false;
			void flush();
		};
	}, [flush]);

	const onPositionChanges = useCallback(
		(changes: NodeChange<NodeType>[]) => {
			for (const change of changes) {
				if (change.type !== "position" || !change.position) continue;
				const position = workflowPosition(change.position);
				local.current.set(change.id, position);
				if (!change.dragging) dirty.current.set(change.id, position);
			}
			if (!dirty.current.size || busy.current) return;
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => void flush(), KEYBOARD_SAVE_DELAY);
		},
		[flush],
	);

	return { local, onPositionChanges, flush, save };
}
