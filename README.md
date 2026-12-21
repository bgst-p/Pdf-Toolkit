# PDF Toolkit

A fast, privacy-first **PDF & Image-to-PDF** workbench that runs **100% locally in your web browser**. Merge, split, rotate, reorder pages, and convert images to PDF with zero server uploads and no external CDN requests.

**Live Demo:** [pdftoolkitwebworker.netlify.app/](https://pdftoolkitwebworker.netlify.app/) 

---

## Features

### Unified Workspace (PDF + Images)
- **Mix documents & images freely** in a single visual grid (`.pdf`, `.jpg`, `.jpeg`, `.png`, `.webp`, `.avif`, `.gif`, and `.bmp`).
- **Color-coded source badges** help distinguish pages by parent file (`p.X` for PDF pages, `img` for images).
- **Drag-and-drop ingestion** for adding multiple files at once, plus an inline `+ Add PDF / Images` button.

### Merge & Organize
- **Drag-and-drop page reordering** with keyboard/touch-friendly move left/right controls.
- **Individual & bulk rotation** (`-90°` / `+90°`) applied cleanly to both previews and exported PDFs.
- **Select, delete, or extract** individual or multiple pages into a standalone PDF.
- **Custom output filename** with sensible defaults based on loaded files.

### Flexible Split to ZIP
- **1 Page / PDF** — burst every page in the current grid order into individual PDF files.
- **Every N Pages** — chunk pages into fixed-size PDF documents.
- **Custom Ranges** — define exact output groups (e.g., `1-2, 3, 4-5`) with live validation.
- Packaged locally into a single `.zip` archive using `fflate` (level `0` store so already-compressed PDF streams are not re-compressed).

### Image to PDF & Smart Compression
- **Magic-byte detection** preserves raw JPEG/PNG bytes untouched in `Original` mode (when already upright).
- **Automatic EXIF orientation fix** decodes rotated camera photos upright before embedding.
- **Format normalization** converts `WebP`, `AVIF`, `GIF` (first frame), and `BMP` to PNG via `<canvas>` to keep transparency intact.
- **Photo Quality toggle (default: `Compact`)**:
  - **Compact** — resizes images up to `1600px` max side as JPEG (`~80%` quality) with a white background; automatically falls back to the original buffer if the compressed version isn't smaller.
  - **Original** — preserves full embedded image resolution.
  - Live estimated byte-size comparison shown directly in the workspace.
- **Page Layout Settings** *(applies to image pages only; original PDF pages keep their native size)*:
  - **Page Size**: `A4`, `Letter`, or `Fit to Image`
  - **Orientation**: `Auto`, `Portrait`, or `Landscape`
  - **Margin**: `None`, `Small` (`24pt`), or `Medium` (`42pt`)
  - **Image Fit**: `Contain` or `Cover` (clipped cleanly to the page box)

### Privacy & UX Safeguards
- **100% client-side** — the PDF.js worker is self-hosted in `static/pdf.worker.min.mjs`.
- **Non-blocking Web Worker** — source buffers are transferred once into worker memory so reordering, rotating, and exporting remain responsive without re-transferring large files.
- **Navigation guard** — `beforeNavigate` prompts a confirmation modal before leaving or reloading while files are loaded in memory.

---

## Tech Stack

- **[SvelteKit](https://svelte.dev) & Svelte 5 (Runes)** with `@sveltejs/adapter-static` (SPA prerendering)
- **TypeScript** & **Vite** (`worker: { format: 'es' }`)
- **[Tailwind CSS](https://tailwindcss.com)**
- **[pdf-lib](https://www.npmjs.com/package/pdf-lib)** (`MIT`) — client-side PDF assembly, page copying, rotation, and image embedding
- **[pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist)** (`Apache-2.0`) — local PDF thumbnail rendering onto `<canvas>`
- **[fflate](https://www.npmjs.com/package/fflate)** (`MIT`) — fast client-side ZIP archiving

---

## Getting Started

### Prerequisites
- **Node.js** `>= 22.18.0`
- **npm**

### Installation

```bash
git clone [https://github.com/bgst-p/pdf-toolkit.git](https://github.com/bgst-p/pdf-toolkit.git)
cd pdf-toolkit
npm install
```

### Copy / Update the Local PDF.js Worker
Whenever installing from scratch without `static/pdf.worker.min.mjs` or after upgrading `pdfjs-dist`, copy the minified worker into `static/`:

**Windows (PowerShell):**
```powershell
copy node_modules\pdfjs-dist\build\pdf.worker.min.mjs static\pdf.worker.min.mjs
```

**macOS / Linux:**
```bash
cp node_modules/pdfjs-dist/build/pdf.worker.min.mjs static/pdf.worker.min.mjs
```

*(Keep `static/pdf.worker.min.mjs` excluded from ESLint parsing in `eslint.config.js` via `{ ignores: ['static/pdf.worker.min.mjs'] }`.)*

### Development & Verification

```bash
# Start dev server
npm run dev

# Type-check Svelte & TypeScript
npx svelte-check

# Lint codebase
npx eslint .

# Build static production bundle & preview
npm run build
npm run preview
```

---

## Project Structure

```text
pdf-toolkit/
├── src/
│   ├── lib/
│   │   ├── assets/
│   │   ├── components/
│   │   │   └── PageGrid.svelte      # Sortable page thumbnail grid
│   │   ├── types/
│   │   │   └── pdf.ts               # Shared types, defaults, & worker messages
│   │   ├── utils/
│   │   │   ├── imagePrep.ts         # EXIF fix, canvas conversion, & Compact JPEG builder
│   │   │   └── pdfPreview.ts        # Progressive PDF thumbnail renderer (pdfjs-dist)
│   │   └── workers/
│   │       └── pdf.worker.ts        # Web Worker PDF & ZIP engine (pdf-lib + fflate)
│   └── routes/
│       ├── about/
│       │   └── +page.svelte         # App overview & open-source credits
│       ├── +layout.svelte           # Sticky header & navigation shell
│       ├── +layout.ts               # Static prerender config (ssr = false)
│       ├── +page.svelte             # Main unified workspace & export panels
│       └── layout.css               # Tailwind CSS entry
├── static/
│   ├── pdf.worker.min.mjs           # Self-hosted PDF.js worker
│   └── robots.txt
├── eslint.config.js
├── package.json
├── tsconfig.json
└── vite.config.ts
```

---

## Notes & Current Limitations

- **Encrypted / password-protected PDFs** are not supported yet.
- **GIF files** embed only the first rendered frame.
- **Subpath deployments** (e.g., GitHub Pages at `/pdf-toolkit/`): update `pdfjsLib.GlobalWorkerOptions.workerSrc` in `src/lib/utils/pdfPreview.ts` to prefix the base path instead of `/pdf.worker.min.mjs`.
- **Memory usage**: all processing runs inside browser memory, so very large multi-hundred-MB files depend on device RAM.

---

## License

This project uses open-source dependencies under their respective licenses (`pdf-lib`: MIT, `pdfjs-dist`: Apache-2.0, `fflate`: MIT). Update this section with your chosen repository license (e.g., MIT) once a `LICENSE` file is added.
