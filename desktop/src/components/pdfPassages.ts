import type { SavedPdfPassage } from "../api/questions";

export interface PdfPageTarget {
  page: number;
  passages: readonly SavedPdfPassage[];
}

export interface PdfPassageBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function passageBox(
  passage: SavedPdfPassage,
  page: { number: number; width: number; height: number; userUnit: number },
): PdfPassageBox | null {
  const { width, height } = page;
  const bbox = passage.location?.bbox;
  if (passage.covers_whole_passage !== true || passage.location_format_version !== 1
    || passage.page_number !== page.number || passage.location?.page !== page.number
    || page.userUnit !== 1 || !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0
    || !Array.isArray(bbox) || bbox.length !== 4
    || !bbox.every((value): value is number => typeof value === "number" && Number.isFinite(value))) return null;

  const [left, bottom, right, top] = bbox;
  if (left < 0 || bottom < 0 || right <= left || top <= bottom || right > width || top > height) return null;
  // v1 uses points measured from the bottom-left of the already rotated CropBox.
  return { left: left / width, top: (height - top) / height, width: (right - left) / width, height: (top - bottom) / height };
}
