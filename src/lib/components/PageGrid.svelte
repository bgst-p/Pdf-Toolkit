<script lang="ts">
	import { SOURCE_BADGE_STYLES, type PdfPageItem } from '../types/pdf';

	interface Props {
		pages: PdfPageItem[];
		disabled?: boolean;
		onreorder: (fromIndex: number, toIndex: number) => void;
		onrotate: (pageId: string, delta: number) => void;
		ontoggleSelect: (pageId: string) => void;
		onremove: (pageId: string) => void;
	}

	let {
		pages,
		disabled = false,
		onreorder,
		onrotate,
		ontoggleSelect,
		onremove
	}: Props = $props();

	let draggedIndex = $state<number | null>(null);
	let dragOverIndex = $state<number | null>(null);

	function getBadgeClass(colorIndex: number): string {
		return SOURCE_BADGE_STYLES[colorIndex % SOURCE_BADGE_STYLES.length];
	}

	function formatRotation(rotationDelta: number): string {
		return `${((rotationDelta % 360) + 360) % 360}°`;
	}

	function handleDragStart(e: DragEvent, index: number) {
		if (disabled) {
			e.preventDefault();
			return;
		}
		draggedIndex = index;
		if (e.dataTransfer) {
			e.dataTransfer.effectAllowed = 'move';
			e.dataTransfer.setData('text/plain', String(index));
		}
	}

	function handleDragOver(e: DragEvent, index: number) {
		if (disabled || draggedIndex === null) return;
		e.preventDefault();
		if (e.dataTransfer) {
			e.dataTransfer.dropEffect = 'move';
		}
		if (dragOverIndex !== index) {
			dragOverIndex = index;
		}
	}

	function handleDragLeave(index: number) {
		if (dragOverIndex === index) {
			dragOverIndex = null;
		}
	}

	function handleDrop(e: DragEvent, targetIndex: number) {
		if (disabled) return;
		e.preventDefault();

		const rawData = e.dataTransfer?.getData('text/plain') ?? '';
		const parsedFromData = rawData === '' ? NaN : Number(rawData);
		const fromIndex = draggedIndex ?? parsedFromData;

		draggedIndex = null;
		dragOverIndex = null;

		if (
			Number.isNaN(fromIndex) ||
			fromIndex === targetIndex ||
			fromIndex < 0 ||
			fromIndex >= pages.length
		) {
			return;
		}

		onreorder(fromIndex, targetIndex);
	}

	function handleDragEnd() {
		draggedIndex = null;
		dragOverIndex = null;
	}
</script>

<div
	role="list"
	aria-label="PDF pages grid"
	class="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
