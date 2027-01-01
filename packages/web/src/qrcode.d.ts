  export default function qrcode(size: number, level: string): {
    addData(value: string): void;
    make(): void;
    createDataURL(cellSize: number, margin: number): string;
  };
