<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import PageGrid from '../lib/components/PageGrid.svelte';
	import { renderPdfThumbnails } from '../lib/utils/pdfPreview';
	import { isImageFile, prepareImageForPdf } from '../lib/utils/imagePrep';
	import {
		DEFAULT_IMAGE_LAYOUT,
		SOURCE_BADGE_STYLES,
		type ImageFitMode,
		type ImageLayoutOptions,
		type ImageMargin,
		type ImageOrientation,
		type ImagePageSize,
		type PdfPageItem,
		type PdfWorkerResponse,
		type SourcePdfMeta,
		type SplitGroupSpec,
		type WorkerPageSpec
	} from '../lib/types/pdf';

	type SplitMode = 'single' | 'fixed' | 'ranges';

	let worker: Worker | null = null;
	// Non-reactive map used solely for imperative AbortController tracking
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const previewControllers = new Map<string, AbortController>();

	let sources = $state<SourcePdfMeta[]>([]);
	let registeredSourceIds = $state<string[]>([]);
	let pages = $state<PdfPageItem[]>([]);
	let nextColorIndex = 0;

	let isDraggingFiles = $state(false);
	let isExporting = $state(false);
	let exportProgress = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);
	let statusMessage = $state<string | null>(null);

	let outputName = $state('');
	let splitMode = $state<SplitMode>('single');
	let pagesPerSplit = $state(2);
	let customRanges = $state('1-2, 3-4');

	let imageLayout = $state<ImageLayoutOptions>({ ...DEFAULT_IMAGE_LAYOUT });

	// Leave confirmation modal state
	let showLeaveModal = $state(false);
	let pendingTarget = $state<URL | null>(null);
	let bypassLeaveGuard = false;

	let fileInputEl: HTMLInputElement | undefined = $state();

	let selectedPages = $derived(pages.filter((p) => p.selected));
	let allSelected = $derived(pages.length > 0 && selectedPages.length === pages.length);
	let allSourcesReady = $derived(
		sources.length > 0 && sources.every((s) => registeredSourceIds.includes(s.id))
	);
	let hasWorkspaceData = $derived(sources.length > 0 || pages.length > 0);

	let imageSources = $derived(sources.filter((s) => s.kind === 'image'));
	let hasImageSources = $derived(imageSources.length > 0);
	let hasPdfSources = $derived(sources.some((s) => s.kind === 'pdf'));

	let imageSizeStats = $derived.by(() => {
		let originalTotal = 0;
		let compactTotal = 0;
		let readyCount = 0;

		for (const src of imageSources) {
			if (src.compactSize !== undefined) {
				originalTotal += src.size;
				compactTotal += src.compactSize;
				readyCount++;
			}
		}

		const savedBytes = Math.max(0, originalTotal - compactTotal);
		const savedPercent = originalTotal > 0 ? Math.round((savedBytes / originalTotal) * 100) : 0;

		return { originalTotal, compactTotal, savedBytes, savedPercent, readyCount };
	});

	let defaultOutputName = $derived.by(() => {
		if (sources.length === 0) return 'merged.pdf';
		if (sources.length === 1) {
			const base = stripSupportedExt(sources[0].name);
			return sources[0].kind === 'image' ? `${base}.pdf` : `${base}-organized.pdf`;
		}
		if (!hasPdfSources) return `images-${pages.length}-pages.pdf`;
		return `merged-${sources.length}-files.pdf`;
	});

	let rangePreview = $derived.by(() => {
		if (splitMode !== 'ranges' || pages.length === 0) {
			return { groups: [] as number[][], error: null as string | null };
		}
		return parseCustomRanges(customRanges, pages.length);
	});

	onMount(() => {
		worker = new Worker(new URL('../lib/workers/pdf.worker.ts', import.meta.url), {
			type: 'module'
		});

		worker.onmessage = (event: MessageEvent<PdfWorkerResponse>) => {
			const msg = event.data;

			switch (msg.type) {
				case 'source-registered': {
					if (!registeredSourceIds.includes(msg.sourceId)) {
						registeredSourceIds = [...registeredSourceIds, msg.sourceId];
					}
					break;
				}
				case 'source-removed':
				case 'reset-done': {
					break;
				}
				case 'progress': {
					exportProgress = msg.label;
					break;
				}
				case 'export-ready': {
					isExporting = false;
					exportProgress = null;
					downloadArrayBuffer(msg.buffer, msg.filename, msg.mimeType);
					statusMessage =
						msg.mimeType === 'application/zip'
							? `Exported ${msg.fileCount} PDF files (${msg.pageCount} pages) as ${msg.filename}.`
							: `Exported ${msg.pageCount} page(s) as ${msg.filename}.`;
					break;
				}
				case 'error': {
					if (msg.sourceId) {
						cleanupSource(msg.sourceId, false);
					}
					isExporting = false;
					exportProgress = null;
					errorMessage = msg.error;
					break;
				}
			}
		};
	});

	onDestroy(() => {
		worker?.terminate();
		for (const controller of previewControllers.values()) {
			controller.abort();
		}
		previewControllers.clear();
		revokeThumbnails(pages);
	});

	// Guard against accidental page reload or route navigation when files are loaded
	beforeNavigate(({ to, willUnload, cancel }) => {
		if (bypassLeaveGuard || !hasWorkspaceData) return;

		if (willUnload) {
			cancel();
			return;
		}

		if (to && to.url.pathname !== page.url.pathname) {
			cancel();
			pendingTarget = to.url;
			showLeaveModal = true;
		}
	});

	function cancelLeave() {
		showLeaveModal = false;
		pendingTarget = null;
	}

	async function confirmLeave() {
		const target = pendingTarget;
		showLeaveModal = false;
		pendingTarget = null;
		if (!target) return;

		bypassLeaveGuard = true;
		try {
			// eslint-disable-next-line svelte/no-navigation-without-resolve
			await goto(target);
		} finally {
			bypassLeaveGuard = false;
		}
	}

	function handleModalKeydown(e: KeyboardEvent) {
		if (showLeaveModal && e.key === 'Escape') {
			cancelLeave();
		}
	}

	function stripSupportedExt(name: string): string {
		return name.replace(/\.(pdf|jpe?g|png|webp|avif|gif|bmp)$/i, '').trim() || 'document';
	}

	function formatBytes(bytes: number): string {
		if (bytes === 0) return '0 B';
		const k = 1024;
		const sizes = ['B', 'KB', 'MB', 'GB'];
		const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
		return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
	}

	function getBadgeClass(colorIndex: number): string {
		return SOURCE_BADGE_STYLES[colorIndex % SOURCE_BADGE_STYLES.length];
	}

	function revokeThumbnails(targetPages: PdfPageItem[]) {
		for (const item of targetPages) {
			if (item.thumbnailUrl) {
				URL.revokeObjectURL(item.thumbnailUrl);
			}
		}
	}

	function downloadArrayBuffer(buffer: ArrayBuffer, filename: string, mimeType: string) {
		const blob = new Blob([buffer], { type: mimeType });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = filename;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	function toWorkerSpec(item: PdfPageItem): WorkerPageSpec {
		return {
			kind: item.kind,
			sourceId: item.sourceId,
			sourcePageIndex: item.sourcePageIndex,
			rotationDelta: item.rotationDelta
		};
	}

	function isPdfFile(file: File): boolean {
		return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
	}

	async function handleFiles(fileList: FileList | null) {
		if (!fileList || !worker) return;
		errorMessage = null;
		statusMessage = null;

		const files = Array.from(fileList);
		const supportedFiles = files.filter((f) => isPdfFile(f) || isImageFile(f));

		if (supportedFiles.length === 0) {
			errorMessage =
				'Please select valid PDF (.pdf) or image (.jpg, .png, .webp, .avif, .gif, .bmp) files.';
			return;
		}

		if (supportedFiles.length < files.length) {
			errorMessage = 'Some unsupported files were skipped. Only PDF and image files are accepted.';
		}

		for (const file of supportedFiles) {
			if (isPdfFile(file)) {
				await ingestPdfFile(file);
			} else {
				await ingestImageFile(file);
			}
		}
	}

	async function ingestPdfFile(file: File) {
		if (!worker) return;

		const sourceId = crypto.randomUUID();
		const colorIndex = nextColorIndex++;
		const rawBuffer = await file.arrayBuffer();
		const workerBuffer = rawBuffer.slice(0);
		const controller = new AbortController();

		previewControllers.set(sourceId, controller);

		const newSource: SourcePdfMeta = {
			id: sourceId,
			kind: 'pdf',
			name: file.name,
			size: file.size,
			pageCount: 0,
			colorIndex
		};
		sources = [...sources, newSource];

		worker.postMessage(
			{
				type: 'register-source',
				requestId: crypto.randomUUID(),
				sourceId,
				name: file.name,
				buffer: workerBuffer
			},
			[workerBuffer]
		);

		try {
			await renderPdfThumbnails(rawBuffer, {
				maxDimension: 280,
				signal: controller.signal,
				onMeta: (pageCount) => {
					sources = sources.map((s) => (s.id === sourceId ? { ...s, pageCount } : s));

					const placeholders: PdfPageItem[] = Array.from({ length: pageCount }, (_, i) => ({
						id: crypto.randomUUID(),
						kind: 'pdf',
						sourceId,
						sourceName: file.name,
						colorIndex,
						sourcePageIndex: i,
						originalRotation: 0,
						rotationDelta: 0,
						selected: false,
						width: 595,
						height: 842,
						thumbnailUrl: null,
						thumbnailStatus: 'pending'
					}));

					pages = [...pages, ...placeholders];
				},
				onPage: (preview) => {
					const idx = pages.findIndex(
						(p) => p.sourceId === sourceId && p.sourcePageIndex === preview.pageIndex
					);
					if (idx === -1) {
						URL.revokeObjectURL(preview.thumbnailUrl);
						return;
					}

					const previousUrl = pages[idx].thumbnailUrl;
					if (previousUrl) URL.revokeObjectURL(previousUrl);

					pages[idx] = {
						...pages[idx],
						width: preview.width,
						height: preview.height,
						originalRotation: preview.originalRotation,
						thumbnailUrl: preview.thumbnailUrl,
						thumbnailStatus: 'ready'
					};
				},
				onPageError: (pageIndex) => {
					const idx = pages.findIndex(
						(p) => p.sourceId === sourceId && p.sourcePageIndex === pageIndex
					);
					if (idx !== -1) {
						pages[idx] = { ...pages[idx], thumbnailStatus: 'error' };
					}
				}
			});
		} catch (err) {
			if (!controller.signal.aborted) {
				cleanupSource(sourceId, true);
				errorMessage = err instanceof Error ? err.message : `Failed to read "${file.name}".`;
			}
		} finally {
			previewControllers.delete(sourceId);
		}
	}

	async function ingestImageFile(file: File) {
		if (!worker) return;

		const sourceId = crypto.randomUUID();
		const colorIndex = nextColorIndex++;

		const newSource: SourcePdfMeta = {
			id: sourceId,
			kind: 'image',
			name: file.name,
			size: file.size,
			pageCount: 1,
			colorIndex
		};
		sources = [...sources, newSource];

		try {
			const prepared = await prepareImageForPdf(file);

			// Bail out cleanly if the user cleared or removed this file during decoding
			if (!sources.some((s) => s.id === sourceId)) {
				URL.revokeObjectURL(prepared.thumbnailUrl);
				return;
			}

			sources = sources.map((s) =>
				s.id === sourceId
					? {
							...s,
							size: prepared.originalSize,
							compactSize: prepared.compactSize,
							pageCount: 1
						}
					: s
			);

			const pageItem: PdfPageItem = {
				id: crypto.randomUUID(),
				kind: 'image',
				sourceId,
				sourceName: file.name,
				colorIndex,
				sourcePageIndex: 0,
				originalRotation: 0,
				rotationDelta: 0,
				selected: false,
				width: prepared.width,
				height: prepared.height,
				thumbnailUrl: prepared.thumbnailUrl,
				thumbnailStatus: 'ready'
			};

			pages = [...pages, pageItem];

			const transfer: Transferable[] = [prepared.originalBuffer];
			if (prepared.compactBuffer) {
				transfer.push(prepared.compactBuffer);
			}

			worker.postMessage(
				{
					type: 'register-image',
					requestId: crypto.randomUUID(),
					sourceId,
					name: file.name,
					mimeType: prepared.mimeType,
					width: prepared.width,
					height: prepared.height,
					originalBuffer: prepared.originalBuffer,
					compactBuffer: prepared.compactBuffer
				},
				transfer
			);
		} catch (err) {
			cleanupSource(sourceId, false);
			errorMessage = err instanceof Error ? err.message : `Failed to process "${file.name}".`;
		}
	}

	function cleanupSource(sourceId: string, notifyWorker: boolean) {
		const controller = previewControllers.get(sourceId);
		if (controller) {
			controller.abort();
			previewControllers.delete(sourceId);
		}

		const removedPages = pages.filter((p) => p.sourceId === sourceId);
		revokeThumbnails(removedPages);

		pages = pages.filter((p) => p.sourceId !== sourceId);
		sources = sources.filter((s) => s.id !== sourceId);
		registeredSourceIds = registeredSourceIds.filter((id) => id !== sourceId);

		if (notifyWorker && worker) {
			worker.postMessage({
				type: 'remove-source',
				requestId: crypto.randomUUID(),
				sourceId
			});
		}
	}

	function clearAll() {
		for (const controller of previewControllers.values()) {
			controller.abort();
		}
		previewControllers.clear();

		revokeThumbnails(pages);
		pages = [];
		sources = [];
		registeredSourceIds = [];
		outputName = '';
		errorMessage = null;
		statusMessage = null;
		exportProgress = null;

		worker?.postMessage({
			type: 'reset',
			requestId: crypto.randomUUID()
		});
	}

	function handleReorder(fromIndex: number, toIndex: number) {
		if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
		if (fromIndex >= pages.length || toIndex >= pages.length) return;

		const next = [...pages];
		const [moved] = next.splice(fromIndex, 1);
		next.splice(toIndex, 0, moved);
		pages = next;
	}

	function handleRotatePage(pageId: string, delta: number) {
		pages = pages.map((p) =>
			p.id === pageId ? { ...p, rotationDelta: (((p.rotationDelta + delta) % 360) + 360) % 360 } : p
		);
	}

	function rotateTargetPages(delta: number) {
		const hasSelection = selectedPages.length > 0;
		pages = pages.map((p) => {
			if (hasSelection && !p.selected) return p;
			return { ...p, rotationDelta: (((p.rotationDelta + delta) % 360) + 360) % 360 };
		});
	}

	function handleToggleSelect(pageId: string) {
		pages = pages.map((p) => (p.id === pageId ? { ...p, selected: !p.selected } : p));
	}

	function toggleSelectAll() {
		const nextState = !allSelected;
		pages = pages.map((p) => ({ ...p, selected: nextState }));
	}

	function handleRemovePage(pageId: string) {
		const target = pages.find((p) => p.id === pageId);
		if (!target) return;
		if (target.thumbnailUrl) URL.revokeObjectURL(target.thumbnailUrl);

		pages = pages.filter((p) => p.id !== pageId);

		const stillUsed = pages.some((p) => p.sourceId === target.sourceId);
		if (!stillUsed) {
			cleanupSource(target.sourceId, true);
		}
	}

	function removeSelectedPages() {
		if (selectedPages.length === 0) return;
		revokeThumbnails(selectedPages);
		pages = pages.filter((p) => !p.selected);

		const usedSourceIds = new Set(pages.map((p) => p.sourceId));
		for (const src of sources) {
			if (!usedSourceIds.has(src.id)) {
				cleanupSource(src.id, true);
			}
		}
	}

	function parseCustomRanges(
		input: string,
		totalPages: number
	): { groups: number[][]; error: string | null } {
		const trimmed = input.trim();
		if (!trimmed) {
			return { groups: [], error: 'Enter at least one range (e.g., 1-2, 3, 4-5).' };
		}

		const parts = trimmed
			.split(',')
			.map((p) => p.trim())
			.filter((p) => p.length > 0);

		if (parts.length === 0) {
			return { groups: [], error: 'Enter at least one valid page range.' };
		}

		const groups: number[][] = [];
		const rangePattern = /^(\d+)(?:\s*-\s*(\d+))?$/;

		for (const part of parts) {
			const match = rangePattern.exec(part);
			if (!match) {
				return {
					groups: [],
					error: `Invalid format "${part}". Use single pages (3) or ranges (1-4).`
				};
			}

			const start = Number(match[1]);
			const end = match[2] ? Number(match[2]) : start;

			if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
				return {
					groups: [],
					error: `Range "${part}" is out of bounds (available: 1–${totalPages}).`
				};
			}

			if (start > end) {
				return {
					groups: [],
					error: `Range "${part}" must go from smaller to larger page number.`
				};
			}

			const indices: number[] = [];
			for (let num = start; num <= end; num++) {
				indices.push(num - 1);
			}
			groups.push(indices);
		}

		return { groups, error: null };
	}

	function exportMergedPdf(onlySelected: boolean) {
		if (!worker || !allSourcesReady) return;
		const targetPages = onlySelected ? selectedPages : pages;
		if (targetPages.length === 0) return;

		errorMessage = null;
		statusMessage = null;
		isExporting = true;
		exportProgress = 'Preparing PDF...';

		const baseName = stripSupportedExt(outputName.trim() || defaultOutputName);
		const filename = onlySelected ? `${baseName}-selected.pdf` : `${baseName}.pdf`;

		worker.postMessage({
			type: 'build-pdf',
			requestId: crypto.randomUUID(),
			outputName: filename,
			pages: targetPages.map(toWorkerSpec),
			imageLayout: $state.snapshot(imageLayout)
		});
	}

	function exportSplitZip() {
		if (!worker || !allSourcesReady || pages.length === 0) return;

		errorMessage = null;
		statusMessage = null;

		const baseName =
			sources.length === 1
				? stripSupportedExt(sources[0].name)
				: stripSupportedExt(outputName.trim() || 'pdf');
		const groups: SplitGroupSpec[] = [];

		if (splitMode === 'single') {
			for (let i = 0; i < pages.length; i++) {
				groups.push({
					filename: `${baseName}_page-${i + 1}.pdf`,
					pages: [toWorkerSpec(pages[i])]
				});
			}
		} else if (splitMode === 'fixed') {
			const chunkSize = Math.max(1, Math.floor(pagesPerSplit || 1));
			for (let i = 0; i < pages.length; i += chunkSize) {
				const slice = pages.slice(i, i + chunkSize);
				const startNum = i + 1;
				const endNum = i + slice.length;
				groups.push({
					filename:
						startNum === endNum
							? `${baseName}_page-${startNum}.pdf`
							: `${baseName}_pages-${startNum}-${endNum}.pdf`,
					pages: slice.map(toWorkerSpec)
				});
			}
		} else {
			if (rangePreview.error || rangePreview.groups.length === 0) {
				errorMessage = rangePreview.error ?? 'Invalid custom ranges.';
				return;
			}

			for (const indices of rangePreview.groups) {
				const startNum = indices[0] + 1;
				const endNum = indices[indices.length - 1] + 1;
				groups.push({
					filename:
						startNum === endNum
							? `${baseName}_page-${startNum}.pdf`
							: `${baseName}_pages-${startNum}-${endNum}.pdf`,
					pages: indices.map((idx) => toWorkerSpec(pages[idx]))
				});
			}
		}

		isExporting = true;
		exportProgress = `Preparing ${groups.length} split PDF(s)...`;

		worker.postMessage({
			type: 'split-zip',
			requestId: crypto.randomUUID(),
			zipName: `${baseName}-split.zip`,
			groups,
			imageLayout: $state.snapshot(imageLayout)
		});
	}

	const pageSizeOptions: { value: ImagePageSize; label: string }[] = [
		{ value: 'a4', label: 'A4' },
		{ value: 'letter', label: 'Letter' },
		{ value: 'fit', label: 'Fit to Image' }
	];

	const orientationOptions: { value: ImageOrientation; label: string }[] = [
		{ value: 'auto', label: 'Auto' },
		{ value: 'portrait', label: 'Portrait' },
		{ value: 'landscape', label: 'Landscape' }
	];

	const marginOptions: { value: ImageMargin; label: string }[] = [
		{ value: 'none', label: 'None' },
		{ value: 'small', label: 'Small' },
		{ value: 'medium', label: 'Medium' }
	];

	const fitModeOptions: { value: ImageFitMode; label: string }[] = [
		{ value: 'contain', label: 'Contain' },
		{ value: 'cover', label: 'Cover' }
	];