>
	{#each pages as pageItem, index (pageItem.id)}
		<div
			role="listitem"
			draggable={!disabled}
			ondragstart={(e) => handleDragStart(e, index)}
			ondragover={(e) => handleDragOver(e, index)}
			ondragleave={() => handleDragLeave(index)}
			ondrop={(e) => handleDrop(e, index)}
			ondragend={handleDragEnd}
			class="group relative flex flex-col overflow-hidden rounded-xl border bg-white shadow-sm transition select-none {disabled
				? 'cursor-default opacity-80'
				: 'cursor-grab active:cursor-grabbing'} {dragOverIndex === index && draggedIndex !== index
				? 'scale-[1.02] border-indigo-500 ring-2 ring-indigo-500/40'
				: pageItem.selected
					? 'border-indigo-500 ring-2 ring-indigo-500/25'
					: 'border-slate-200 hover:border-slate-300 hover:shadow-md'} {draggedIndex === index
				? 'opacity-40'
				: ''}"
		>
			<!-- Top bar: position badge, selection checkbox, and remove button -->
			<div class="flex items-center justify-between gap-1 border-b border-slate-100 px-2 py-1.5">
				<div class="flex items-center gap-1.5">
					<input
						type="checkbox"
						checked={pageItem.selected}
						{disabled}
						aria-label={`Select page ${index + 1}`}
						onchange={() => ontoggleSelect(pageItem.id)}
						class="h-3.5 w-3.5 cursor-pointer rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 disabled:cursor-not-allowed"
					/>
					<span class="text-[11px] font-bold text-slate-700 tabular-nums">
						#{index + 1}
					</span>
					{#if pageItem.rotationDelta !== 0}
						<span
							class="rounded bg-indigo-50 px-1 py-0.5 text-[10px] font-semibold text-indigo-600 tabular-nums"
						>
							{formatRotation(pageItem.rotationDelta)}
						</span>
					{/if}
				</div>

				<button
					type="button"
					{disabled}
					title="Remove page"
					aria-label={`Remove page ${index + 1}`}
					onclick={() => onremove(pageItem.id)}
					class="flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40"
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						class="h-3.5 w-3.5"
						aria-hidden="true"
					>
						<path d="M18 6 6 18" />
						<path d="m6 6 12 12" />
					</svg>
				</button>
			</div>

			<!-- Thumbnail preview area (click to toggle selection) -->
			<button
				type="button"
				{disabled}
				onclick={() => ontoggleSelect(pageItem.id)}
				class="relative flex aspect-square w-full items-center justify-center overflow-hidden bg-slate-100/70 p-3 focus:ring-2 focus:ring-indigo-500/40 focus:outline-none focus:ring-inset"
				aria-label={`Toggle selection for page ${index + 1} from ${pageItem.sourceName}`}
			>
				{#if pageItem.thumbnailStatus === 'ready' && pageItem.thumbnailUrl}
					<img
						src={pageItem.thumbnailUrl}
						alt={pageItem.kind === 'image'
							? pageItem.sourceName
							: `Page ${pageItem.sourcePageIndex + 1} of ${pageItem.sourceName}`}
						draggable="false"
						style="transform: rotate({pageItem.rotationDelta}deg);"
						class="max-h-full max-w-full rounded-sm border border-slate-200/80 bg-white object-contain shadow-xs transition-transform duration-200"
					/>
				{:else if pageItem.thumbnailStatus === 'error'}
					<div class="flex flex-col items-center gap-1 text-center text-slate-400">
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="1.75"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="h-6 w-6 text-amber-500"
							aria-hidden="true"
						>
							<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
							<path d="M12 9v4" />
							<path d="M12 17h.01" />
						</svg>
						<span class="text-[11px] font-medium">Preview unavailable</span>
					</div>
				{:else}
					<div class="flex flex-col items-center gap-2 text-slate-400">
						<div
							class="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600"
						></div>
						<span class="text-[11px]">Rendering...</span>
					</div>
				{/if}
			</button>

			<!-- Source file metadata -->
			<div class="border-t border-slate-100 px-2 py-1.5">
				<span
					title={pageItem.kind === 'image'
						? `${pageItem.sourceName} (image)`
						: `${pageItem.sourceName} (original page ${pageItem.sourcePageIndex + 1})`}
					class="inline-flex w-full items-center justify-between gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset {getBadgeClass(
						pageItem.colorIndex
					)}"
				>
					<span class="truncate">{pageItem.sourceName}</span>
					<span class="shrink-0 opacity-80 tabular-nums">
						{pageItem.kind === 'image' ? 'img' : `p.${pageItem.sourcePageIndex + 1}`}
					</span>
				</span>
			</div>

			<!-- Quick action controls: reorder left/right & rotate -->
			<div
				class="flex items-center justify-between border-t border-slate-100 bg-slate-50/70 px-1.5 py-1"
			>
				<div class="flex items-center gap-0.5">
					<button
						type="button"
						disabled={disabled || index === 0}
						title="Move left"
						aria-label={`Move page ${index + 1} left`}
						onclick={() => onreorder(index, index - 1)}
						class="flex h-6 w-6 items-center justify-center rounded text-slate-500 transition hover:bg-white hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-30"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="h-3.5 w-3.5"
							aria-hidden="true"
						>
							<path d="m15 18-6-6 6-6" />
						</svg>
					</button>
					<button
						type="button"
						disabled={disabled || index === pages.length - 1}
						title="Move right"
						aria-label={`Move page ${index + 1} right`}
						onclick={() => onreorder(index, index + 1)}
						class="flex h-6 w-6 items-center justify-center rounded text-slate-500 transition hover:bg-white hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-30"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="h-3.5 w-3.5"
							aria-hidden="true"
						>
							<path d="m9 18 6-6-6-6" />
						</svg>
					</button>
				</div>

				<div class="flex items-center gap-0.5">
					<button
						type="button"
						{disabled}
						title="Rotate 90° counter-clockwise"
						aria-label={`Rotate page ${index + 1} left`}
						onclick={() => onrotate(pageItem.id, -90)}
						class="flex h-6 w-6 items-center justify-center rounded text-slate-500 transition hover:bg-white hover:text-indigo-600 disabled:cursor-not-allowed disabled:opacity-30"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="h-3.5 w-3.5"
							aria-hidden="true"
						>
							<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
							<path d="M3 3v5h5" />
						</svg>
					</button>
					<button
						type="button"
						{disabled}
						title="Rotate 90° clockwise"
						aria-label={`Rotate page ${index + 1} right`}
						onclick={() => onrotate(pageItem.id, 90)}
						class="flex h-6 w-6 items-center justify-center rounded text-slate-500 transition hover:bg-white hover:text-indigo-600 disabled:cursor-not-allowed disabled:opacity-30"
					>
						<svg
							xmlns="http://www.w3.org/2000/svg"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							stroke-width="2"
							stroke-linecap="round"
							stroke-linejoin="round"
							class="h-3.5 w-3.5"
							aria-hidden="true"
						>
							<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
							<path d="M21 3v5h-5" />
						</svg>
					</button>
				</div>
			</div>
		</div>
	{/each}
</div>
