/// <reference types="vite/client" />

// The MCP bundle resolves this pinned PDF.js import in Deno, not in the browser.
declare module "npm:pdfjs-dist@4.10.38/legacy/build/pdf.mjs" {
  export function getDocument(options: {
    data: Uint8Array;
    useSystemFonts: boolean;
    isEvalSupported: boolean;
    disableFontFace: boolean;
    stopAtErrors: boolean;
  }): {
    promise: Promise<{
      numPages: number;
      getPage(page: number): Promise<{
        getTextContent(): Promise<{ items: object[] }>;
        getOperatorList(): Promise<unknown>;
        cleanup(): void;
      }>;
    }>;
    destroy(): Promise<void>;
  };
}
