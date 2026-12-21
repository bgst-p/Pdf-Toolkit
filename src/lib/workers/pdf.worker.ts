/**
 * Dedicated Web Worker for client-side PDF manipulation (merge, organize, rotate, split, image-to-PDF).
 * Keeps loaded source PDFs and image buffers in worker memory so exports never re-transfer files.
 */
import {
	PDFDocument,
	clip,
	degrees,
	endPath,
	popGraphicsState,
	pushGraphicsState,
	rectangle,
	rgb,
	type PDFImage,
	type PDFPage
} from 'pdf-lib';
import { zipSync } from 'fflate';
import {
	DEFAULT_IMAGE_LAYOUT,
	type ImageLayoutOptions,
	type PdfWorkerRequest,
	type PdfWorkerResponse,
	type SupportedImageMime,
	type WorkerPageSpec
} from '../types/pdf';

interface WorkerScope {
	onmessage: ((event: MessageEvent<PdfWorkerRequest>) => void) | null;
	postMessage: (message: PdfWorkerResponse, transfer?: Transferable[]) => void;
}

const ctx = self as unknown as WorkerScope;

interface StoredSourceDoc {
	name: string;
	doc: PDFDocument;
}

interface StoredSourceImage {
	name: string;
	mimeType: SupportedImageMime;
	width: number;
	height: number;
	originalBuffer: ArrayBuffer;
	compactBuffer: ArrayBuffer | null;
}

const sourceDocs = new Map<string, StoredSourceDoc>();
const sourceImages = new Map<string, StoredSourceImage>();

/** Sequential promise queue prevents race conditions between load, export, and reset commands. */
let taskQueue: Promise<void> = Promise.resolve();

function formatErrorMessage(err: unknown): string {
	if (err instanceof Error) {
		const isEncrypted =
			err.name === 'EncryptedPDFError' || /encrypted|password/i.test(err.message);
		if (isEncrypted) {
			return 'Encrypted or password-protected PDFs are not supported yet.';
		}
		return err.message;
	}
	return 'An unexpected error occurred while processing the PDF.';
}

function postError(requestId: string, error: string, sourceId?: string) {
	ctx.postMessage({
		type: 'error',
		requestId,
		error,
		sourceId
	});
}

function ensureUniquePdfFilename(rawName: string, usedNames: Set<string>): string {
	const trimmed = rawName.trim() || 'document';
	const withExt = trimmed.toLowerCase().endsWith('.pdf') ? trimmed : `${trimmed}.pdf`;

	if (!usedNames.has(withExt)) {
		usedNames.add(withExt);
		return withExt;
	}

	const base = withExt.slice(0, -4);
	let counter = 1;
	while (usedNames.has(`${base} (${counter}).pdf`)) {
		counter++;
	}

	const finalName = `${base} (${counter}).pdf`;
	usedNames.add(finalName);
	return finalName;
}

function getPaperDimensions(
	imgWidth: number,
	imgHeight: number,
	layout: ImageLayoutOptions
): { pageWidth: number; pageHeight: number; marginPt: number } {
	const marginPt = layout.margin === 'small' ? 24 : layout.margin === 'medium' ? 42 : 0;

	if (layout.pageSize === 'fit') {
		const maxSide = Math.max(imgWidth, imgHeight, 1);
		// Cap Fit page points at A4 height (841.89 pt) while keeping full embedded pixel resolution
		const scale = maxSide > 841.89 ? 841.89 / maxSide : 1;
		return {
			pageWidth: Math.max(1, imgWidth * scale) + marginPt * 2,
			pageHeight: Math.max(1, imgHeight * scale) + marginPt * 2,
			marginPt
		};
	}

	const baseW = layout.pageSize === 'letter' ? 612 : 595.28;
	const baseH = layout.pageSize === 'letter' ? 792 : 841.89;
	const isLandscape =
		layout.orientation === 'landscape' || (layout.orientation === 'auto' && imgWidth > imgHeight);

	return {
		pageWidth: isLandscape ? baseH : baseW,
		pageHeight: isLandscape ? baseW : baseH,
		marginPt
	};
}

interface IndexedPageSlot extends WorkerPageSpec {
	outPos: number;
}

/**
 * Builds a single PDF from an ordered mix of PDF pages and images.
 * Batches unique PDF page indices per source file to avoid duplicating shared fonts/assets,
 * then appends PDF pages and newly drawn image pages in exact requested order.
 */
