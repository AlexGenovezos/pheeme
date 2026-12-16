import { create } from "zustand";
import { readItem, writeItem } from "../lib/storage";

export const READING_SIZES = ["standard", "large"] as const;
export type ReadingSize = (typeof READING_SIZES)[number];
export const READING_SIZE_KEY = "pheeme.reading-size";

function readSize(): ReadingSize {
  return readItem(READING_SIZE_KEY) === "large" ? "large" : "standard";
}

const IMAGE_KEY = "pheeme.preload-images";
function readImages(): boolean {
  return readItem(IMAGE_KEY) !== "false";
}

interface ReadingSettings {
  preloadImages: boolean;
  setPreloadImages(value: boolean): void;
  size: ReadingSize;
  setSize(size: ReadingSize): void;
}

export const useReadingSettings = create<ReadingSettings>((set) => ({
  preloadImages: readImages(),
  setPreloadImages(preloadImages) {
    writeItem(IMAGE_KEY, String(preloadImages));
    set({ preloadImages });
  },
  size: readSize(),
  setSize(size) {
    writeItem(READING_SIZE_KEY, size);
    document.documentElement.dataset.readingSize = size;
    set({ size });
  },
}));

/** Restore before the first app render; CSS owns the sizes for both reading and composing. */
export function initReadingSize() {
  const size = readSize();
  document.documentElement.dataset.readingSize = size;
  useReadingSettings.setState({ size, preloadImages: readImages() });
}
