/**
 * Client-side PDF thumbnail renderer powered by pdfjs-dist.
 * Uses the local worker bundled in static/pdf.worker.min.mjs (no external CDN).
 */
import * as pdfjsLib from 'pdfjs-dist';

let isWorkerConfigured = false;

function ensurePdfWorkerConfigured() {
	if (isWorkerConfigured) return;
	// If deploying under a URL subpath (e.g., GitHub Pages), prefix with SvelteKit's base path
	pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';
	isWorkerConfigured = true;
}

export interface RenderedPagePreview {
	pageIndex: number;
	width: number;
	height: number;
	originalRotation: number;
	thumbnailUrl: string;
}

export interface RenderThumbnailsOptions {
	/** Maximum rendered dimension (width or height) in pixels. Defaults to 280. */
	maxDimension?: number;
	/** Called immediately once the PDF metadata is loaded. */
	onMeta?: (pageCount: number) => void;
	/** Called after each page thumbnail finishes rendering. */
	onPage?: (preview: RenderedPagePreview) => void;
	/** Called if a single page fails to render so remaining pages can continue. */
	onPageError?: (pageIndex: number, error: string) => void;
	/** Optional AbortSignal to stop rendering when the user clears or resets the workspace. */
	signal?: AbortSignal;
}

function canvasToBlob(
	canvas: HTMLCanvasElement,
	preferredType: string,
	quality: number
): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (blob) {
					resolve(blob);
					return;
				}
				// Fallback to JPEG if the browser returns null for WebP encoding
				if (preferredType !== 'image/jpeg') {
					canvas.toBlob(
						(fallbackBlob) => {
							if (fallbackBlob) resolve(fallbackBlob);
							else reject(new Error('Failed to encode thumbnail image.'));
						},
						'image/jpeg',
						quality
					);
					return;
				}
				reject(new Error('Failed to encode thumbnail image.'));
			},
			preferredType,
			quality
		);
	});
}

function normalizeRotation(angle: number): number {
	return ((angle % 360) + 360) % 360;
}

/**
 * Inspects a PDF ArrayBuffer and progressively renders lightweight thumbnails for every page.
 * The caller keeps ownership of the input buffer because a copy is transferred to PDF.js.
 */
export async function renderPdfThumbnails(
	buffer: ArrayBuffer,
	options: RenderThumbnailsOptions = {}
): Promise<{ pageCount: number; aborted: boolean }> {
	ensurePdfWorkerConfigured();

	const { maxDimension = 280, onMeta, onPage, onPageError, signal } = options;
	// Clone the buffer so PDF.js cannot detach the caller's copy
	const pdfData = new Uint8Array(buffer.slice(0));

	const loadingTask = pdfjsLib.getDocument({ data: pdfData });
		const pdfDoc = await loadingTask.promise.catch((err: unknown) => {
		if (err instanceof Error && err.name === 'PasswordException') {
			throw new Error('This PDF is password-protected and cannot be opened locally.');
		}
		throw new Error(err instanceof Error ? err.message : 'Failed to parse PDF document.');
	});


	const pageCount = pdfDoc.numPages;

	try {
		if (signal?.aborted) {
			return { pageCount, aborted: true };
		}

		onMeta?.(pageCount);

		for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
			if (signal?.aborted) {
				return { pageCount, aborted: true };
			}

			const pageIndex = pageNumber - 1;
			let canvas: HTMLCanvasElement | null = null;

			try {
				const page = await pdfDoc.getPage(pageNumber);
				const baseViewport = page.getViewport({ scale: 1 });
				const maxSide = Math.max(baseViewport.width, baseViewport.height, 1);
				const scale = Math.min(Math.max(maxDimension / maxSide, 0.15), 1.5);
				const viewport = page.getViewport({ scale });

				canvas = document.createElement('canvas');
				canvas.width = Math.max(1, Math.round(viewport.width));
				canvas.height = Math.max(1, Math.round(viewport.height));

				const context = canvas.getContext('2d', { alpha: false });
				if (!context) {
					throw new Error('Unable to acquire 2D canvas context.');
				}

				// Fill with white so transparent PDFs preview cleanly like printed paper
				context.fillStyle = '#ffffff';
				context.fillRect(0, 0, canvas.width, canvas.height);

				await page.render({
					canvasContext: context,
					canvas,
					viewport
				}).promise;

				const blob = await canvasToBlob(canvas, 'image/webp', 0.8);
				const thumbnailUrl = URL.createObjectURL(blob);

				page.cleanup();

				if (signal?.aborted) {
					URL.revokeObjectURL(thumbnailUrl);
					return { pageCount, aborted: true };
				}

				onPage?.({
					pageIndex,
					width: baseViewport.width,
					height: baseViewport.height,
					originalRotation: normalizeRotation(page.rotate),
					thumbnailUrl
				});
			} catch (err) {
				onPageError?.(
					pageIndex,
					err instanceof Error ? err.message : 'Could not render page preview.'
				);
			} finally {
				// Release canvas backing memory immediately for large documents
				if (canvas) {
					canvas.width = 0;
					canvas.height = 0;
				}
			}
		}

		return { pageCount, aborted: false };
	} finally {
		try {
			await loadingTask.destroy();
		} catch {
			// Ignore cleanup errors during teardown
		}
	}
}