async function buildPdfBytes(
	pages: WorkerPageSpec[],
	imageLayout: ImageLayoutOptions = DEFAULT_IMAGE_LAYOUT,
	onPageDone?: (current: number, total: number) => void
): Promise<Uint8Array> {
	if (pages.length === 0) {
		throw new Error('Cannot export an empty PDF. Keep or select at least one page.');
	}

	const outDoc = await PDFDocument.create();
	const copiedPdfPages = new Array<PDFPage | null>(pages.length).fill(null);

	let remainingPdfSlots: IndexedPageSlot[] = [];
	for (let outPos = 0; outPos < pages.length; outPos++) {
		const spec = pages[outPos];
		if (spec.kind === 'pdf') {
			remainingPdfSlots.push({ ...spec, outPos });
		}
	}

	let completedCount = 0;

	// Pass 1: copy all PDF pages in grouped batches per source document
	while (remainingPdfSlots.length > 0) {
		const nextRemaining: IndexedPageSlot[] = [];
		const batchBySource = new Map<string, IndexedPageSlot[]>();
		const seenInPass = new Set<string>();

		for (const slot of remainingPdfSlots) {
			const dedupeKey = `${slot.sourceId}:${slot.sourcePageIndex}`;
			if (seenInPass.has(dedupeKey)) {
				nextRemaining.push(slot);
				continue;
			}
			seenInPass.add(dedupeKey);

			const group = batchBySource.get(slot.sourceId);
			if (group) {
				group.push(slot);
			} else {
				batchBySource.set(slot.sourceId, [slot]);
			}
		}

		for (const [sourceId, sourceSlots] of batchBySource) {
			const stored = sourceDocs.get(sourceId);
			if (!stored) {
				throw new Error(
					'One of the source PDFs is no longer available in memory. Please re-add it.'
				);
			}

			const pageCount = stored.doc.getPageCount();
			const indices = sourceSlots.map((slot) => {
				if (slot.sourcePageIndex < 0 || slot.sourcePageIndex >= pageCount) {
					throw new Error(`Invalid page index (${slot.sourcePageIndex + 1}) for "${stored.name}".`);
				}
				return slot.sourcePageIndex;
			});

			const copiedPages = await outDoc.copyPages(stored.doc, indices);

			for (let i = 0; i < sourceSlots.length; i++) {
				const slot = sourceSlots[i];
				const copiedPage = copiedPages[i];

				const delta = ((slot.rotationDelta % 360) + 360) % 360;
				if (delta !== 0) {
					const currentAngle = copiedPage.getRotation().angle;
					const nextAngle = (((currentAngle + delta) % 360) + 360) % 360;
					copiedPage.setRotation(degrees(nextAngle));
				}

				copiedPdfPages[slot.outPos] = copiedPage;
				completedCount++;
				onPageDone?.(completedCount, pages.length);
			}
		}

		remainingPdfSlots = nextRemaining;
	}

	// Pass 2: assemble PDF pages and draw image pages in exact workspace order
	const embeddedImageCache = new Map<string, PDFImage>();

	for (let outPos = 0; outPos < pages.length; outPos++) {
		const spec = pages[outPos];

		if (spec.kind === 'pdf') {
			const copiedPage = copiedPdfPages[outPos];
			if (!copiedPage) {
				throw new Error('Failed to assemble a copied PDF page.');
			}
			outDoc.addPage(copiedPage);
			continue;
		}

		const stored = sourceImages.get(spec.sourceId);
		if (!stored) {
			throw new Error(
				'One of the source images is no longer available in memory. Please re-add it.'
			);
		}

		const useCompact = imageLayout.quality === 'compact' && stored.compactBuffer !== null;
		const cacheKey = `${spec.sourceId}:${useCompact ? 'compact' : 'original'}`;
		let embedded = embeddedImageCache.get(cacheKey);

		if (!embedded) {
			const activeBuffer =
				useCompact && stored.compactBuffer ? stored.compactBuffer : stored.originalBuffer;
			const activeMime: SupportedImageMime = useCompact ? 'image/jpeg' : stored.mimeType;

			embedded =
				activeMime === 'image/jpeg'
					? await outDoc.embedJpg(activeBuffer)
					: await outDoc.embedPng(activeBuffer);
			embeddedImageCache.set(cacheKey, embedded);
		}

		const { pageWidth, pageHeight, marginPt } = getPaperDimensions(
			stored.width,
			stored.height,
			imageLayout
		);
		const boxW = Math.max(1, pageWidth - marginPt * 2);
		const boxH = Math.max(1, pageHeight - marginPt * 2);
		const boxX = marginPt;
		const boxY = marginPt;

		const scaleX = boxW / embedded.width;
		const scaleY = boxH / embedded.height;
		const drawScale =
			imageLayout.fitMode === 'cover' ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);

		const drawW = embedded.width * drawScale;
		const drawH = embedded.height * drawScale;
		const drawX = boxX + (boxW - drawW) / 2;
		const drawY = boxY + (boxH - drawH) / 2;

		const imgPage = outDoc.addPage([pageWidth, pageHeight]);
		imgPage.drawRectangle({
			x: 0,
			y: 0,
			width: pageWidth,
			height: pageHeight,
			color: rgb(1, 1, 1)
		});

		if (imageLayout.fitMode === 'cover' && imageLayout.pageSize !== 'fit') {
			imgPage.pushOperators(
				pushGraphicsState(),
				rectangle(boxX, boxY, boxW, boxH),
				clip(),
				endPath()
			);
			imgPage.drawImage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });
			imgPage.pushOperators(popGraphicsState());
		} else {
			imgPage.drawImage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });
		}

		const delta = ((spec.rotationDelta % 360) + 360) % 360;
		if (delta !== 0) {
			imgPage.setRotation(degrees(delta));
		}

		completedCount++;
		onPageDone?.(completedCount, pages.length);
	}

	return outDoc.save();
}

