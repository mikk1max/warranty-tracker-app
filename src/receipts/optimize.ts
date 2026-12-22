import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import type { FileInput } from '../api/types';

const MAX_SIDE = 1600;

export async function optimizeReceipt(file: FileInput): Promise<FileInput> {
  const context = ImageManipulator.manipulate(file.uri);
  const source = await context.renderAsync();
  if (Math.max(source.width, source.height) > MAX_SIDE) {
    context.resize(source.width >= source.height ? { width: MAX_SIDE } : { height: MAX_SIDE });
  }
  const image = await context.renderAsync();
  const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.7 });
  const base = file.name.replace(/\.[^./]+$/, '') || 'receipt';
  return { uri: saved.uri, name: `${base}.jpg`, type: 'image/jpeg' };
}
