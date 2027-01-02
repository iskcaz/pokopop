using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Text;

namespace PokoPop.WinApp
{
    // QR Model 2, UTF-8 byte mode, ECC-M. Matrix coordinates are [column, row].
    internal static class QrCodeGenerator
    {
        // ISO/IEC 18004 tables, indexed by version - 1.
        private static readonly int[] RawCodewords = { 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655 };
        private static readonly int[] EccPerBlock = { 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24 };
        private static readonly int[] NumBlocks = { 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10 };
        private static readonly int[][] Align = {
            new int[0], new[] { 6, 18 }, new[] { 6, 22 }, new[] { 6, 26 }, new[] { 6, 30 }, new[] { 6, 34 },
            new[] { 6, 22, 38 }, new[] { 6, 24, 42 }, new[] { 6, 26, 46 }, new[] { 6, 28, 50 }, new[] { 6, 30, 54 },
            new[] { 6, 32, 58 }, new[] { 6, 34, 62 }, new[] { 6, 26, 46, 66 }, new[] { 6, 26, 48, 70 }
        };

        internal static Bitmap Generate(string text, int pixels = 320)
        {
            var matrix = Encode(text);
            int size = matrix.GetLength(0);
            // Leave at least four white modules on each side, even for a small client area.
            pixels = Math.Max(pixels, size + 8);
            int scale = pixels / (size + 8);
            int offset = (pixels - size * scale) / 2;
            var bitmap = new Bitmap(pixels, pixels);
            using (var graphics = Graphics.FromImage(bitmap))
            using (var ink = new SolidBrush(Color.FromArgb(35, 39, 36)))
            {
                graphics.Clear(Color.White);
                graphics.SmoothingMode = SmoothingMode.None;
                for (int y = 0; y < size; y++)
                for (int x = 0; x < size; x++)
                {
                    if (matrix[x, y] == 1)
                        graphics.FillRectangle(ink, offset + x * scale, offset + y * scale, scale, scale);
                }
            }
            return bitmap;
        }

