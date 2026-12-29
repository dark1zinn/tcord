/** QR codes as squares, for the login screen and for `tcord login --qr`. */
import { ErrorCorrectionLevel, QRCode } from "@opentui/qrcode";

/** Cameras need some light around the code. */
const BORDER = 2;

/** Rows of squares; true is dark. */
export function qrSquares(text: string): boolean[][] {
  const code = QRCode.encodeText(text, ErrorCorrectionLevel.L, { boostEcl: false });
  const size = code.size + 2 * BORDER;
  return Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (_unused, column) => {
      const [x, y] = [column - BORDER, row - BORDER];
      const isInside = x >= 0 && y >= 0 && x < code.size && y < code.size;
      return isInside && code.getModule(x, y);
    }),
  );
}
