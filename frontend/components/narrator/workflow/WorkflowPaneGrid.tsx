import { useElementSize } from "@mantine/hooks";
import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject,
	useCallback,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	WORKFLOW_SPLIT_GUTTER,
	type WorkflowSplitAxis,
	workflowSplitBounds,
} from "../../../lib/workflow-ui";
import "./workflow-pane-grid.css";

type GridSplit = {
	axis: WorkflowSplitAxis;
	ratio: number;
	swapped: boolean;
	gestureKey: string;
	onRatio: (ratio: number) => void;
};

export function WorkflowPaneGrid({
	graph,
	session,
	split,
}: {
	graph: ReactNode;
	session: ReactNode;
	split?: GridSplit;
}) {
	const { t } = useTranslation("narrators");
	const primaryId = useId();
	const secondaryId = useId();
	const { ref: measureGrid, width, height } = useElementSize();
	const gridRef = useRef<HTMLDivElement>(null);
	const isSplit = !!split;
	const setGrid = useCallback(
		(node: HTMLDivElement | null) => {
			gridRef.current = node;
			measureGrid(isSplit ? node : null);
		},
		[isSplit, measureGrid],
	);
	const span = split?.axis === "rows" ? height : width;
	const bounds =
		split && workflowSplitBounds(split.axis, Math.max(0, span - WORKFLOW_SPLIT_GUTTER));
	const ratio =
		split && bounds ? Math.min(bounds.max, Math.max(bounds.min, split.ratio)) : undefined;
	return (
		<div
			ref={setGrid}
			className="nf-workflow-pane-grid"
			data-workflow-split={split?.axis}
			data-workflow-swapped={split?.swapped}
			style={
				split &&
				({
					"--nf-workflow-split-ratio": ratio,
					"--nf-workflow-split-gutter": `${WORKFLOW_SPLIT_GUTTER}px`,
				} as CSSProperties)
			}
		>
			{graph != null && (
				<section
					className="nf-workflow-graph-pane"
					id={primaryId}
					data-workflow-graph-pane
					aria-label={t("workflow.view.graph")}
				>
					{graph}
				</section>
			)}
			{split && bounds && ratio !== undefined && (
				<WorkflowSplitDivider
					key={split.gestureKey}
					gridRef={gridRef}
					split={split}
					span={span - WORKFLOW_SPLIT_GUTTER}
					bounds={bounds}
					ratio={ratio}
					controls={split.swapped ? secondaryId : primaryId}
				/>
			)}
			{session != null && (
				<section
					id={secondaryId}
					className="nf-workflow-session-pane"
					data-workflow-session-pane
					aria-label={t("workflow.view.session")}
				>
					{session}
				</section>
			)}
		</div>
	);
}

function WorkflowSplitDivider({
	gridRef,
	split,
	span,
	bounds,
	ratio,
	controls,
}: {
	gridRef: RefObject<HTMLDivElement | null>;
	split: GridSplit;
	span: number;
	bounds: ReturnType<typeof workflowSplitBounds>;
	ratio: number;
	controls: string;
}) {
	const { t } = useTranslation("narrators");
	useLayoutEffect(() => {
		const grid = gridRef.current;
		return () => {
			if (grid) clearSplitPreview(grid);
		};
	}, [gridRef]);
	const [preview, setPreview] = useState<number | null>(null);
	const dragging = useRef<{ id: number; offset: number; startRatio: number; next: number } | null>(
		null,
	);
	const columns = split.axis === "columns";
	const clamp = (ratio: number, { min, max } = bounds) => Math.min(max, Math.max(min, ratio));
	const label = t(split.swapped ? "workflow.view.session" : "workflow.view.graph");
	const coordinate = (event: PointerEvent) => (columns ? event.clientX : event.clientY);
	const extent = () => {
		const rect = gridRef.current?.getBoundingClientRect();
		return (
			rect && {
				start: columns ? rect.left : rect.top,
				span: (columns ? rect.width : rect.height) - WORKFLOW_SPLIT_GUTTER,
			}
		);
	};
	const finish = (divider: HTMLDivElement, pointerId: number, commit: boolean) => {
		const drag = dragging.current;
		if (!drag || drag.id !== pointerId) return;
		dragging.current = null;
		if (gridRef.current) clearSplitPreview(gridRef.current);
		setPreview(null);
		if (divider.hasPointerCapture(pointerId)) divider.releasePointerCapture(pointerId);
		if (commit && Math.abs(drag.next - drag.startRatio) > 0.0001) split.onRatio(drag.next);
	};
	const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key === "Escape" && dragging.current) {
			event.preventDefault();
			finish(event.currentTarget, dragging.current.id, false);
			return;
		}
		if (span <= 0 || dragging.current) return;
		const step = (event.shiftKey ? 48 : 16) / span;
		const next =
			event.key === "Home"
				? bounds.min
				: event.key === "End"
					? bounds.max
					: event.key === (columns ? "ArrowLeft" : "ArrowUp")
						? ratio - step
						: event.key === (columns ? "ArrowRight" : "ArrowDown")
							? ratio + step
							: null;
		if (next === null) return;
		event.preventDefault();
		const adjusted = clamp(next);
		if (adjusted !== ratio) split.onRatio(adjusted);
	};
	return (
		// biome-ignore lint/a11y/useSemanticElements: 这是可调整面板的交互式分隔线。
		<div
			className="nf-workflow-split-divider"
			role="separator"
			tabIndex={0}
			aria-label={t("workflow.splitLayout.resize", { pane: label })}
			aria-controls={controls}
			aria-orientation={columns ? "vertical" : "horizontal"}
			aria-valuemin={Math.round(bounds.min * 100)}
			aria-valuemax={Math.round(bounds.max * 100)}
			aria-valuenow={Math.round(clamp(preview ?? ratio) * 100)}
			onPointerDown={(event) => {
				if (event.button !== 0 || !event.isPrimary || dragging.current) return;
				const size = extent();
				if (!size || size.span <= 0) return;
				event.preventDefault();
				event.currentTarget.focus({ preventScroll: true });
				event.currentTarget.setPointerCapture(event.pointerId);
				const startRatio = clamp(split.ratio, workflowSplitBounds(split.axis, size.span));
				dragging.current = {
					id: event.pointerId,
					offset: coordinate(event) - size.start - size.span * startRatio,
					startRatio,
					next: startRatio,
				};
				if (gridRef.current) gridRef.current.dataset.workflowResizing = "";
			}}
			onPointerMove={(event) => {
				const drag = dragging.current;
				if (!drag || drag.id !== event.pointerId) return;
				const size = extent();
				if (!size || size.span <= 0) return;
				drag.next = clamp(
					(coordinate(event) - size.start - drag.offset) / size.span,
					workflowSplitBounds(split.axis, size.span),
				);
				gridRef.current?.style.setProperty("--nf-workflow-split-preview", String(drag.next));
				setPreview(drag.next);
			}}
			onPointerUp={(event) => finish(event.currentTarget, event.pointerId, true)}
			onPointerCancel={(event) => finish(event.currentTarget, event.pointerId, false)}
			onLostPointerCapture={(event) => finish(event.currentTarget, event.pointerId, false)}
			onKeyDown={keyDown}
		/>
	);
}

function clearSplitPreview(grid: HTMLDivElement) {
	grid.style.removeProperty("--nf-workflow-split-preview");
	delete grid.dataset.workflowResizing;
}