        internal static int[,] Encode(string text)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text ?? "");
            bool eci = Array.Exists(bytes, b => b >= 128);
            for (int version = 1; version <= RawCodewords.Length; version++)
            {
                int dataCount = RawCodewords[version - 1] - EccPerBlock[version - 1] * NumBlocks[version - 1];
                int countBits = version < 10 ? 8 : 16;
                int headerBits = (eci ? 12 : 0) + 4 + countBits;
                if (bytes.Length > (dataCount * 8 - headerBits) / 8) continue;

                var data = PackBytes(bytes, eci, countBits, dataCount);
                var codewords = Interleave(version, data);
                var template = FunctionPatterns(version);
                int[,] best = null;
                int bestScore = int.MaxValue;
                for (int mask = 0; mask < 8; mask++)
                {
                    var candidate = (int[,])template.Clone();
                    DrawFormat(candidate, mask);
                    PlaceData(candidate, codewords, mask);
                    int score = Penalty(candidate);
                    if (score >= bestScore) continue;
                    bestScore = score;
                    best = candidate;
                }
                return best;
            }
            throw new ArgumentException("二维码内容超过版本 15 的容量。", nameof(text));
        }

        private static byte[] PackBytes(byte[] bytes, bool eci, int countBits, int dataCount)
        {
            var result = new byte[dataCount];
            int position = 0;
            void Append(int value, int width)
            {
                for (int i = width - 1; i >= 0; i--, position++)
                    result[position / 8] |= (byte)(((value >> i) & 1) << (7 - position % 8));
            }

            // ASCII fits the default character set. For other text declare UTF-8 (ECI 26).
            if (eci)
            {
                Append(7, 4);
                Append(26, 8);
            }
            Append(4, 4);
            Append(bytes.Length, countBits);
            foreach (byte b in bytes) Append(b, 8);

            // The array starts zeroed. Skip the terminator (up to four bits)
            // and the remaining unused bits in its final byte.
            position += Math.Min(4, dataCount * 8 - position);
            int start = (position + 7) / 8;
            for (int i = start; i < dataCount; i++)
                result[i] = (byte)((i - start) % 2 == 0 ? 0xEC : 0x11);
            return result;
        }

        private static byte[] Interleave(int version, byte[] data)
        {
            int blockCount = NumBlocks[version - 1];
            int degree = EccPerBlock[version - 1];
            int shortLength = data.Length / blockCount;
            int shortCount = blockCount - data.Length % blockCount;
            var blocks = new byte[blockCount][];
            var parity = new byte[blockCount][];
            int offset = 0;
            for (int i = 0; i < blockCount; i++)
            {
                int length = shortLength + (i < shortCount ? 0 : 1);
                blocks[i] = new byte[length];
                Array.Copy(data, offset, blocks[i], 0, length);
                parity[i] = ReedSolomon(blocks[i], degree);
                offset += length;
            }

            var output = new byte[RawCodewords[version - 1]];
            int index = 0;
            for (int i = 0; i <= shortLength; i++)
                foreach (var block in blocks)
                    if (i < block.Length) output[index++] = block[i];
            for (int i = 0; i < degree; i++)
                foreach (var block in parity) output[index++] = block[i];
            return output;
        }

        // Multiply polynomials in GF(256), reduced by x^8 + x^4 + x^3 + x^2 + 1.
        private static int Multiply(int a, int b)
        {
            int product = 0;
            while (b != 0)
            {
                if ((b & 1) != 0) product ^= a;
                b >>= 1;
                a <<= 1;
                if (a >= 256) a ^= 0x11D;
            }
            return product;
        }

        private static byte[] ReedSolomon(byte[] data, int degree)
        {
            // Coefficients are stored highest power first.
            var generator = new int[degree + 1];
            generator[0] = 1;
            int root = 1;
            for (int i = 1; i <= degree; i++)
            {
                for (int j = i; j > 0; j--) generator[j] ^= Multiply(generator[j - 1], root);
                root = Multiply(root, 2);
            }

            var remainder = new byte[degree];
            foreach (byte value in data)
            {
                int factor = value ^ remainder[0];
                Array.Copy(remainder, 1, remainder, 0, degree - 1);
                remainder[degree - 1] = 0;
                for (int i = 0; i < degree; i++)
                    remainder[i] ^= (byte)Multiply(generator[i + 1], factor);
            }
            return remainder;
        }

        private static int[,] FunctionPatterns(int version)
        {
            int size = version * 4 + 17;
            var matrix = new int[size, size];
            for (int y = 0; y < size; y++)
                for (int x = 0; x < size; x++) matrix[x, y] = -1; // Available for data.

            DrawFinder(matrix, 3, 3);
            DrawFinder(matrix, size - 4, 3);
            DrawFinder(matrix, 3, size - 4);

            // From version 7 onward alignment patterns also lie on row/column 6.
            // Draw them first, skipping only the three finder corners.
            foreach (int cx in Align[version - 1])
            foreach (int cy in Align[version - 1])
            {
                if (matrix[cx, cy] != -1) continue;
                for (int dy = -2; dy <= 2; dy++)
                for (int dx = -2; dx <= 2; dx++)
                    matrix[cx + dx, cy + dy] = Math.Max(Math.Abs(dx), Math.Abs(dy)) == 1 ? 0 : 1;
            }
            for (int i = 8; i < size - 8; i++)
            {
                if (matrix[i, 6] == -1) matrix[i, 6] = 1 - i % 2;
                if (matrix[6, i] == -1) matrix[6, i] = 1 - i % 2;
            }

            matrix[8, size - 8] = 1;
            if (version >= 7)
            {
                int bits = Bch(version, 12, 0x1F25);
                for (int i = 0; i < 18; i++)
                {
                    int x = size - 11 + i % 3;
                    int y = i / 3;
                    matrix[x, y] = matrix[y, x] = (bits >> i) & 1;
                }
            }
            return matrix;
        }

        private static void DrawFinder(int[,] matrix, int cx, int cy)
        {
            int size = matrix.GetLength(0);
            for (int dy = -4; dy <= 4; dy++)
            for (int dx = -4; dx <= 4; dx++)
            {
                int x = cx + dx;
                int y = cy + dy;
                if (x < 0 || y < 0 || x >= size || y >= size) continue;
                int radius = Math.Max(Math.Abs(dx), Math.Abs(dy));
                matrix[x, y] = radius == 2 || radius == 4 ? 0 : 1;
            }
        }

        private static int Bch(int data, int degree, int polynomial)
        {
            int remainder = data;
            for (int i = 0; i < degree; i++)
            {
                remainder <<= 1;
                if ((remainder & (1 << degree)) != 0) remainder ^= polynomial;
            }
            return (data << degree) | remainder;
        }

        private static void DrawFormat(int[,] matrix, int mask)
        {
            int size = matrix.GetLength(0);
            // The two leading format bits for error correction level M are 00.
            int bits = Bch(mask, 10, 0x537) ^ 0x5412;
            for (int i = 0; i <= 5; i++) matrix[8, i] = (bits >> i) & 1;
            matrix[8, 7] = (bits >> 6) & 1;
            matrix[8, 8] = (bits >> 7) & 1;
            matrix[7, 8] = (bits >> 8) & 1;
            for (int i = 9; i < 15; i++) matrix[14 - i, 8] = (bits >> i) & 1;
            for (int i = 0; i < 8; i++) matrix[size - 1 - i, 8] = (bits >> i) & 1;
            for (int i = 8; i < 15; i++) matrix[8, size - 15 + i] = (bits >> i) & 1;
        }

        private static void PlaceData(int[,] matrix, byte[] codewords, int mask)
        {
            int size = matrix.GetLength(0);
            int bit = 0;
            bool upward = true;
            for (int right = size - 1; right > 0; right -= 2)
            {
                if (right == 6) right--; // Skip the vertical timing pattern.
                for (int row = 0; row < size; row++)
                {
                    int y = upward ? size - 1 - row : row;
                    for (int x = right; x >= right - 1; x--)
                    {
                        if (matrix[x, y] != -1) continue;
                        // Remainder modules beyond the final codeword are masked zeroes.
                        int value = bit < codewords.Length * 8 ? (codewords[bit / 8] >> (7 - bit % 8)) & 1 : 0;
                        matrix[x, y] = Mask(mask, x, y) ? value ^ 1 : value;
                        bit++;
                    }
                }
                upward = !upward;
            }
            if (bit / 8 != codewords.Length) throw new InvalidOperationException("二维码矩阵容量不匹配。");
        }

        private static bool Mask(int mask, int x, int y)
        {
            switch (mask)
            {
                case 0: return (x + y) % 2 == 0;
                case 1: return y % 2 == 0;
                case 2: return x % 3 == 0;
                case 3: return (x + y) % 3 == 0;
                case 4: return (x / 3 + y / 2) % 2 == 0;
                case 5: return x * y % 2 + x * y % 3 == 0;
                case 6: return (x * y % 2 + x * y % 3) % 2 == 0;
                default: return ((x + y) % 2 + x * y % 3) % 2 == 0;
            }
        }

        private static int Penalty(int[,] matrix)
        {
            int size = matrix.GetLength(0);
            int score = 0;
            int dark = 0;
            for (int y = 0; y < size; y++)
            {
                score += LinePenalty(matrix, y, false) + LinePenalty(matrix, y, true);
                for (int x = 0; x < size; x++)
                {
                    int color = matrix[x, y];
                    dark += color;
                    if (x > 0 && y > 0 && matrix[x - 1, y] == color &&
                        matrix[x, y - 1] == color && matrix[x - 1, y - 1] == color)
                        score += 3;
                }
            }
            return score + 10 * (Math.Abs(20 * dark - 10 * size * size) / (size * size));
        }

        private static int LinePenalty(int[,] matrix, int line, bool vertical)
        {
            int score = 0, previous = -1, run = 0, window = 0;
            for (int i = 0; i < matrix.GetLength(0); i++)
            {
                int value = vertical ? matrix[line, i] : matrix[i, line];
                run = value == previous ? run + 1 : 1;
                previous = value;
                if (run == 5) score += 3;
                if (run > 5) score++;

                // Look for a finder-like 1011101 sequence adjacent to four light modules.
                window = ((window << 1) | value) & 0x7FF;
                if (i >= 10 && (window == 0x05D || window == 0x5D0)) score += 40;
            }
            return score;
        }
    }
}