</script>

<svelte:window onkeydown={handleModalKeydown} />

<input
	bind:this={fileInputEl}
	type="file"
	accept="application/pdf,.pdf,image/jpeg,image/png,image/webp,image/avif,image/gif,image/bmp,.jpg,.jpeg,.png,.webp,.avif,.gif,.bmp"
	multiple
	class="hidden"
	onchange={(e) => {
		void handleFiles(e.currentTarget.files);
		e.currentTarget.value = '';
	}}
/>

<div class="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
	<header class="mb-6 text-center">
		<h1 class="text-3xl font-bold tracking-tight text-slate-900">PDF Toolkit</h1>
		<p class="mt-2 text-sm text-slate-600">
			Merge, split, rotate, reorder PDFs, and convert images to PDF directly in your browser. 100%
			private with zero server uploads.
		</p>
	</header>

	<!-- Feedback Banners -->
	{#if errorMessage}
		<div
			role="alert"
			class="mb-4 flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
		>
			<span>{errorMessage}</span>
			<button
				type="button"
				onclick={() => (errorMessage = null)}
				aria-label="Dismiss error"
				class="cursor-pointer shrink-0 text-xs font-semibold text-red-600 hover:text-red-800"
			>
				Dismiss
			</button>
		</div>
	{/if}

	{#if statusMessage}
		<div
			class="mb-4 flex items-start justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
		>
			<span>{statusMessage}</span>
			<button
				type="button"
				onclick={() => (statusMessage = null)}
				aria-label="Dismiss message"
				class="cursor-pointer shrink-0 text-xs font-semibold text-emerald-700 hover:text-emerald-900"
			>
				Dismiss
			</button>
		</div>
	{/if}

	{#if pages.length === 0 && sources.length === 0}
		<!-- Initial Empty Dropzone -->
		<button
			type="button"
			onclick={() => fileInputEl?.click()}
			ondragover={(e) => {
				e.preventDefault();
				isDraggingFiles = true;
			}}
			ondragleave={() => (isDraggingFiles = false)}
			ondrop={(e) => {
				e.preventDefault();
				isDraggingFiles = false;
				void handleFiles(e.dataTransfer?.files ?? null);
			}}
			class="flex w-full cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-16 text-center transition {isDraggingFiles
				? 'border-indigo-500 bg-indigo-50'
				: 'border-slate-300 bg-white hover:border-indigo-400 hover:bg-slate-50/80'}"
		>
			<div
				class="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 ring-1 ring-inset ring-indigo-600/15"
			>
				<svg
					xmlns="http://www.w3.org/2000/svg"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="h-7 w-7"
					aria-hidden="true"
				>
					<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
					<path d="M14 2v4a2 2 0 0 0 2 2h4" />
					<path d="M10 9H8" />
					<path d="M16 13H8" />
					<path d="M16 17H8" />
				</svg>
			</div>
			<p class="text-base font-semibold text-slate-800">
				Drag &amp; drop PDF or image files here, or click to browse
			</p>
			<p class="mt-1.5 text-xs text-slate-500">
				Accepts .pdf, .jpg, .png, .webp, .avif, .gif, and .bmp — mix documents and photos freely
			</p>
		</button>
	{:else}
		<!-- Active Workspace -->
		<div class="space-y-5">
			<!-- Loaded Source Files Bar -->
			<div
				role="region"
				aria-label="Loaded source files"
				ondragover={(e) => {
					e.preventDefault();
					isDraggingFiles = true;
				}}
				ondragleave={() => (isDraggingFiles = false)}
				ondrop={(e) => {
					e.preventDefault();
					isDraggingFiles = false;
					void handleFiles(e.dataTransfer?.files ?? null);
				}}
				class="rounded-xl border bg-white p-4 shadow-sm transition {isDraggingFiles
					? 'border-indigo-500 bg-indigo-50/40'
					: 'border-slate-200'}"
			>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<h2 class="text-xs font-semibold tracking-wide text-slate-500 uppercase">
						Source Files ({sources.length}) · {pages.length} Total Pages
					</h2>
					<div class="flex items-center gap-2">
						<button
							type="button"
							disabled={isExporting}
							onclick={() => fileInputEl?.click()}
							class="cursor-pointer inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
						>
							<span>+ Add PDF / Images</span>
						</button>
						<button
							type="button"
							disabled={isExporting}
							onclick={clearAll}
							class="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
						>
							Clear All
						</button>
					</div>
				</div>

				<div class="mt-3 flex flex-wrap gap-2">
					{#each sources as src (src.id)}
						<div
							class="inline-flex max-w-full items-center gap-2 rounded-lg px-2.5 py-1 text-xs font-medium ring-1 ring-inset {getBadgeClass(
								src.colorIndex
							)}"
						>
							<span class="max-w-52 truncate">{src.name}</span>
							<span class="opacity-75">
								{src.kind === 'image'
									? 'img'
									: src.pageCount > 0
										? `${src.pageCount}p`
										: '...'} · {formatBytes(
									src.kind === 'image' &&
										imageLayout.quality === 'compact' &&
										src.compactSize !== undefined
										? src.compactSize
										: src.size
								)}
							</span>
							<button
								type="button"
								disabled={isExporting}
								aria-label={`Remove ${src.name}`}
								onclick={() => cleanupSource(src.id, true)}
								class="cursor-pointer rounded p-0.5 opacity-70 transition hover:bg-black/10 hover:opacity-100 disabled:cursor-not-allowed"
							>
								<svg
									xmlns="http://www.w3.org/2000/svg"
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									stroke-width="2"
									stroke-linecap="round"
									stroke-linejoin="round"
									class="h-3 w-3"
									aria-hidden="true"
								>
									<path d="M18 6 6 18" />
									<path d="m6 6 12 12" />
								</svg>
							</button>
						</div>
					{/each}
				</div>
			</div>

			<!-- Image Page Settings (shown whenever at least one image is loaded) -->
			{#if hasImageSources}
				<div class="rounded-xl border border-indigo-200/80 bg-white p-4 shadow-sm">
					<div class="flex flex-wrap items-start justify-between gap-2">
						<div>
							<h3 class="text-sm font-semibold text-slate-900">
								Image Page Settings ({imageSources.length} image{imageSources.length === 1
									? ''
									: 's'})
							</h3>
							<p class="mt-0.5 text-xs text-slate-500">
								{#if hasPdfSources}
									Applies to image pages only; original PDF pages keep their native size.
								{:else}
									Configure page dimensions, layout, and photo compression before exporting.
								{/if}
							</p>
						</div>

						{#if imageSizeStats.readyCount > 0}
							<span
								class="rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 ring-1 ring-inset ring-indigo-600/15"
							>
								{#if imageLayout.quality === 'compact' && imageSizeStats.savedBytes > 0}
									Est. images: {formatBytes(imageSizeStats.originalTotal)} →
									{formatBytes(imageSizeStats.compactTotal)} (−{imageSizeStats.savedPercent}%)
								{:else if imageLayout.quality === 'compact'}
									Est. images: {formatBytes(imageSizeStats.originalTotal)} (already compact)
								{:else}
									Est. images: {formatBytes(imageSizeStats.originalTotal)} (original quality)
								{/if}
							</span>
						{/if}
					</div>

					<div class="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
						<!-- Photo Compression (Original vs Compact) -->
						<div>
							<span class="mb-1.5 block text-xs font-medium text-slate-600">Photo Quality</span>
							<div class="flex gap-1.5">
								<button
									type="button"
									disabled={isExporting}
									onclick={() => (imageLayout.quality = 'compact')}
									class="cursor-pointer flex-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition {imageLayout.quality ===
									'compact'
										? 'bg-indigo-600 text-white'
										: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
								>
									Compact
								</button>
								<button
									type="button"
									disabled={isExporting}
									onclick={() => (imageLayout.quality = 'original')}
									class="cursor-pointer flex-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition {imageLayout.quality ===
									'original'
										? 'bg-indigo-600 text-white'
										: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
								>
									Original
								</button>
							</div>
							<p class="mt-1 text-[10px] text-slate-400">
								{imageLayout.quality === 'compact'
									? 'JPEG ~80%, max 1600px'
									: 'Preserves full resolution'}
							</p>
						</div>

						<!-- Paper Size -->
						<div>
							<span class="mb-1.5 block text-xs font-medium text-slate-600">Page Size</span>
							<div class="flex flex-wrap gap-1">
								{#each pageSizeOptions as opt (opt.value)}
									<button
										type="button"
										disabled={isExporting}
										onclick={() => (imageLayout.pageSize = opt.value)}
										class="cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-medium transition {imageLayout.pageSize ===
										opt.value
											? 'bg-indigo-600 text-white'
											: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
									>
										{opt.label}
									</button>
								{/each}
							</div>
						</div>

						<!-- Orientation -->
						<div class={imageLayout.pageSize === 'fit' ? 'opacity-50' : ''}>
							<span class="mb-1.5 block text-xs font-medium text-slate-600">Orientation</span>
							<div class="flex flex-wrap gap-1">
								{#each orientationOptions as opt (opt.value)}
									<button
										type="button"
										disabled={isExporting || imageLayout.pageSize === 'fit'}
										onclick={() => (imageLayout.orientation = opt.value)}
										class="cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed {imageLayout.orientation ===
										opt.value
											? 'bg-indigo-600 text-white'
											: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
									>
										{opt.label}
									</button>
								{/each}
							</div>
						</div>

						<!-- Margin -->
						<div>
							<span class="mb-1.5 block text-xs font-medium text-slate-600">Margin</span>
							<div class="flex flex-wrap gap-1">
								{#each marginOptions as opt (opt.value)}
									<button
										type="button"
										disabled={isExporting}
										onclick={() => (imageLayout.margin = opt.value)}
										class="cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-medium transition {imageLayout.margin ===
										opt.value
											? 'bg-indigo-600 text-white'
											: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
									>
										{opt.label}
									</button>
								{/each}
							</div>
						</div>

						<!-- Fit Mode -->
						<div class={imageLayout.pageSize === 'fit' ? 'opacity-50' : ''}>
							<span class="mb-1.5 block text-xs font-medium text-slate-600">Image Fit</span>
							<div class="flex gap-1.5">
								{#each fitModeOptions as opt (opt.value)}
									<button
										type="button"
										disabled={isExporting || imageLayout.pageSize === 'fit'}
										onclick={() => (imageLayout.fitMode = opt.value)}
										class="cursor-pointer flex-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed {imageLayout.fitMode ===
										opt.value
											? 'bg-indigo-600 text-white'
											: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
									>
										{opt.label}
									</button>
								{/each}
							</div>
						</div>
					</div>
				</div>
			{/if}

			<!-- Bulk Organize & Export Controls -->
			<div class="grid grid-cols-1 gap-4 lg:grid-cols-12">
				<!-- Merge & Export Panel -->
				<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:col-span-6">
					<h3 class="text-sm font-semibold text-slate-900">Merge &amp; Export PDF</h3>
					<p class="mt-0.5 text-xs text-slate-500">
						Saves the current grid order, rotations, and image settings into a single PDF file.
					</p>

					<div class="mt-3">
						<label for="output-name" class="mb-1 block text-xs font-medium text-slate-600">
							Output Filename
						</label>
						<input
							id="output-name"
							type="text"
							bind:value={outputName}
							placeholder={defaultOutputName}
							class="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 focus:outline-none"
						/>
					</div>

					<div class="mt-3 flex flex-wrap gap-2">
						<button
							type="button"
							disabled={isExporting || !allSourcesReady || pages.length === 0}
							onclick={() => exportMergedPdf(false)}
							class="cursor-pointer flex-1 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
						>
							{isExporting && exportProgress
								? exportProgress
								: `Download PDF (${pages.length}p)`}
						</button>
						{#if selectedPages.length > 0}
							<button
								type="button"
								disabled={isExporting || !allSourcesReady}
								onclick={() => exportMergedPdf(true)}
								class="cursor-pointer rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-40"
							>
								Extract Selected ({selectedPages.length}p)
							</button>
						{/if}
					</div>
				</div>

				<!-- Split Panel -->
				<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:col-span-6">
					<h3 class="text-sm font-semibold text-slate-900">Split into ZIP Archive</h3>
					<p class="mt-0.5 text-xs text-slate-500">
						Split the current grid order into multiple PDFs bundled in one .ZIP file.
					</p>

					<div class="mt-3 flex flex-wrap gap-1.5">
						<button
							type="button"
							onclick={() => (splitMode = 'single')}
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition {splitMode === 'single'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							1 Page / PDF
						</button>
						<button
							type="button"
							onclick={() => (splitMode = 'fixed')}
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition {splitMode === 'fixed'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Every N Pages
						</button>
						<button
							type="button"
							onclick={() => (splitMode = 'ranges')}
							class="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition {splitMode === 'ranges'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Custom Ranges
						</button>
					</div>

					<div class="mt-3">
						{#if splitMode === 'fixed'}
							<div class="flex items-center gap-2">
								<label for="pages-per-split" class="text-xs font-medium text-slate-600">
									Pages per PDF:
								</label>
								<input
									id="pages-per-split"
									type="number"
									min="1"
									max={Math.max(1, pages.length)}
									bind:value={pagesPerSplit}
									class="w-20 rounded-lg border border-slate-300 px-2.5 py-1 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
								/>
							</div>
						{:else if splitMode === 'ranges'}
							<div>
								<input
									type="text"
									bind:value={customRanges}
									placeholder="e.g., 1-2, 3, 4-5"
									aria-label="Custom page ranges"
									class="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
								/>
								{#if rangePreview.error}
									<p class="mt-1 text-[11px] text-red-600">{rangePreview.error}</p>
								{:else}
									<p class="mt-1 text-[11px] text-slate-500">
										Will generate {rangePreview.groups.length} PDF file(s) from current order.
									</p>
								{/if}
							</div>
						{:else}
							<p class="text-[11px] text-slate-500">
								Will extract {pages.length} separate single-page PDF file(s).
							</p>
						{/if}
					</div>

					<button
						type="button"
						disabled={isExporting ||
							!allSourcesReady ||
							pages.length === 0 ||
							(splitMode === 'ranges' && Boolean(rangePreview.error))}
						onclick={exportSplitZip}
						class="cursor-pointer mt-3 w-full rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
					>
						{exportProgress ?? 'Download Split (.ZIP)'}
					</button>
				</div>
			</div>

			<!-- Quick Selection & Rotate Bar -->
			<div
				class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm"
			>
				<div class="flex flex-wrap items-center gap-2 text-xs">
					<button
						type="button"
						disabled={isExporting || pages.length === 0}
						onclick={toggleSelectAll}
						class="cursor-pointer rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40"
					>
						{allSelected ? 'Deselect All' : 'Select All'}
					</button>
					{#if selectedPages.length > 0}
						<span class="font-semibold text-indigo-600">
							{selectedPages.length} selected
						</span>
					{:else}
						<span class="text-slate-400">Drag pages to reorder or click thumbnails to select</span>
					{/if}
				</div>

				<div class="flex flex-wrap items-center gap-1.5 text-xs">
					<button
						type="button"
						disabled={isExporting || pages.length === 0}
						onclick={() => rotateTargetPages(-90)}
						class="cursor-pointer rounded-md border border-slate-200 px-2.5 py-1 font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
					>
						↺ Rotate {selectedPages.length > 0 ? 'Selected' : 'All'}
					</button>
					<button
						type="button"
						disabled={isExporting || pages.length === 0}
						onclick={() => rotateTargetPages(90)}
						class="cursor-pointer rounded-md border border-slate-200 px-2.5 py-1 font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
					>
						↻ Rotate {selectedPages.length > 0 ? 'Selected' : 'All'}
					</button>
					{#if selectedPages.length > 0}
						<button
							type="button"
							disabled={isExporting}
							onclick={removeSelectedPages}
							class="cursor-pointer rounded-md border border-red-200 bg-red-50 px-2.5 py-1 font-medium text-red-700 transition hover:bg-red-100 disabled:opacity-40"
						>
							Delete ({selectedPages.length})
						</button>
					{/if}
				</div>
			</div>

			<!-- Page Thumbnail Grid -->
			<PageGrid
				{pages}
				disabled={isExporting}
				onreorder={handleReorder}
				onrotate={handleRotatePage}
				ontoggleSelect={handleToggleSelect}
				onremove={handleRemovePage}
			/>
		</div>
	{/if}
</div>

<!-- Leave Confirmation Modal -->
{#if showLeaveModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Cancel navigation"
			onclick={cancelLeave}
			class="cursor-pointer fixed inset-0 bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="leave-modal-title"
			class="relative z-10 w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
		>
			<div class="flex items-start gap-3">
				<div
					class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-600"
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						class="h-5 w-5"
						aria-hidden="true"
					>
						<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
						<path d="M12 9v4" />
						<path d="M12 17h.01" />
					</svg>
				</div>

				<div class="flex-1">
					<h2 id="leave-modal-title" class="text-base font-bold text-slate-900">
						Leave toolkit and reset workspace?
					</h2>
					<p class="mt-1.5 text-sm leading-relaxed text-slate-600">
						You currently have <strong>{sources.length} file(s)</strong> ({pages.length} pages)
						loaded in memory. Navigating away will terminate the local worker and discard your
						current order, rotations, and image settings.
					</p>
					<p class="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
						Tip: Stay on this page and download your merged PDF or split ZIP archive first if you
						want to keep your changes.
					</p>
				</div>
			</div>

			<div class="mt-5 flex flex-wrap justify-end gap-2">
				<button
					type="button"
					onclick={cancelLeave}
					class="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
				>
					Stay &amp; Keep Files
				</button>
				<button
					type="button"
					onclick={confirmLeave}
					class="cursor-pointer rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-red-700"
				>
					Leave &amp; Reset
				</button>
			</div>
		</div>
	</div>
{/if}
