/**
 * Shared types for PDF Toolkit UI, previewers, image preprocessor, and Web Worker.
 */

export type SourceKind = 'pdf' | 'image';
export type SupportedImageMime = 'image/jpeg' | 'image/png';

export type ImagePageSize = 'fit' | 'a4' | 'letter';
export type ImageOrientation = 'auto' | 'portrait' | 'landscape';
export type ImageMargin = 'none' | 'small' | 'medium';
export type ImageFitMode = 'contain' | 'cover';
export type ImageQualityMode = 'original' | 'compact';

export interface ImageLayoutOptions {
	pageSize: ImagePageSize;
	orientation: ImageOrientation;
	margin: ImageMargin;
	fitMode: ImageFitMode;
	quality: ImageQualityMode;
}

export const DEFAULT_IMAGE_LAYOUT: ImageLayoutOptions = {
	pageSize: 'a4',
	orientation: 'auto',
	margin: 'small',
	fitMode: 'contain',
	quality: 'compact'
};

export interface SourcePdfMeta {
	id: string;
	kind: SourceKind;
	name: string;
	size: number;
	/** Estimated byte size when Compact mode is selected (images only). */
	compactSize?: number;
	pageCount: number;
	colorIndex: number;
}

export interface PdfPageItem {
	/** Unique instance ID for this page inside the workspace grid. */
	id: string;
	/** Whether this item comes from a PDF document or an image file. */
	kind: SourceKind;
	/** ID of the parent source file. */
	sourceId: string;
	/** Original filename of the parent file. */
	sourceName: string;
	/** Visual badge index matching the parent source file. */
	colorIndex: number;
	/** 0-based page index inside the original PDF (always 0 for images). */
	sourcePageIndex: number;
	/** Intrinsic rotation embedded in the source PDF (0, 90, 180, 270). */
	originalRotation: number;
	/** Additional clockwise rotation applied by the user (0, 90, 180, 270). */
	rotationDelta: number;
	/** Whether this page is currently selected for bulk actions or extraction. */
	selected: boolean;
	/** Display width in PDF points (PDF) or natural pixels (image). */
	width: number;
	/** Display height in PDF points (PDF) or natural pixels (image). */
	height: number;
	/** Object URL pointing to the rendered thumbnail image (WebP/JPEG). */
	thumbnailUrl: string | null;
	/** Current rendering state of the thumbnail preview. */
	thumbnailStatus: 'pending' | 'ready' | 'error';
}

export interface WorkerPageSpec {
	kind: SourceKind;
	sourceId: string;
	sourcePageIndex: number;
	rotationDelta: number;
}

export interface SplitGroupSpec {
	/** Output PDF filename inside the ZIP archive (e.g. "report_1-3.pdf"). */
	filename: string;
	pages: WorkerPageSpec[];
}

export type PdfWorkerRequest =
	| {
			type: 'register-source';
			requestId: string;
			sourceId: string;
			name: string;
			buffer: ArrayBuffer;
	  }
	| {
			type: 'register-image';
			requestId: string;
			sourceId: string;
			name: string;
			mimeType: SupportedImageMime;
			width: number;
			height: number;
			originalBuffer: ArrayBuffer;
			/** Optional smaller JPEG buffer for Compact mode (null when original is already smaller). */
			compactBuffer: ArrayBuffer | null;
	  }
	| {
			type: 'remove-source';
			requestId: string;
			sourceId: string;
	  }
	| {
			type: 'reset';
			requestId: string;
	  }
	| {
			type: 'build-pdf';
			requestId: string;
			outputName: string;
			pages: WorkerPageSpec[];
			imageLayout: ImageLayoutOptions;
	  }
	| {
			type: 'split-zip';
			requestId: string;
			zipName: string;
			groups: SplitGroupSpec[];
			imageLayout: ImageLayoutOptions;
	  };

export type PdfWorkerResponse =
	| {
			type: 'source-registered';
			requestId: string;
			sourceId: string;
			pageCount: number;
	  }
	| {
			type: 'source-removed';
			requestId: string;
			sourceId: string;
	  }
	| {
			type: 'reset-done';
			requestId: string;
	  }
	| {
			type: 'export-ready';
			requestId: string;
			filename: string;
			mimeType: 'application/pdf' | 'application/zip';
			buffer: ArrayBuffer;
			pageCount: number;
			fileCount: number;
	  }
	| {
			type: 'progress';
			requestId: string;
			current: number;
			total: number;
			label: string;
	  }
	| {
			type: 'error';
			requestId: string;
			error: string;
			sourceId?: string;
	  };

/** Subtle palette classes used to color-code pages by source file. */
export const SOURCE_BADGE_STYLES = [
	'bg-indigo-50 text-indigo-700 ring-indigo-600/20',
	'bg-sky-50 text-sky-700 ring-sky-600/20',
	'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
	'bg-amber-50 text-amber-700 ring-amber-600/20',
	'bg-violet-50 text-violet-700 ring-violet-600/20',
	'bg-slate-100 text-slate-700 ring-slate-500/20'
] as const;
