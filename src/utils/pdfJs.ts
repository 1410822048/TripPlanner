// The worker comes from top-level `pdfjs-dist`, but the runtime pdf.js comes
// from react-pdf's bundled copy. pdf.js throws "API version does not match
// Worker version" if they differ, so BOTH `pdfjs-dist` and `react-pdf` are
// pinned EXACT in package.json (6.3.289 / 11.0.0) as a locked pair — they
// dedupe to one install. Bump them together; never re-add a caret to either.
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

// VerbosityLevel.ERRORS is 0 in pdf.js. Keeping this numeric avoids a
// top-level react-pdf import from upload service modules in Node/Vitest.
//
// cMapUrl / wasmUrl are served by the `pdfjs-data` plugin in vite.config.ts.
// Without them pdf.js draws nothing (and extracts no text) for CJK PDFs that
// rely on a predefined CMap, and leaves JPEG 2000 / JBIG2 images blank.
export const PDF_DOCUMENT_OPTIONS = {
  verbosity:  0,
  cMapUrl:    '/pdfjs/cmaps/',
  cMapPacked: true,
  wasmUrl:    '/pdfjs/wasm/',
}

type ReactPdfModule = typeof import('react-pdf')
type PdfJsModule = ReactPdfModule['pdfjs']

let pdfjsPromise: Promise<PdfJsModule> | undefined

export function configurePdfJsWorker(pdfjs: { GlobalWorkerOptions: { workerSrc: string } }): void {
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc
}

export async function getPdfJs(): Promise<PdfJsModule> {
  pdfjsPromise ??= (async () => {
    const { pdfjs } = await import('react-pdf')
    configurePdfJsWorker(pdfjs)
    return pdfjs
  })().catch(e => {
    pdfjsPromise = undefined
    throw e
  })
  return pdfjsPromise
}
