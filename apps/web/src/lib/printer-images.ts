import a1MiniImage from '../assets/printers/a1-mini.webp';
import x2dImage from '../assets/printers/x2d.webp';

const modelImages = new Map<string, string>([
  ['A1 mini', a1MiniImage],
  ['X2D', x2dImage],
]);

export function printerModelImage(model: string): string | null {
  return modelImages.get(model) ?? null;
}
