export type ExportFormat = 'svg' | 'png' | 'jpg';

export interface ExportResult {
  id: string;
  format: ExportFormat;
  mimeType: string;
  size: number;
  relativePath: string;
  url: string;
  lossWarnings: string[];
}

export const exportFormatLabel: Record<ExportFormat, string> = {
  svg: 'SVG',
  png: 'PNG',
  jpg: 'JPG',
};
