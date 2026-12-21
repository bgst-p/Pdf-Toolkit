/**
 * Client-side image preprocessor for Image-to-PDF conversion.
 * Normalizes EXIF orientation, converts non-JPEG/PNG formats via canvas,
 * builds an optional Compact JPEG version, and renders lightweight thumbnails.
 */
import type { SupportedImageMime } from '../types/pdf';

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|avif|gif|bmp)$/i;

export function isImageFile(file: File): boolean {
	return file.type.startsWith('image/') || IMAGE_EXTENSIONS.test(file.name);
}

export interface PreparedImage {
	mimeType: SupportedImageMime;
	width: number;
	height: number;
	originalBuffer: ArrayBuffer;
	originalSize: number;
	compactBuffer: ArrayBuffer | null;
	compactSize: number;
	thumbnailUrl: string;
}

export interface PrepareImageOptions {
	thumbnailMaxDim?: number;
	compactMaxDim?: number;
	compactQuality?: number;
}

interface DecodedImage {
	width: number;
	height: number;
	draw: (ctx: CanvasRenderingContext2D, width: number, height: number) => void;
	release: () => void;
}

/** Detects JPEG or PNG strictly from magic bytes so misnamed files do not crash pdf-lib. */
function detectNativeImageMime(buffer: ArrayBuffer): SupportedImageMime | null {
	const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8));
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'image/jpeg';
	}
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return 'image/png';
	}
	return null;
}

/** Reads TIFF IFD0 orientation tag (0x0112) from a JPEG EXIF APP1 segment. */
function readJpegExifOrientation(buffer: ArrayBuffer): number {
	const view = new DataView(buffer);
	if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) {
		return 1;
	}

	let offset = 2;
	while (offset + 4 <= view.byteLength) {
		const marker = view.getUint16(offset, false);
		offset += 2;

		if (marker < 0xff00 || marker === 0xffda || marker === 0xffd9) break;
		if (marker === 0xff01 || (marker >= 0xffd0 && marker <= 0xffd7)) continue;

		if (offset + 2 > view.byteLength) break;
		const segmentLength = view.getUint16(offset, false);
		if (segmentLength < 2 || offset + segmentLength > view.byteLength) break;

		if (marker === 0xffe1 && segmentLength >= 16) {
			const isExif =
				view.getUint32(offset + 2, false) === 0x45786966 &&
				view.getUint16(offset + 6, false) === 0x0000;

			if (isExif) {
				const tiffStart = offset + 8;
				const endianTag = view.getUint16(tiffStart, false);
				const littleEndian = endianTag === 0x4949;
				if (!littleEndian && endianTag !== 0x4d4d) return 1;

				const ifdOffset = view.getUint32(tiffStart + 4, littleEndian);
				const dirStart = tiffStart + ifdOffset;
				if (dirStart + 2 > view.byteLength) return 1;

				const entryCount = view.getUint16(dirStart, littleEndian);
				for (let i = 0; i < entryCount; i++) {
					const entryOffset = dirStart + 2 + i * 12;
					if (entryOffset + 12 > view.byteLength) break;
					if (view.getUint16(entryOffset, littleEndian) === 0x0112) {
						return view.getUint16(entryOffset + 8, littleEndian);
					}
				}
				return 1;
			}
		}

		offset += segmentLength;
	}

	return 1;
}

function canvasToBlob(
	canvas: HTMLCanvasElement,
	preferredType: 'image/jpeg' | 'image/png' | 'image/webp',
	quality: number
): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (blob) {
					resolve(blob);
					return;
				}
				if (preferredType === 'image/webp') {
					canvas.toBlob(
						(fallbackBlob) => {
							if (fallbackBlob) resolve(fallbackBlob);
							else reject(new Error('Failed to encode image thumbnail.'));
						},
						'image/jpeg',
						quality
					);
					return;
				}
				reject(new Error(`Failed to encode image as ${preferredType}.`));
			},
			preferredType,
			quality
		);
	});
}

async function decodeImage(file: File): Promise<DecodedImage> {
	if (typeof createImageBitmap === 'function') {
		try {
			const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
			return {
				width: bitmap.width,
				height: bitmap.height,
				draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
				release: () => bitmap.close()
			};
		} catch {
			// Fallback to HTMLImageElement if createImageBitmap rejects this format or option
		}
	}

	const url = URL.createObjectURL(file);
	try {
		const img = await new Promise<HTMLImageElement>((resolve, reject) => {
			const el = new Image();
			el.onload = () => resolve(el);
			el.onerror = () => reject(new Error(`Could not decode image "${file.name}".`));
			el.src = url;
		});
		return {
			width: img.naturalWidth,
			height: img.naturalHeight,
			draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
			release: () => URL.revokeObjectURL(url)
		};
	} catch (err) {
		URL.revokeObjectURL(url);
		throw err;
	}
}