async function handleRequest(request: PdfWorkerRequest): Promise<void> {
	switch (request.type) {
		case 'register-source': {
			try {
				const doc = await PDFDocument.load(request.buffer, {
					updateMetadata: false
				});
				if (doc.isEncrypted) {
					postError(
						request.requestId,
						'Encrypted or password-protected PDFs are not supported yet.',
						request.sourceId
					);
					return;
				}
				sourceDocs.set(request.sourceId, { name: request.name, doc });
				ctx.postMessage({
					type: 'source-registered',
					requestId: request.requestId,
					sourceId: request.sourceId,
					pageCount: doc.getPageCount()
				});
			} catch (err) {
				postError(request.requestId, formatErrorMessage(err), request.sourceId);
			}
			return;
		}

		case 'register-image': {
			sourceImages.set(request.sourceId, {
				name: request.name,
				mimeType: request.mimeType,
				width: request.width,
				height: request.height,
				originalBuffer: request.originalBuffer,
				compactBuffer: request.compactBuffer
			});
			ctx.postMessage({
				type: 'source-registered',
				requestId: request.requestId,
				sourceId: request.sourceId,
				pageCount: 1
			});
			return;
		}

		case 'remove-source': {
			sourceDocs.delete(request.sourceId);
			sourceImages.delete(request.sourceId);
			ctx.postMessage({
				type: 'source-removed',
				requestId: request.requestId,
				sourceId: request.sourceId
			});
			return;
		}

		case 'reset': {
			sourceDocs.clear();
			sourceImages.clear();
			ctx.postMessage({
				type: 'reset-done',
				requestId: request.requestId
			});
			return;
		}

		case 'build-pdf': {
			const totalPages = request.pages.length;
			const bytes = await buildPdfBytes(request.pages, request.imageLayout, (current, total) => {
				if (current === total || current % 5 === 0) {
					ctx.postMessage({
						type: 'progress',
						requestId: request.requestId,
						current,
						total,
						label: `Building PDF (${current}/${total} pages)...`
					});
				}
			});

			const outBuffer = bytes.slice().buffer;
			ctx.postMessage(
				{
					type: 'export-ready',
					requestId: request.requestId,
					filename: request.outputName.toLowerCase().endsWith('.pdf')
						? request.outputName
						: `${request.outputName}.pdf`,
					mimeType: 'application/pdf',
					buffer: outBuffer,
					pageCount: totalPages,
					fileCount: 1
				},
				[outBuffer]
			);
			return;
		}

		case 'split-zip': {
			if (request.groups.length === 0) {
				throw new Error('No output groups were provided for splitting.');
			}

			const zipEntries: Record<string, Uint8Array> = {};
			const usedNames = new Set<string>();
			let totalPages = 0;

			for (let i = 0; i < request.groups.length; i++) {
				const group = request.groups[i];
				ctx.postMessage({
					type: 'progress',
					requestId: request.requestId,
					current: i + 1,
					total: request.groups.length,
					label: `Creating PDF ${i + 1} of ${request.groups.length}...`
				});

				const pdfBytes = await buildPdfBytes(group.pages, request.imageLayout);
				const filename = ensureUniquePdfFilename(group.filename, usedNames);
				zipEntries[filename] = pdfBytes;
				totalPages += group.pages.length;
			}

			const zipped = zipSync(zipEntries, { level: 0 });
			const outBuffer = zipped.slice().buffer;

			ctx.postMessage(
				{
					type: 'export-ready',
					requestId: request.requestId,
					filename: request.zipName.toLowerCase().endsWith('.zip')
						? request.zipName
						: `${request.zipName}.zip`,
					mimeType: 'application/zip',
					buffer: outBuffer,
					pageCount: totalPages,
					fileCount: request.groups.length
				},
				[outBuffer]
			);
			return;
		}
	}
}

ctx.onmessage = (event: MessageEvent<PdfWorkerRequest>) => {
	const request = event.data;
	taskQueue = taskQueue
		.then(() => handleRequest(request))
		.catch((err) => {
			postError(request.requestId, formatErrorMessage(err));
		});
};
