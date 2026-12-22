import { meshLines } from '../lib/mesh-lines';

self.onmessage = ({ data }: MessageEvent<Parameters<typeof meshLines>[0]>) => {
  const lines = meshLines(data);
  self.postMessage(lines, { transfer: [lines.buffer] });
};