async function renderCanvasBlob(
	decoded: DecodedImage,
	maxDim: number | null,
	mimeType: 'image/jpeg' | 'image/png' | 'image/webp',
	quality: number,
	fillWhite: boolean
): Promise<Blob> {
	const maxSide = Math.max(decoded.width, decoded.height, 1);
	const scale = maxDim !== null && maxSide > maxDim ? maxDim / maxSide : 1;
	const width = Math.max(1, Math.round(decoded.width * scale));
	const height = Math.max(1, Math.round(decoded.height * scale));

	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;

	try {
		const ctx = canvas.getContext('2d', { alpha: !fillWhite });
		if (!ctx) {
			throw new Error('Unable to acquire 2D canvas context.');
		}

		if (fillWhite) {
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, width, height);
		}

		decoded.draw(ctx, width, height);
		return await canvasToBlob(canvas, mimeType, quality);
	} finally {
		// Release backing memory promptly when processing many high-MP photos
		canvas.width = 0;
		canvas.height = 0;
	}
}

/**
 * Prepares an uploaded image for both PageGrid preview and pdf-lib embedding.
 * Produces an Original PDF-safe buffer (JPEG/PNG) and, when smaller, a Compact JPEG buffer.
 */
export async function prepareImageForPdf(
	file: File,
	options: PrepareImageOptions = {}
): Promise<PreparedImage> {
	const { thumbnailMaxDim = 280, compactMaxDim = 1600, compactQuality = 0.8 } = options;

	const rawBuffer = await file.arrayBuffer();
	const detectedMime = detectNativeImageMime(rawBuffer);
	const exifOrientation = detectedMime === 'image/jpeg' ? readJpegExifOrientation(rawBuffer) : 1;
	const decoded = await decodeImage(file);

	try {
		if (decoded.width <= 0 || decoded.height <= 0) {
			throw new Error(`Image "${file.name}" has invalid dimensions.`);
		}

		let originalBuffer: ArrayBuffer;
		let mimeType: SupportedImageMime;

		// Preserve raw bytes untouched when the image is already PDF-safe and properly oriented
		if ((detectedMime === 'image/jpeg' && exifOrientation === 1) || detectedMime === 'image/png') {
			originalBuffer = rawBuffer;
			mimeType = detectedMime;
		} else if (detectedMime === 'image/jpeg') {
			// Re-encode rotated camera JPEGs with pixels baked upright
			const uprightBlob = await renderCanvasBlob(decoded, null, 'image/jpeg', 0.95, true);
			originalBuffer = await uprightBlob.arrayBuffer();
			mimeType = 'image/jpeg';
		} else {
			// Convert WebP, AVIF, GIF, or BMP to PNG to preserve transparency losslessly
			const pngBlob = await renderCanvasBlob(decoded, null, 'image/png', 1, false);
			originalBuffer = await pngBlob.arrayBuffer();
			mimeType = 'image/png';
		}

		// Build Compact JPEG variant and keep it only if it genuinely reduces byte size
		const compactBlob = await renderCanvasBlob(
			decoded,
			compactMaxDim,
			'image/jpeg',
			compactQuality,
			true
		);
		const compactCandidate = await compactBlob.arrayBuffer();
		const isCompactSmaller = compactCandidate.byteLength < originalBuffer.byteLength;

		const compactBuffer = isCompactSmaller ? compactCandidate : null;
		const compactSize = isCompactSmaller ? compactCandidate.byteLength : originalBuffer.byteLength;

		// Render lightweight preview thumbnail last so errors never leak an Object URL
		const thumbBlob = await renderCanvasBlob(decoded, thumbnailMaxDim, 'image/webp', 0.8, true);
		const thumbnailUrl = URL.createObjectURL(thumbBlob);

		return {
			mimeType,
			width: decoded.width,
			height: decoded.height,
			originalBuffer,
			originalSize: originalBuffer.byteLength,
			compactBuffer,
			compactSize,
			thumbnailUrl
		};
	} finally {
		decoded.release();
	}
}
