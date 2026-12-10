// Ambient typing for the MCP source check only (tsconfig.mcp.json).
// The MCP runs on the Deno edge runtime, which provides Node's `process.env`.
declare const process: { env: Record<string, string | undefined> };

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
