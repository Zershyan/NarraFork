import { WORKFLOW_LIMITS } from "@shared/workflow";
import type { NodePositionChange } from "@xyflow/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { type WorkflowPosition, workflowPosition } from "../../../lib/workflow-ui";

const KEYBOARD_SAVE_DELAY = 180;

export function useWorkflowPositions(rootId: string, scope: RecentTabsScope) {
	const { mutateAsync } = useWorkflowAction(rootId, scope);
	const [local, setLocal] = useState<ReadonlyMap<string, WorkflowPosition>>(() => new Map());
	const dirty = useRef(new Map<string, WorkflowPosition>());
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const busy = useRef(false);
	const active = useRef(false);
	const [error, setError] = useState<unknown>(null);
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
			let failure: unknown = null;
			try {
				await mutateAsync({
					kind: "patch",
					input: {
						kind: "positions",
						positions: changes.map(([id, position]) => ({ id, ...position })),
					},
				});
			} catch (cause) {
				failure = cause;
			} finally {
				busy.current = false;
				if (active.current) {
					setLocal((current) => {
						const next = new Map(current);
						for (const [id, position] of changes) {
							if (next.get(id) === position) next.delete(id);
						}
						return next;
					});
					setError(() => failure);
				}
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
		(changes: NodePositionChange[]) => {
			const pending = new Map<string, WorkflowPosition>();
			for (const change of changes) {
				if (!change.position || change.dragging) continue;
				pending.set(change.id, workflowPosition(change.position));
			}
			if (!pending.size) return;
			for (const [id, position] of pending) dirty.current.set(id, position);
			setLocal((current) => new Map([...current, ...pending]));
			if (busy.current) return;
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => void flush(), KEYBOARD_SAVE_DELAY);
		},
		[flush],
	);

	return { local, onPositionChanges, flush, error };
}
