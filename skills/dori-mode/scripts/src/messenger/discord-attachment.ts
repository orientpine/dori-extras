import { extname } from "node:path";

export type Attachment = {
  readonly url: string;
  readonly filename: string;
  // the uploaded name without its extension; Discord sends it when it stripped characters from filename
  readonly title?: string;
  readonly content_type?: string;
};

// Discord drops Hangul (and any other non-ASCII) from filename: 시험_1회.txt arrives as 1_.txt, title 시험_1회.
export const originalName = (a: Attachment): string => (a.title ? a.title + extname(a.filename) : a.filename).normalize("NFC");
