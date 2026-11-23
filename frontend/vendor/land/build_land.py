#!/usr/bin/env python3
"""Build vendor/md/assets/land.bin from Natural Earth 10m land (+ minor islands) and lakes (public domain).
Usage: build_land.py <ne_10m_land.shp> <ne_10m_minor_islands.shp> <ne_10m_lakes.shp> <out.bin> [eps_deg]

Format of land.bin (gzip-compressed on disk; the browser inflates it with DecompressionStream):
  u8 'L' u8 1 | four ring sets, each = u32 nRings | rings, in this order: land, lakes, coarse land, coarse lakes
  (the coarse sets are for zoom <= 6 where the fine outline would be thousands of sub-pixel segments)
  ring = varint nPoints | (varint zigzag dx, varint zigzag dy) per point, in 1e-4 degree steps from (-180,-90);
         each delta is relative to the previous point written (the first point of a ring continues from the last one before it).
The client fills land with the even-odd rule (holes such as the Caspian come out as holes), then punches out the lake rings.
"""
import struct, sys, gzip, math


def read_shp(path):
    d = open(path, 'rb').read()
    pos = 100
    out = []
    while pos < len(d):
        _, clen = struct.unpack('>ii', d[pos:pos + 8]); pos += 8
        rec = d[pos:pos + clen * 2]; pos += clen * 2
        st = struct.unpack('<i', rec[:4])[0]
        if st != 5:
            continue
        nparts, npts = struct.unpack('<ii', rec[36:44])
        parts = list(struct.unpack('<%di' % nparts, rec[44:44 + 4 * nparts])) + [npts]
        o = 44 + 4 * nparts
        pts = struct.unpack('<%dd' % (npts * 2), rec[o:o + 16 * npts])
        for i in range(nparts):
            out.append([(pts[2 * j], pts[2 * j + 1]) for j in range(parts[i], parts[i + 1])])
    return out


def dp(pts, eps):
    """Douglas-Peucker (iterative) on a closed ring given as an open list."""
    n = len(pts)
    if n < 4:
        return pts
    keep = [False] * n
    keep[0] = keep[n - 1] = True
    st = [(0, n - 1)]
    e2 = eps * eps
    while st:
        a, b = st.pop()
        ax, ay = pts[a]; bx, by = pts[b]
        dx, dy = bx - ax, by - ay
        L = dx * dx + dy * dy
        mx, mi = -1, -1
        for i in range(a + 1, b):
            px, py = pts[i]
            if L == 0:
                d2 = (px - ax) ** 2 + (py - ay) ** 2
            else:
                t = max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L))
                d2 = (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2
            if d2 > mx:
                mx, mi = d2, i
        if mx > e2:
            keep[mi] = True
            st.append((a, mi)); st.append((mi, b))
    return [p for p, k in zip(pts, keep) if k]


def area(r):
    return sum(r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1] for i in range(len(r) - 1)) / 2


def varint(v, b):
    while v > 127:
        b.append((v & 127) | 128); v >>= 7
    b.append(v)


def zz(v):
    return (v << 1) ^ (v >> 63)


def encode(rings, eps, minarea, b):
    keepr = []
    for r in rings:
        if len(r) < 4:
            continue
        a = area(r)
        if abs(a) < minarea:
            continue
        s = dp(r[:-1], eps)
        if len(s) < 3:
            continue
        keepr.append((a, s))
    b += struct.pack('<I', len(keepr))
    px = py = 0
    n_pts = 0
    for a, s in keepr:
        q = [(round((x + 180) * 1e4), round((y + 90) * 1e4)) for x, y in s]
        varint(len(q), b)
        for x, y in q:
            varint(zz(x - px), b); varint(zz(y - py), b); px, py = x, y
        n_pts += len(q)
    return n_pts


if __name__ == '__main__':
    land, minor, lakes, out = sys.argv[1:5]
    eps = float(sys.argv[5]) if len(sys.argv) > 5 else 0.002
    b = bytearray(b'L\x01')
    n1 = encode(read_shp(land) + read_shp(minor), eps, 2e-6, b)
    n2 = encode(read_shp(lakes), eps * 2, 1e-2, b)
    L, K = read_shp(land) + read_shp(minor), read_shp(lakes)
    n3 = encode(L, 0.04, 4e-3, b)
    n4 = encode(K, 0.08, 0.3, b)
    z = gzip.compress(bytes(b), 9, mtime=0)
    open(out, 'wb').write(z)
    print('land pts', n1, 'lake pts', n2, 'coarse', n3, n4, 'raw', len(b), 'gz', len(z))
